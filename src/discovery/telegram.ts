import { isGiftCode } from "../manual-code/transport";
import {
  fetchBoundedRss,
  parseRssChannel,
  parseRssDate,
  plainText,
  RSS_MAX_BODY_BYTES,
  RSS_MAX_ITEMS,
  RSS_TIMEOUT_MS,
  type XmlNode,
} from "./rss";

export const TELEGRAM_SOURCE = "telegram-wosrewards-staging";
export const TELEGRAM_MIN_POLL_SECONDS = 4 * 60 * 60;
export const TELEGRAM_ENDPOINT =
  "https://rsshub.rssforever.com/telegram/channel/wosrewards/includeReply=0";
const channelLink = "https://t.me/s/wosrewards";
const postLink = /^https:\/\/t\.me\/wosrewards\/([1-9][0-9]{0,9})$/;
const maxTelegramPostId = 2_147_483_647;

export interface TelegramSourceConfig {
  readonly endpoint: typeof TELEGRAM_ENDPOINT;
  readonly timeoutMs: number;
  readonly minPollSeconds: number;
}

export interface TelegramPost {
  readonly postId: number;
  readonly sourcePublishedAt: string;
  readonly code: string | null;
}

export function loadTelegramSource(
  source: Readonly<Record<string, unknown>>,
  issues: string[],
): TelegramSourceConfig | null {
  const enabled = source.TELEGRAM_SOURCE_ENABLED;
  if (enabled === undefined || enabled === false || enabled === "false") return null;
  if (enabled !== true && enabled !== "true") {
    issues.push("TELEGRAM_SOURCE_ENABLED must be true or false");
    return null;
  }
  if (source.ENVIRONMENT !== "staging" || source.PROVIDER_MODE !== "mock")
    issues.push("Telegram source requires staging and mock mode");
  return {
    endpoint: TELEGRAM_ENDPOINT,
    timeoutMs: RSS_TIMEOUT_MS,
    minPollSeconds: TELEGRAM_MIN_POLL_SECONDS,
  };
}

type RetryInfo = { readonly retryAfterSeconds: number | null; readonly retryAfterInvalid: boolean };
export type TelegramFetchResult =
  | ({ readonly kind: "ok"; readonly posts: readonly TelegramPost[] } & RetryInfo)
  | ({ readonly kind: "error" | "access_denied" | "rate_limited" } & RetryInfo);

export async function fetchTelegram(
  config: TelegramSourceConfig,
  fetcher: typeof fetch = fetch,
  clock: () => Date = () => new Date(),
): Promise<TelegramFetchResult> {
  const result = await fetchBoundedRss(config, fetcher, clock, parseTelegramFeed, true);
  const retry = {
    retryAfterSeconds: result.retryAfterSeconds,
    retryAfterInvalid: result.retryAfterInvalid,
  };
  if (result.kind === "ok") return { kind: "ok", posts: result.candidates, ...retry };
  if (result.kind === "rate_limited" || result.kind === "access_denied")
    return { kind: result.kind, ...retry };
  return { kind: "error", ...retry };
}

/** Compare markup as inert text. Only the observed five-line announcement can contribute a code. */
function announcementCode(title: string, description: string): string | null {
  if (title !== "✅ New Gift Code") return null;
  const paragraph = /^<p>([\s\S]*)<\/p>$/.exec(description.trim())?.[1];
  if (!paragraph) return null;
  const lines = paragraph
    .replace(/<span class="emoji">(✅|🎁)<\/span>/g, "$1")
    .replace(/<b>(New Gift Code|Code)<\/b>/g, "$1")
    .replace(/<code>([A-Za-z0-9_-]+)<\/code>/g, "$1")
    .split(/<br\s*\/?>/)
    .map((line) => line.trim());
  if (
    lines.length !== 5 ||
    lines[0] !== "✅ New Gift Code" ||
    !/^━{3,32}$/.test(lines[1]!) ||
    lines[2] !== "🎁 Code" ||
    lines[4] !== "└ Status: VALID"
  )
    return null;
  const code = /^├ Code: ([A-Za-z0-9_-]+)$/.exec(lines[3]!)?.[1];
  return isGiftCode(code) ? code : null;
}

function field(parent: XmlNode, name: string, maxLength: number): string | null {
  const matching = parent.children.filter((child) => child.name === name);
  const node = matching[0];
  if (matching.length !== 1 || !node || !plainText(node, maxLength)) return null;
  for (const key of Object.keys(node.attributes)) {
    if (
      name !== "guid" ||
      key !== "isPermaLink" ||
      !["true", "false"].includes(node.attributes[key]!)
    )
      return null;
  }
  return node.text.trim();
}

/** Every post position must identify the selected channel, even when its content is ignored. */
export function parseTelegramFeed(xml: string): readonly TelegramPost[] | null {
  const channel = parseRssChannel(xml);
  if (!channel || field(channel, "link", 256) !== channelLink) return null;
  const items = channel.children.filter((node) => node.name === "item");
  if (items.length > RSS_MAX_ITEMS) return null;
  // A null entry quarantines this identity for the snapshot, regardless of duplicate order.
  const posts = new Map<number, TelegramPost | null>();
  for (const item of items) {
    if (Object.keys(item.attributes).length || item.text.trim()) continue;
    const link = field(item, "link", 256);
    if (link === null || field(item, "guid", 256) !== link) continue;
    const match = postLink.exec(link);
    if (!match) continue;
    const postId = Number(match[1]);
    if (postId > maxTelegramPostId || posts.get(postId) === null) continue;
    const sourcePublishedAt = parseRssDate(field(item, "pubDate", 128) ?? "");
    if (!sourcePublishedAt) {
      posts.set(postId, null);
      continue;
    }
    const title = field(item, "title", 512);
    const description = field(item, "description", RSS_MAX_BODY_BYTES);
    const code = title && description ? announcementCode(title, description) : null;
    const previous = posts.get(postId);
    if (previous && (previous.code !== code || previous.sourcePublishedAt !== sourcePublishedAt))
      posts.set(postId, null);
    else posts.set(postId, { postId, sourcePublishedAt, code });
  }
  const accepted = [...posts.values()].filter((post): post is TelegramPost => post !== null);
  // A feed with entries but no trustworthy positions cannot establish the initial baseline.
  if (items.length > 0 && accepted.length === 0) return null;
  return accepted.sort((a, b) => a.postId - b.postId);
}
