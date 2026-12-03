import { DurableObject } from "cloudflare:workers";
import {
  isTdlibCodePayload,
  loadTdlibSource,
  readTdlibCode,
  type TdlibCodeEvent,
} from "./discovery/tdlib";
import { errorResponse, manualCodeResponse } from "./http/responses";
import { verifyIngestionAuth } from "./ingest/auth";
import { MockWhiteoutProvider } from "./providers/mock-whiteout-provider";

const sourceChannel = "-1002321668147";
const queueName = "wos-rewards-tdlib-live-jobs";
const mockPlayer = { playerId: "900000000000000001", state: "0" };

interface LiveBindings {
  TDLIB_CHANNEL_ID: string;
  TDLIB_SOURCE_ENABLED: string;
  TDLIB_INGEST_SECRET: string;
  LIVE_JOBS: Queue<TdlibCodeEvent>;
  LIVE_INBOX: DurableObjectNamespace<TdlibLiveInbox>;
}

type Post = { code: string; published_at: string };
type Code = { completed_at: number | null };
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
    );`);
  }

  private post(messageId: string) {
    return this.ctx.storage.sql
      .exec<Post>("SELECT code,published_at FROM posts WHERE message_id=?", messageId)
      .toArray()[0];
  }

  private code(value: string) {
    return this.ctx.storage.sql
      .exec<Code>("SELECT completed_at FROM codes WHERE code=?", value)
      .toArray()[0];
  }

  private record(event: TdlibCodeEvent) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT INTO codes(code,original_message_id) VALUES (?,?) ON CONFLICT(code) DO NOTHING",
        event.code,
        event.message_id,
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
      if (!existing) {
        // Queue the complete validated event before acknowledging any new code.
        // The consumer can reconstruct the receipt even if the producer dies here.
        try {
          await this.env.LIVE_JOBS.send(event);
        } catch {
          return "unavailable";
        }
      }
      this.record(event);
      return existing ? "duplicate" : "accepted";
    });
  }

  redeem(event: TdlibCodeEvent): Promise<"completed" | "conflict"> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const post = this.post(event.message_id);
      if (post && (post.code !== event.code || post.published_at !== event.published_at))
        return "conflict";
      if (!post) this.record(event);
      if (this.code(event.code)?.completed_at != null) return "completed";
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
      return "completed";
    });
  }

  async status() {
    const sql = this.ctx.storage.sql;
    const totals = sql
      .exec<{ accepted_events: number; unique_codes: number; mock_successes: number }>(
        "SELECT (SELECT COUNT(*) FROM posts) AS accepted_events, COUNT(*) AS unique_codes, COUNT(completed_at) AS mock_successes FROM codes",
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
      }>(
        `SELECT p.message_id,p.code,p.published_at,p.accepted_at,c.original_message_id,c.completed_at
        FROM posts p JOIN codes c ON c.code=p.code ORDER BY p.rowid DESC LIMIT 20`,
      )
      .toArray();
    const oldest_pending = sql
      .exec<{ code: string; original_message_id: string }>(
        "SELECT code,original_message_id FROM codes WHERE completed_at IS NULL ORDER BY rowid LIMIT 20",
      )
      .toArray();
    return { ...totals, recent, oldest_pending };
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
      // Freshness was checked at HTTP intake. A delayed job must still complete.
      if (!isTdlibCodePayload(message.body, new Date()) || message.body.chat_id !== sourceChannel)
        throw new Error("invalid_live_job");
      if ((await inbox.redeem(message.body)) === "conflict") throw new Error("live_job_conflict");
      message.ack();
    }
  },
} satisfies ExportedHandler<LiveBindings>;
