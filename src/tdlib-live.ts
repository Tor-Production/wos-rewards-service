import { DurableObject } from "cloudflare:workers";
import {
  isBridgePost,
  telegramChannel as sourceChannel,
  type BridgeResult,
  type TelegramReceiver,
} from "./discovery/telegram-bridge";
import {
  isFreshTdlibCode,
  isTdlibCodePayload,
  loadTdlibSource,
  readTdlibCode,
  type TdlibCodeEvent,
} from "./discovery/tdlib";
import { errorResponse, manualCodeResponse } from "./http/responses";
import { verifyIngestionAuth } from "./ingest/auth";
import { MockWhiteoutProvider } from "./providers/mock-whiteout-provider";

const queueName = "wos-rewards-tdlib-live-jobs";
const mockPlayer = { playerId: "900000000000000001", state: "0" };

type LiveJob = TdlibCodeEvent | { event: TdlibCodeEvent; after: string };
type BridgeStatus = Exclude<BridgeResult, "unavailable">;

interface LiveBindings {
  TDLIB_CHANNEL_ID: string;
  TDLIB_SOURCE_ENABLED: string;
  TDLIB_INGEST_SECRET: string;
  TDLIB_BRIDGE_AFTER?: string;
  PRIMARY_STAGING?: TelegramReceiver;
  LIVE_JOBS: Queue<LiveJob>;
  LIVE_INBOX: DurableObjectNamespace<TdlibLiveInbox>;
}

type Post = { code: string; published_at: string };
type Code = {
  completed_at: number | null;
  original_message_id: string;
  bridge_after: string | null;
  bridge_status: "pending" | BridgeStatus | null;
};
type IntakeResult = "accepted" | "duplicate" | "conflict" | "unavailable";

export class TdlibLiveInbox extends DurableObject<LiveBindings> {
  constructor(ctx: DurableObjectState, env: LiveBindings) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS codes (
      code TEXT PRIMARY KEY, original_message_id TEXT NOT NULL, completed_at INTEGER, mock_receipt TEXT
    );
    CREATE TABLE IF NOT EXISTS posts (
      message_id TEXT PRIMARY KEY, code TEXT NOT NULL REFERENCES codes(code),
      published_at TEXT NOT NULL, accepted_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS bridge (
      code TEXT PRIMARY KEY REFERENCES codes(code), activation TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','duplicate','rejected'))
    );`);
  }

  private post(messageId: string) {
    return this.ctx.storage.sql
      .exec<Post>("SELECT code,published_at FROM posts WHERE message_id=?", messageId)
      .toArray()[0];
  }

  private code(value: string) {
    return this.ctx.storage.sql
      .exec<Code>(
        `SELECT c.completed_at,c.original_message_id,b.activation AS bridge_after,b.status AS bridge_status
         FROM codes c LEFT JOIN bridge b ON b.code=c.code WHERE c.code=?`,
        value,
      )
      .toArray()[0];
  }

  private record(event: TdlibCodeEvent, after?: string) {
    this.ctx.storage.transactionSync(() => {
      const inserted = this.ctx.storage.sql.exec(
        "INSERT INTO codes(code,original_message_id) VALUES (?,?) ON CONFLICT(code) DO NOTHING",
        event.code,
        event.message_id,
      ).rowsWritten;
      // A delayed job or a repost must never promote an existing code.
      if (inserted && after)
        this.ctx.storage.sql.exec(
          "INSERT INTO bridge(code,activation) VALUES (?,?)",
          event.code,
          after,
        );
      this.ctx.storage.sql.exec(
        "INSERT INTO posts(message_id,code,published_at) VALUES (?,?,?)",
        event.message_id,
        event.code,
        event.published_at,
      );
    });
  }

  accept(event: TdlibCodeEvent): Promise<IntakeResult> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const post = this.post(event.message_id);
      if (post) {
        return post.code === event.code && post.published_at === event.published_at
          ? "duplicate"
          : "conflict";
      }
      const existing = this.code(event.code);
      const activation = this.env.TDLIB_BRIDGE_AFTER;
      const now = new Date();
      const after =
        !existing &&
        activation &&
        isBridgePost(event, activation, now) &&
        isFreshTdlibCode(event, now)
          ? activation
          : undefined;
      if (!existing) {
        // Queue the complete validated event before acknowledging any new code.
        // The consumer can reconstruct the receipt even if the producer dies here.
        try {
          await this.env.LIVE_JOBS.send(after ? { event, after } : event);
        } catch {
          return "unavailable";
        }
      }
      this.record(event, after);
      return existing ? "duplicate" : "accepted";
    });
  }

  redeem(event: TdlibCodeEvent, after?: string): Promise<"completed" | "conflict" | "forward"> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const post = this.post(event.message_id);
      if (post && (post.code !== event.code || post.published_at !== event.published_at))
        return "conflict";
      if (!post) this.record(event, after);
      const code = this.code(event.code)!;
      if (code.completed_at == null) {
        const result = await new MockWhiteoutProvider().redeem(
          mockPlayer,
          event.code,
          `tdlib-live:${sourceChannel}:${event.code}:${mockPlayer.playerId}`,
        );
        if (result.outcome !== "success" || !result.providerReceipt)
          throw new Error("unexpected_mock_result");
        this.ctx.storage.sql.exec(
          "UPDATE codes SET completed_at=unixepoch(),mock_receipt=? WHERE code=?",
          result.providerReceipt,
          event.code,
        );
      }
      return code.original_message_id === event.message_id &&
        code.bridge_status === "pending" &&
        code.bridge_after === after
        ? "forward"
        : "completed";
    });
  }

  async finishBridge(code: string, after: string, result: BridgeStatus) {
    this.ctx.storage.sql.exec(
      "UPDATE bridge SET status=? WHERE code=? AND activation=? AND status='pending'",
      result,
      code,
      after,
    );
  }

  async status() {
    const sql = this.ctx.storage.sql;
    const totals = sql
      .exec<{ accepted_events: number; unique_codes: number; mock_successes: number }>(
        "SELECT (SELECT COUNT(*) FROM posts) AS accepted_events, COUNT(*) AS unique_codes, COUNT(completed_at) AS mock_successes FROM codes",
      )
      .one();
    const bridge = sql
      .exec<Record<string, number>>(
        `SELECT COUNT(*) FILTER (WHERE status='pending') AS bridge_pending,
                COUNT(*) FILTER (WHERE status='accepted') AS bridge_accepted,
                COUNT(*) FILTER (WHERE status='duplicate') AS bridge_duplicate,
                COUNT(*) FILTER (WHERE status='rejected') AS bridge_rejected FROM bridge`,
      )
      .one();
    const recent = sql
      .exec<{
        message_id: string;
        code: string;
        published_at: string;
        accepted_at: number;
        original_message_id: string;
        completed_at: number | null;
        bridge_status: Code["bridge_status"];
      }>(
        `SELECT p.message_id,p.code,p.published_at,p.accepted_at,c.original_message_id,c.completed_at,
          b.status AS bridge_status FROM posts p JOIN codes c ON c.code=p.code
          LEFT JOIN bridge b ON b.code=c.code AND p.message_id=c.original_message_id
          ORDER BY p.rowid DESC LIMIT 20`,
      )
      .toArray();
    const oldest_pending = sql
      .exec<{ code: string; original_message_id: string }>(
        "SELECT code,original_message_id FROM codes WHERE completed_at IS NULL ORDER BY rowid LIMIT 20",
      )
      .toArray();
    // The local mock can be complete while a handoff is still retrying or parked in the DLQ.
    const oldest_bridge_pending = sql
      .exec<{ code: string; original_message_id: string; activation: string }>(
        `SELECT b.code,c.original_message_id,b.activation FROM bridge b
         JOIN codes c ON c.code=b.code WHERE b.status='pending' ORDER BY b.rowid LIMIT 20`,
      )
      .toArray();
    return { ...totals, ...bridge, recent, oldest_pending, oldest_bridge_pending };
  }
}

function readJob(body: unknown, now: Date): { event: TdlibCodeEvent; after?: string } {
  // Legacy jobs must complete locally, even after a later activation.
  if (isTdlibCodePayload(body, now) && body.chat_id === sourceChannel) return { event: body };
  if (
    body &&
    typeof body === "object" &&
    "event" in body &&
    "after" in body &&
    Object.keys(body).length === 2 &&
    typeof body.after === "string" &&
    isBridgePost(body.event, body.after, now)
  )
    return { event: body.event, after: body.after };
  throw new Error("invalid_live_job");
}

async function forward(
  env: LiveBindings,
  event: TdlibCodeEvent,
  after: string,
): Promise<BridgeResult> {
  if (
    env.TDLIB_BRIDGE_AFTER !== after ||
    !env.PRIMARY_STAGING ||
    loadTdlibSource({ ...env }, [])?.chatId !== sourceChannel
  )
    return "unavailable";
  try {
    // Only the receiver can distinguish an expired post from a lost reply after commit.
    return await env.PRIMARY_STAGING.acceptTelegram(event, after);
  } catch {
    // A lost reply may follow a committed D1 batch. Retry the exact same event.
    return "unavailable";
  }
}

export default {
  async fetch(request: Request, env: LiveBindings): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/health" && request.method === "GET") return Response.json({ status: "ok" });
    const status = path === "/tdlib-status" && request.method === "GET";
    if (!status && !(path === "/tdlib-code" && request.method === "POST"))
      return errorResponse("not_found");
    const source = loadTdlibSource({ ...env }, []);
    if (!source || source.chatId !== sourceChannel) return errorResponse("invalid_configuration");
    try {
      const inbox = env.LIVE_INBOX.getByName(sourceChannel);
      if (status) {
        if (!(await verifyIngestionAuth(request, source.secret)))
          return errorResponse("unauthorized");
        return Response.json(await inbox.status(), { headers: { "cache-control": "no-store" } });
      }
      const event = await readTdlibCode(request, source, new Date());
      if (event instanceof Response) return event;
      const result = await inbox.accept(event);
      if (result === "conflict")
        return Response.json({ error: "message_conflict" }, { status: 409 });
      return manualCodeResponse(result);
    } catch {
      return errorResponse("unavailable");
    }
  },

  async queue(batch: MessageBatch<unknown>, env: LiveBindings): Promise<void> {
    if (batch.queue !== queueName) throw new Error("unexpected_live_queue");
    const inbox = env.LIVE_INBOX.getByName(sourceChannel);
    for (const message of batch.messages) {
      const { event, after } = readJob(message.body, new Date());
      const state = await inbox.redeem(event, after);
      if (state === "conflict") throw new Error("live_job_conflict");
      if (state === "forward" && after) {
        const result = await forward(env, event, after);
        if (result === "unavailable") {
          message.retry({ delaySeconds: 60 });
          continue;
        }
        await inbox.finishBridge(event.code, after, result);
      }
      message.ack();
    }
  },
} satisfies ExportedHandler<LiveBindings>;
