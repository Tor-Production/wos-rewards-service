import { EventEmitter } from "node:events";
import type { RequestOptions } from "node:https";
import { beforeEach, expect, it, vi } from "vitest";

const https = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", () => ({ request: https.request }));
import { sendOnce } from "./transport.js";

const endpoint = "https://wos-giftcode-api.centurygame.com/api/gift_code";
const accept = "application/json, text/plain, */*";
const contentType = "application/x-www-form-urlencoded";
const form = "sign=" + "a".repeat(32) + "&fid=123&cdk=MiXeD_82&kid=456&time=1800000000";

function input(options: RequestInit = {}, url = endpoint) {
  return new Request(url, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": contentType, Accept: accept },
    body: form,
    ...options,
  });
}

class Reply extends EventEmitter {
  statusCode = 200;
  complete = true;
  destroy = vi.fn();
}

function fixture(reply: (res: Reply) => void) {
  const res = new Reply();
  const end = vi.fn((_data: Buffer) => {});
  https.request.mockImplementation(
    (_url: string, _options: RequestOptions, receive: (value: Reply) => void) => {
      const req = Object.assign(new EventEmitter(), { end });
      end.mockImplementation(() => {
        receive(res);
        reply(res);
      });
      return req;
    },
  );
  return { res, end };
}

beforeEach(() => {
  https.request.mockReset();
});

it("sends exactly the approved POST with no shared agent or added headers", async () => {
  const { end } = fixture((res) => {
    res.emit("data", Buffer.alloc(8192, 65));
    res.emit("data", Buffer.alloc(8192, 66));
    res.emit("end");
  });
  const request = input();
  const response = await sendOnce(request);
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("A".repeat(8192) + "B".repeat(8192));
  expect(https.request).toHaveBeenCalledOnce();
  expect(https.request).toHaveBeenCalledWith(
    endpoint,
    {
      method: "POST",
      agent: false,
      signal: request.signal,
      headers: {
        "Content-Type": contentType,
        "Content-Length": Buffer.byteLength(form),
        Accept: accept,
      },
    },
    expect.any(Function),
  );
  expect(end).toHaveBeenCalledExactlyOnceWith(Buffer.from(form));
  await expect(sendOnce(request)).rejects.toThrow("transport_unresolved");
  expect(https.request).toHaveBeenCalledOnce();
});

it("rejects wrong destinations, methods, redirects, headers and cancellation before I/O", async () => {
  const headers = { "Content-Type": contentType, Accept: accept };
  for (const request of [
    input({}, endpoint + "?extra=1"),
    input({}, "https://fixture.invalid/api/gift_code"),
    input({ method: "PUT" }),
    input({ redirect: "follow" }),
    input({ headers: { ...headers, Accept: "*/*" } }),
    input({ headers: { ...headers, "Content-Type": "text/plain" } }),
    input({ headers: { ...headers, Cookie: "test-only" } }),
    input({ headers: { ...headers, Authorization: "test-only" } }),
    input({ headers: { ...headers, Origin: "https://fixture.invalid" } }),
    input({ headers: { ...headers, "Content-Length": "1" } }),
    input({ signal: AbortSignal.abort() }),
    input({ body: "" }),
  ]) {
    await expect(sendOnce(request)).rejects.toThrow("transport_unresolved");
  }
  expect(https.request).not.toHaveBeenCalled();
});

it.each([204, 307, 403, 429, 503])("stops at HTTP %i headers", async (status) => {
  const { res } = fixture(() => {});
  res.statusCode = status;
  const response = await sendOnce(input());
  expect(response.status).toBe(status);
  expect(response.body).toBeNull();
  expect(res.listenerCount("data")).toBe(0);
  expect(res.destroy).toHaveBeenCalledOnce();
  expect(https.request).toHaveBeenCalledOnce();
});

it.each(["oversized", "incomplete", "aborted", "error"])(
  "holds a %s body without a retry",
  async (kind) => {
    const { res } = fixture((stream) => {
      stream.emit("data", Buffer.alloc(16_384));
      if (kind === "oversized") stream.emit("data", Buffer.alloc(1));
      if (kind === "incomplete") stream.complete = false;
      if (kind === "aborted") stream.emit("aborted");
      if (kind === "error") stream.emit("error", new Error("private data"));
      stream.emit("end");
    });
    await expect(sendOnce(input())).rejects.toThrow(/^transport_unresolved$/);
    if (kind === "oversized") expect(res.destroy).toHaveBeenCalledOnce();
    expect(https.request).toHaveBeenCalledOnce();
  },
);

it("does not pass through a native request error or retry it", async () => {
  https.request.mockImplementation(() => {
    const req = new EventEmitter();
    return Object.assign(req, { end: () => req.emit("error", new Error("private data")) });
  });
  await expect(sendOnce(input())).rejects.toThrow(/^transport_unresolved$/);
  expect(https.request).toHaveBeenCalledOnce();
});
