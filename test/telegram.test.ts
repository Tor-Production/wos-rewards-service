import { describe, expect, it, vi } from "vitest";
import {
  fetchTelegram,
  loadTelegramSource,
  parseTelegramFeed,
  TELEGRAM_ENDPOINT,
} from "../src/discovery/telegram";
import { telegramDescription, telegramFeed } from "./support/telegram";

const config = { endpoint: TELEGRAM_ENDPOINT, minPollSeconds: 14400, timeoutMs: 10000 } as const;
const first = { postId: 20, code: "Case_Sensitive-52" };
const utc = "2026-11-29T10:00:00.000Z";

describe("Telegram RSSHub feed", () => {
  it("accepts the same visible announcement with plain labels and self-closing breaks", () => {
    const description =
      "<p>✅ New Gift Code<br/>━━━━━━━━━━<br/>🎁 Code<br/>├ Code: Case_Sensitive-52<br/>└ Status: VALID</p>";
    expect(parseTelegramFeed(telegramFeed([{ ...first, description }]))?.[0]?.code).toBe(
      first.code,
    );
  });

  it("rejects unexpected attributes even when they share JavaScript property names", () => {
    const xml = telegramFeed([first]).replace(
      "<link>https://t.me/wosrewards/",
      '<link __proto__="x">https://t.me/wosrewards/',
    );
    expect(parseTelegramFeed(xml)).toBeNull();
  });

  it("orders original posts by their numeric id and deduplicates repeated entries", () => {
    const posts = [first, { postId: 9, code: "Earlier" }, first];
    expect(parseTelegramFeed(telegramFeed(posts))).toEqual([
      { postId: 9, code: "Earlier", sourcePublishedAt: utc },
      { postId: 20, code: "Case_Sensitive-52", sourcePublishedAt: utc },
    ]);
  });

  it("keeps original post identity but ignores announcements outside the message contract", () => {
    const body = telegramDescription("Test52");
    const descriptions = [
      body.replace("VALID", "INVALID"),
      body.replace("VALID", "valid"),
      body.replace("VALID", "VALID until tomorrow"),
      body.replace("New Gift Code", "Quoted post"),
      body.replace("Test52", "invalid token"),
      body.replace("Test52", "x".repeat(65)),
      body.replace("</p>", "<br>├ Code: <code>SECOND</code></p>"),
      body.replace("<code>", '<code style="display:none">'),
      body.replace("Test52", "<b>Test52</b>"),
      `<blockquote>${body}</blockquote>`,
      body.replace("Test52", "T&#101;st52"),
    ];
    const entries = descriptions.map((description, i) => ({ postId: i + 1, description }));
    const result = parseTelegramFeed(
      telegramFeed([...entries, { postId: 90, title: "Other title" }, first]),
    );
    expect(result).toHaveLength(entries.length + 2);
    expect(result?.filter((post) => post.code !== null)).toEqual([
      { postId: first.postId, code: first.code, sourcePublishedAt: utc },
    ]);
  });

  it("rejects conflicting copies in the same snapshot", () => {
    expect(parseTelegramFeed(telegramFeed([first, { ...first, code: "Edited52" }]))).toBeNull();
    expect(
      parseTelegramFeed(
        telegramFeed([first, { ...first, pubDate: "Mon, 30 Nov 2026 10:00:00 GMT" }]),
      ),
    ).toBeNull();
  });

  it("keeps good siblings but excludes every copy of a conflicting ID, in either order", () => {
    const good = { postId: 19, code: "Good52" };
    const expected = [{ ...good, sourcePublishedAt: utc }];
    for (const conflicting of [
      { ...first, code: "Edit52" },
      { ...first, pubDate: "Mon, 30 Nov 2026 10:00:00 GMT" },
      { ...first, pubDate: "broken" },
    ]) {
      const mixed = [first, conflicting, good, first];
      expect(parseTelegramFeed(telegramFeed(mixed))).toEqual(expected);
      expect(parseTelegramFeed(telegramFeed(mixed.reverse()))).toEqual(expected);
    }
  });

  it("retains valid positions from a mixed feed, including the largest Telegram message ID", () => {
    const last = { postId: 2_147_483_647, code: "Last52" };
    const invalid = [
      { ...first, postId: 0 },
      { ...first, postId: 2_147_483_648 },
      { ...first, postId: 4_294_967_297 },
      { ...first, postId: 25, pubDate: "invalid" },
      { ...first, postId: 26, guid: "https://t.me/wosrewards/27" },
      { ...first, postId: 28, link: "https://t.me/anotherchannel/28" },
    ];
    expect(parseTelegramFeed(telegramFeed(invalid))).toBeNull();
    expect(parseTelegramFeed(telegramFeed([last, ...invalid, first]))).toEqual([
      { ...first, sourcePublishedAt: utc },
      { ...last, sourcePublishedAt: utc },
    ]);
  });

  it.each([
    "http://t.me/wosrewards/20",
    "https://t.me/anotherchannel/20",
    "https://t.me.evil.invalid/wosrewards/20",
    "https://user@t.me/wosrewards/20",
    "https://t.me/s/wosrewards/20",
    "https://t.me/wosrewards/20?reply=1",
    "https://t.me/wosrewards/020",
    "https://t.me/wosrewards/0",
    "https://t.me/wosrewards/9007199254740993",
  ])("rejects noncanonical post identity %s", (link) => {
    expect(parseTelegramFeed(telegramFeed([{ ...first, link }]))).toBeNull();
  });

  it("rejects wrong channel, divergent GUID, ambiguous identity and invalid dates", () => {
    const feed = telegramFeed([first]);
    for (const xml of [
      feed.replace("https://t.me/s/wosrewards", "https://t.me/s/anotherchannel"),
      feed.replace("<title>WOS Rewards</title>", "<link>https://t.me/s/other</link>"),
      telegramFeed([{ ...first, guid: "https://t.me/wosrewards/21" }]),
      feed.replace("</guid>", "</guid><guid>https://t.me/wosrewards/20</guid>"),
      feed.replace('isPermaLink="false"', 'other="true"'),
      telegramFeed([{ ...first, pubDate: "Mon, 29 Nov 2026 10:00:00 GMT" }]),
      feed.replace(/<pubDate>.*?<\/pubDate>/, ""),
    ])
      expect(parseTelegramFeed(xml)).toBeNull();
  });

  it("rejects malformed XML, DTD, oversized and excessive item lists", () => {
    const feed = telegramFeed([first]);
    for (const xml of [
      feed.replace("</channel>", "</item>"),
      feed.replace("<channel>", '<!DOCTYPE rss SYSTEM "https://example.invalid/"><channel>'),
      feed.replace("Example channel", "&unknown;"),
      feed + " ".repeat(65536),
      telegramFeed(Array.from({ length: 101 }, (_, i) => ({ postId: i + 1 }))),
    ])
      expect(parseTelegramFeed(xml)).toBeNull();
    expect(parseTelegramFeed(telegramFeed([]))).toEqual([]);
  });

  it("accepts one bounded XML response from the configured relay", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(telegramFeed([first]), {
          headers: { "content-type": "application/xml; charset=utf-8" },
        }),
    );
    expect(await fetchTelegram(config, fetcher)).toEqual({
      kind: "ok",
      posts: [{ postId: first.postId, code: first.code, sourcePublishedAt: utc }],
      retryAfterSeconds: null,
      retryAfterInvalid: false,
    });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      TELEGRAM_ENDPOINT,
      expect.objectContaining({
        method: "GET",
        redirect: "manual",
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("never follows redirects or links and classifies bad bodies, denial, and throttling", async () => {
    const samples = [
      [
        new Response(null, { status: 302, headers: { location: "https://other.invalid" } }),
        "error",
      ],
      [new Response(null, { status: 403 }), "access_denied"],
      [new Response(null, { status: 429, headers: { "retry-after": "19900" } }), "rate_limited"],
      [new Response(telegramFeed([]), { headers: { "content-type": "text/html" } }), "error"],
      [
        new Response("x".repeat(65537), { headers: { "content-type": "application/xml" } }),
        "error",
      ],
      [
        new Response("x", {
          headers: { "content-type": "application/xml", "content-length": "65537" },
        }),
        "error",
      ],
      [
        new Response(new Uint8Array([255]), { headers: { "content-type": "application/xml" } }),
        "error",
      ],
    ] as const;
    for (const [response, kind] of samples) {
      const fetcher = vi.fn(async () => response);
      const result = await fetchTelegram(config, fetcher);
      expect(result.kind).toBe(kind);
      if (kind === "rate_limited") expect(result.retryAfterSeconds).toBe(19900);
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });

  it("enables only by explicit staging/mock opt-in and fixes the endpoint and cadence", () => {
    expect(loadTelegramSource({}, [])).toBeNull();
    expect(loadTelegramSource({ TELEGRAM_SOURCE_ENABLED: "false" }, [])).toBeNull();
    const issues: string[] = [];
    expect(loadTelegramSource({ TELEGRAM_SOURCE_ENABLED: "maybe" }, issues)).toBeNull();
    expect(issues).toHaveLength(1);
    loadTelegramSource(
      { TELEGRAM_SOURCE_ENABLED: true, ENVIRONMENT: "production", PROVIDER_MODE: "mock" },
      issues,
    );
    loadTelegramSource(
      { TELEGRAM_SOURCE_ENABLED: true, ENVIRONMENT: "staging", PROVIDER_MODE: "real" },
      issues,
    );
    expect(issues).toHaveLength(3);
    expect(
      loadTelegramSource(
        { TELEGRAM_SOURCE_ENABLED: "true", ENVIRONMENT: "staging", PROVIDER_MODE: "mock" },
        [],
      ),
    ).toEqual(config);
  });
});
