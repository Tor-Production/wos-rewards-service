export interface SyntheticTelegramPost {
  readonly postId: number;
  readonly code?: string;
  readonly title?: string;
  readonly description?: string;
  readonly link?: string;
  readonly guid?: string;
  readonly pubDate?: string;
}

export function telegramDescription(code: string): string {
  return `<p><span class="emoji">✅</span> <b>New Gift Code</b><br>━━━━━━━━━━<br><span class="emoji">🎁</span> <b>Code</b><br>├ Code: <code>${code}</code><br>└ Status: VALID</p>`;
}

export function telegramFeed(posts: readonly SyntheticTelegramPost[] = []): string {
  const items = posts.map((post) => {
    const link = post.link ?? `https://t.me/wosrewards/${post.postId}`;
    const description = post.description ?? telegramDescription(post.code ?? "Example52");
    return `<item><title><![CDATA[${post.title ?? "✅ New Gift Code"}]]></title>
      <description><![CDATA[${description}]]></description><link>${link}</link>
      <guid isPermaLink="false">${post.guid ?? link}</guid>
      <pubDate>${post.pubDate ?? "Sun, 29 Nov 2026 10:00:00 GMT"}</pubDate></item>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>
      <title>WOS Rewards</title><link>https://t.me/s/wosrewards</link>
      <description>Example channel</description>
      <atom:link href="https://rsshub.rssforever.com/telegram/channel/wosrewards/includeReply=0" rel="self" type="application/rss+xml"/>
      ${items.join("\n")}</channel></rss>`;
}
