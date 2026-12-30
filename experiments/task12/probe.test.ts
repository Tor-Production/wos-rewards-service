import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter, once } from "node:events";
import {
  createServer,
  request as localRequest,
  type IncomingMessage,
  type RequestOptions,
} from "node:http";
import {
  consumeMarker,
  assertReplayAuthorization,
  DEADLINE_MS,
  ENDPOINT,
  ExperimentalWhiteoutProvider,
  REFERENCE,
  REPLAY_REFERENCE,
  REST_78,
  type Authorization,
  type Dependencies,
  type WireRequest,
} from "./probe.js";

const https = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", () => ({ request: https.request }));
import { onePost } from "./transport.js";

const now = Date.parse("2026-09-18T10:00:00Z");
const digest = "a".repeat(64);
const authorization: Authorization = {
  reference: REFERENCE,
  playerId: "123456789",
  state: "123",
  code: "SYNTHETIC",
  consent: true,
  unredeemed: true,
  reserved: true,
  startsAt: new Date(now - 1000).toISOString(),
  cutoff: new Date(now + 60_000).toISOString(),
  expiry: "unknown",
  harnessDigest: digest,
  checksPassed: true,
};
const dirs: string[] = [];
function fixture(response: unknown = { code: 0, msg: "SUCCESS", err_code: 20000 }, status = 200) {
  const dir = mkdtempSync(join(tmpdir(), "task12-offline-"));
  dirs.push(dir);
  const marker = join(dir, "attempt.json");
  const transport = vi.fn(async (_: WireRequest) => ({ status, body: response }));
  const sign = vi.fn(() => "b".repeat(32));
  const deps: Dependencies = {
    now: () => now,
    enabled: () => true,
    consume: (at) => consumeMarker(marker, at),
    sign,
    transport,
  };
  const provider = (a = authorization, live = true) =>
    new ExperimentalWhiteoutProvider(a, digest, deps, live);
  return { marker, transport, sign, deps, provider };
}
function redeem(p: ExperimentalWhiteoutProvider) {
  return p.redeem(
    { playerId: authorization.playerId, state: authorization.state },
    authorization.code,
    REFERENCE,
  );
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

describe("offline containment", () => {
  it("pins endpoint, fields, seconds, signature input and audit-only id", async () => {
    vi.stubGlobal("fetch", () => {
      throw Error("network forbidden");
    });
    const f = fixture();
    const p = f.provider();
    expect(await redeem(p)).toEqual({ outcome: "success" });
    expect(f.sign).toHaveBeenCalledWith("cdk=SYNTHETIC&fid=123456789&kid=123&time=1789725600");
    const request = f.transport.mock.calls[0]![0];
    expect(request).toMatchObject({ url: ENDPOINT, method: "POST", redirect: "error" });
    expect([...new URLSearchParams(request.body).keys()]).toEqual([
      "sign",
      "fid",
      "cdk",
      "kid",
      "time",
    ]);
    expect(JSON.stringify(p.observation)).not.toMatch(/SYNTHETIC|123456789|bbbbbbbb/);
    await expect(redeem(p)).rejects.toThrow("guard_rejected");
    expect(f.transport).toHaveBeenCalledTimes(1);
  });
  it("default execution is offline", async () => {
    const f = fixture();
    await expect(redeem(f.provider(authorization, false))).rejects.toThrow();
    expect(f.transport).not.toHaveBeenCalled();
  });
  it.each([
    { playerId: "" },
    { state: "" },
    { code: "" },
    { consent: false },
    { unredeemed: false },
    { reserved: false },
    { checksPassed: false },
    { harnessDigest: "wrong" },
    { cutoff: "invalid" },
    { cutoff: new Date(now - 1).toISOString() },
    { startsAt: new Date(now + 1).toISOString() },
    { expiry: new Date(now + 1000).toISOString() },
  ])("rejects missing/invalid authorization %j before transport", async (change) => {
    const f = fixture();
    await expect(
      redeem(f.provider({ ...authorization, ...change } as Authorization)),
    ).rejects.toThrow();
    expect(f.transport).not.toHaveBeenCalled();
  });
  it.each(["player", "state", "code", "audit"])("rejects wrong %s", async (field) => {
    const f = fixture();
    await expect(
      f.provider().redeem(
        {
          playerId: field === "player" ? "999" : authorization.playerId,
          state: field === "state" ? "999" : authorization.state,
        },
        field === "code" ? "OTHER" : authorization.code,
        field === "audit" ? "other" : REFERENCE,
      ),
    ).rejects.toThrow();
    expect(f.transport).not.toHaveBeenCalled();
  });
  it("atomic marker blocks concurrent objects and process-restart equivalents", async () => {
    const f = fixture();
    const results = await Promise.allSettled([redeem(f.provider()), redeem(f.provider())]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(f.transport).toHaveBeenCalledTimes(1);
    await expect(redeem(f.provider())).rejects.toThrow("attempt_unavailable");
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(f.marker, "utf8"))).toMatchObject({ budgetConsumed: true });
  });
  it("even an empty pre-existing marker blocks dispatch", async () => {
    const f = fixture();
    writeFileSync(f.marker, "");
    await expect(redeem(f.provider())).rejects.toThrow();
    expect(f.transport).not.toHaveBeenCalled();
  });
  it("rechecks cutoff and disable immediately after durable claim", async () => {
    const f = fixture();
    f.deps.consume = (at) => {
      consumeMarker(f.marker, at);
      f.deps.now = () => now + 60_001;
    };
    await expect(redeem(f.provider())).rejects.toThrow("window_or_disable_after_claim");
    expect(f.transport).not.toHaveBeenCalled();
  });
  it("lost response never retries and retains marker without raw error", async () => {
    const f = fixture();
    f.transport.mockRejectedValue(Error("private payload"));
    const p = f.provider();
    await expect(redeem(p)).rejects.toThrow("transport_unresolved");
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(readFileSync(f.marker, "utf8")).toContain("budgetConsumed");
    expect(JSON.stringify(p.observation)).not.toContain("private");
  });
  it("30-second timeout aborts once and remains unresolved", async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.transport.mockImplementation(() => new Promise(() => {}));
    const p = f.provider();
    const pending = expect(redeem(p)).rejects.toThrow("timeout_unresolved");
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    await pending;
    expect(f.transport.mock.calls[0]![0].signal.aborted).toBe(true);
    expect(f.transport).toHaveBeenCalledTimes(1);
    await expect(redeem(f.provider())).rejects.toThrow("attempt_unavailable");
  });
  it.each([
    ["RECEIVED", 40008, "already_redeemed"],
    ["TIME ERROR.", 40007, "permanent"],
    ["CDK NOT FOUND.", 40014, "permanent"],
    ["SAME TYPE EXCHANGE", 40011, "same_type_unresolved"],
    ["USER INFO ERROR", 40020, "state_rejected"],
    ["TOO FREQUENT", 40019, "rate_limit"],
    ["SIGN ERROR", 40002, "auth_failed"],
    ["captcha required", 99, "challenge"],
    ["secret account text", 123, "unknown_response"],
  ])("stops on %s without replay", async (msg, err, expected) => {
    const f = fixture({
      code: 1,
      msg,
      err_code: err,
      data: { private: "account" },
      cookie: "private",
    });
    const p = f.provider();
    if (expected === "already_redeemed" || expected === "permanent")
      expect((await redeem(p)).outcome).toBe(expected);
    else await expect(redeem(p)).rejects.toThrow(expected);
    expect(p.observation.stopReason).toBe(expected);
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(p.observation)).not.toMatch(/private|cookie|secret account/);
  });
  describe.each([{}, null])("HTTP failure with body %j", (body) => {
    it.each([
      [302, "redirect"],
      [429, "rate_limit"],
      [401, "auth_or_challenge"],
      [403, "auth_or_challenge"],
      [500, "http_unresolved"],
    ] as const)("preserves HTTP %s as %s", async (status, reason) => {
      const f = fixture(body, status);
      const p = f.provider();
      await expect(redeem(p)).rejects.toThrow(reason);
      expect(p.observation).toMatchObject({ httpStatus: status, stopReason: reason });
      expect(f.transport).toHaveBeenCalledTimes(1);
    });
  });
  it("unexpected schema stops", async () => {
    const f = fixture(null);
    await expect(redeem(f.provider())).rejects.toThrow("unexpected_schema");
  });
});

describe("single direct REST submission #78", () => {
  const grant = {
    ...authorization,
    reference: REST_78,
    startsAt: "2026-12-30T13:29:00Z",
    cutoff: "2026-12-30T15:00:00Z",
  } as const;
  function scoped() {
    const f = fixture();
    f.deps.now = () => Date.parse(grant.startsAt) + 1000;
    f.deps.consume = (at) => consumeMarker(f.marker, at, REST_78);
    const send = (change: Partial<Authorization> = {}, id: string = REST_78) =>
      new ExperimentalWhiteoutProvider(
        { ...grant, ...change },
        digest,
        f.deps,
        true,
        REST_78,
      ).redeem({ playerId: grant.playerId, state: grant.state }, grant.code, id);
    return { ...f, send };
  }

  it.each([
    { reference: REFERENCE },
    { reference: REPLAY_REFERENCE },
    { unredeemed: false },
    { alreadyAppliedConfirmed: true },
    { startsAt: "2026-12-30T13:28:59Z" },
    { cutoff: "2026-12-30T15:00:01Z" },
    { playerId: "777" },
    { state: "777" },
    { code: "synthetic" },
  ] as const)("rejects changed scope %j", async (change) => {
    const f = scoped();
    await expect(f.send(change)).rejects.toThrow("guard_rejected");
    expect(f.transport).not.toHaveBeenCalled();
  });

  it("rejects a historical id and a dispatch too close to the cutoff", async () => {
    const f = scoped();
    await expect(f.send({}, REFERENCE)).rejects.toThrow("guard_rejected");
    f.deps.now = () => Date.parse(grant.cutoff) - DEADLINE_MS + 1;
    await expect(f.send()).rejects.toThrow("guard_rejected");
    expect(f.transport).not.toHaveBeenCalled();
  });

  it("keeps a lost response spent across a concurrent call and a restart", async () => {
    const f = scoped();
    f.transport.mockRejectedValue(new Error("unobserved response"));
    const results = await Promise.allSettled([f.send(), f.send()]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(JSON.parse(readFileSync(f.marker, "utf8"))).toMatchObject({
      reference: REST_78,
      budgetConsumed: true,
    });
    await expect(f.send()).rejects.toThrow("attempt_unavailable");
    expect(f.transport).toHaveBeenCalledTimes(1);
  });

  it("accepts one matching first application then stops", async () => {
    const f = scoped();
    await expect(f.send()).resolves.toEqual({ outcome: "success" });
    await expect(f.send()).rejects.toThrow("attempt_unavailable");
    expect(f.transport).toHaveBeenCalledTimes(1);
  });
});

describe("separately authorized duplicate check", () => {
  const replayAuthorization: Authorization = {
    ...authorization,
    reference: REPLAY_REFERENCE,
    unredeemed: false,
    alreadyAppliedConfirmed: true,
  };
  it.each([
    { playerId: "999" },
    { state: "999" },
    { code: "OTHER" },
    { unredeemed: true },
    { alreadyAppliedConfirmed: undefined },
    { reference: REFERENCE },
  ])("rejects wrong replay scope %j", (change) => {
    expect(() =>
      assertReplayAuthorization(
        { ...replayAuthorization, ...change } as Authorization,
        authorization,
        true,
        true,
      ),
    ).toThrow("replay_authorization_rejected");
  });
  it.each([
    [false, true],
    [true, false],
  ])("requires preserved original consumption and disablement %j", (consumed, disabled) => {
    expect(() =>
      assertReplayAuthorization(replayAuthorization, authorization, consumed, disabled),
    ).toThrow("replay_authorization_rejected");
  });
  it("does not let replay authorization unlock the original provider", async () => {
    const f = fixture();
    await expect(redeem(f.provider(replayAuthorization))).rejects.toThrow("guard_rejected");
    expect(f.transport).not.toHaveBeenCalled();
  });
  it("uses one new durable budget and leaves the consumed original unchanged", async () => {
    const f = fixture({ code: 1, msg: "RECEIVED.", err_code: 40008 });
    consumeMarker(f.marker, new Date(now).toISOString());
    const originalBytes = readFileSync(f.marker, "utf8");
    const replayMarker = f.marker + ".replay";
    f.deps.consume = (at) => consumeMarker(replayMarker, at, REPLAY_REFERENCE);
    assertReplayAuthorization(replayAuthorization, authorization, true, true);
    const make = () =>
      new ExperimentalWhiteoutProvider(replayAuthorization, digest, f.deps, true, REPLAY_REFERENCE);
    const invoke = (p: ExperimentalWhiteoutProvider) =>
      p.redeem(
        { playerId: authorization.playerId, state: authorization.state },
        authorization.code,
        REPLAY_REFERENCE,
      );
    const p = make();
    const results = await Promise.allSettled([invoke(p), invoke(make())]);
    expect(results.filter((r) => r.status === "fulfilled")).toEqual([
      { status: "fulfilled", value: { outcome: "already_redeemed" } },
    ]);
    await expect(invoke(make())).rejects.toThrow("attempt_unavailable");
    expect(f.transport).toHaveBeenCalledTimes(1);
    expect(p.observation.reference).toBe(REPLAY_REFERENCE);
    expect(JSON.parse(readFileSync(replayMarker, "utf8"))).toMatchObject({
      reference: REPLAY_REFERENCE,
      budgetConsumed: true,
    });
    expect(readFileSync(f.marker, "utf8")).toBe(originalBytes);
  });
});

describe("API client over loopback HTTP", () => {
  const success = '{"code":0,"msg":"SUCCESS","err_code":20000,"data":[]}';
  const received = '{"code":1,"msg":"RECEIVED","err_code":40008}';
  const nested = String.raw`{"code":0,"msg":"SUCCESS","err_code":20000,"data":[{"msg":"}:\"{"}]}`;
  const atLimit = success.padEnd(16_384);
  const tooLarge = atLimit + " ";
  const duplicate = String.raw`{"code":1,"\u0063ode":0,"msg":"SUCCESS","err_code":20000}`;
  const invalidUtf8 = Buffer.concat([
    Buffer.from(success.slice(0, -1) + ',"detail":"'),
    Buffer.from([0xff]),
    Buffer.from('"}'),
  ]);
  it.each([
    [200, atLimit, false, "success"],
    [200, nested, false, "success"],
    [200, received, false, "already_redeemed"],
    [200, tooLarge, false, "response_too_large"],
    [200, success, true, "transport_unresolved"],
    [200, duplicate, false, "unexpected_schema"],
    [200, '{"code":1e-400,"msg":"SUCCESS","err_code":20000}', false, "unexpected_schema"],
    [
      200,
      '{"code":0,"msg":"SUCCESS","err_code":20000.000000000000001}',
      false,
      "unexpected_schema",
    ],
    [
      200,
      '{"\\u0063ode":1.00000000000000001,"msg":"RECEIVED","err_code":40008}',
      false,
      "unexpected_schema",
    ],
    [
      200,
      '{"code": 0, "msg":"SUCCESS","err_code": 20000 ,"data":[{"code":1.2e-4}]}',
      false,
      "success",
    ],
    [200, '{"code":0,"msg":"ERROR","msg":"SUCCESS","err_code":20000}', false, "unexpected_schema"],
    [200, '{"code":0,"msg":"SUCCESS","err_code":20000', false, "unexpected_schema"],
    [200, invalidUtf8, false, "unexpected_schema"],
    [307, success, false, "redirect"],
    [401, success, false, "auth_or_challenge"],
    [403, tooLarge, false, "auth_or_challenge"],
    [429, success, true, "rate_limit"],
    [503, tooLarge, false, "http_unresolved"],
  ] as const)("handles HTTP %i (case %#) in one POST", async (status, body, truncated, stop) => {
    const f = fixture();
    const requests: unknown[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      requests.push({
        method: req.method,
        path: req.url,
        contentType: req.headers["content-type"],
        correctLength: Number(req.headers["content-length"]) === bytes.length,
        fields: [...new URLSearchParams(bytes.toString())],
      });
      res.writeHead(status, {
        Connection: "close",
        ...(truncated ? { "Content-Length": Buffer.byteLength(body) + 1 } : {}),
        ...(status === 307 ? { Location: "/unexpected" } : {}),
      });
      // A truncated response can contain a complete, valid success object.
      res.write(body.slice(0, 12));
      res.end(body.slice(12));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw Error("loopback unavailable");
      // Only this test substitutes the socket destination. Forward no routing options.
      https.request
        .mockReset()
        .mockImplementation(
          (url: string, options: RequestOptions, callback: (res: IncomingMessage) => void) => {
            expect(url).toBe(ENDPOINT);
            expect(JSON.parse(readFileSync(f.marker, "utf8"))).toMatchObject({
              budgetConsumed: true,
            });
            return localRequest(
              {
                hostname: "127.0.0.1",
                port: address.port,
                path: new URL(url).pathname,
                method: options.method,
                headers: options.headers,
                signal: options.signal,
                agent: false,
              },
              callback,
            );
          },
        );
      f.deps.transport = onePost;
      const p = f.provider();
      if (stop === "success" || stop === "already_redeemed") {
        await expect(redeem(p)).resolves.toEqual({ outcome: stop });
      } else {
        await expect(redeem(p)).rejects.toThrow(stop);
      }
      expect(p.observation).toMatchObject({ requests: 1, markerConsumed: true, stopReason: stop });
      if (status !== 200) expect(p.observation).toMatchObject({ httpStatus: status, response: {} });
      expect(JSON.stringify(p.observation)).not.toMatch(/SYNTHETIC|123456789|bbbbbbbb|detail/);
      await expect(redeem(f.provider())).rejects.toThrow("attempt_unavailable");
      expect(https.request).toHaveBeenCalledOnce();
      expect(requests).toEqual([
        {
          method: "POST",
          path: new URL(ENDPOINT).pathname,
          contentType: "application/x-www-form-urlencoded",
          correctLength: true,
          fields: [
            ["sign", "b".repeat(32)],
            ["fid", authorization.playerId],
            ["cdk", authorization.code],
            ["kid", authorization.state],
            ["time", String(now / 1000)],
          ],
        },
      ]);
    } finally {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
      https.request.mockReset();
    }
  });
});

describe("native transport with synthetic socket", () => {
  it("preserves a non-JSON 403 without retaining its body or retrying", async () => {
    https.request.mockReset();
    const req = new EventEmitter() as EventEmitter & { end: () => void };
    const res = Object.assign(new EventEmitter(), { statusCode: 403, destroy: vi.fn() });
    https.request.mockImplementation((_url, options, cb) => {
      expect(options.headers).toEqual({
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": expect.any(Number),
        Accept: "application/json, text/plain, */*",
        Origin: "https://wos-giftcode.centurygame.com",
        Referer: "https://wos-giftcode.centurygame.com/",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
      });
      req.end = () => {
        cb(res);
        res.emit("data", Buffer.from("<html>private server response</html>"));
        res.emit("end");
      };
      return req;
    });
    const f = fixture();
    f.deps.transport = onePost;
    const p = f.provider();
    await expect(redeem(p)).rejects.toThrow("auth_or_challenge");
    expect(p.observation).toMatchObject({ httpStatus: 403, response: {} });
    expect(res.destroy).toHaveBeenCalledOnce();
    expect(JSON.stringify(p.observation)).not.toContain("private server response");
    expect(https.request).toHaveBeenCalledTimes(1);
  });
  it("rejects alternate endpoint/method/redirect policy without a socket", async () => {
    https.request.mockClear();
    const base = {
      url: ENDPOINT,
      method: "POST",
      redirect: "error",
      body: "synthetic",
      signal: new AbortController().signal,
    };
    for (const change of [
      { url: "https://example.invalid" },
      { method: "GET" },
      { redirect: "follow" },
    ])
      await expect(onePost({ ...base, ...change } as WireRequest)).rejects.toThrow(
        "transport_guard",
      );
    expect(https.request).not.toHaveBeenCalled();
  });
  it("does not follow a redirect or retry a socket error", async () => {
    https.request.mockReset();
    const req = new EventEmitter() as EventEmitter & { end: () => void };
    const res = new EventEmitter() as EventEmitter & { statusCode: number; destroy: () => void };
    res.statusCode = 302;
    res.destroy = vi.fn();
    https.request.mockImplementation((_url, options, cb) => {
      expect(options.agent).toBe(false);
      req.end = () => cb(res);
      return req;
    });
    const input: WireRequest = {
      url: ENDPOINT,
      method: "POST",
      redirect: "error",
      body: "synthetic",
      signal: new AbortController().signal,
    };
    expect(await onePost(input)).toEqual({ status: 302, body: {} });
    expect(https.request).toHaveBeenCalledTimes(1);
    https.request.mockImplementation(() => {
      const r = new EventEmitter() as typeof req;
      r.end = () => r.emit("error", Error("private"));
      return r;
    });
    await expect(onePost(input)).rejects.toThrow("transport_unresolved");
    expect(https.request).toHaveBeenCalledTimes(2);
  });
});
