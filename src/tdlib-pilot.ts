import { DurableObject } from "cloudflare:workers";
import { loadTdlibSource, readTdlibCode, type TdlibCodeEvent } from "./discovery/tdlib";
import { errorResponse, manualCodeResponse } from "./http/responses";
import { verifyIngestionAuth } from "./ingest/auth";
import { MockWhiteoutProvider } from "./providers/mock-whiteout-provider";

const sourceChannel = "-1002321668147";
const duration = 48 * 3600;
const queueRecoverySeconds = 3600;
const pilotName = "wosrewards-48h-v1";
const jobsQueue = "wos-rewards-tdlib-pilot-jobs";
const mockPlayer = { playerId: "900000000000000001", state: "0" };

interface PilotBindings {
  TDLIB_CHANNEL_ID: string;
  TDLIB_SOURCE_ENABLED: string;
  TDLIB_INGEST_SECRET: string;
  PILOT_START_UNIX: string;
  PILOT_JOBS: Queue;
  PILOT_WINDOW: DurableObjectNamespace<TdlibPilotWindow>;
}

type Window = {
  starts_at: number;
  message_id: string | null;
  code: string | null;
  published_at: string | null;
  accepted_at: number | null;
  queued_at: number | null;
  completed_at: number | null;
  dispatch_failed_at: number | null;
};

function configuredStart(raw: string): number {
  if (!/^\d{10}$/.test(raw)) return 0;
  return Number(raw);
}

export class TdlibPilotWindow extends DurableObject<PilotBindings> {
  private dispatching: Promise<boolean> | undefined;

  constructor(ctx: DurableObjectState, env: PilotBindings) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS pilot_window (
      id INTEGER PRIMARY KEY CHECK(id=1), starts_at INTEGER NOT NULL,
      message_id TEXT, code TEXT, published_at TEXT, accepted_at INTEGER,
      queued_at INTEGER, completed_at INTEGER, mock_receipt TEXT, dispatch_failed_at INTEGER
    )`);
    const columns = ctx.storage.sql
      .exec<{ name: string }>("PRAGMA table_info(pilot_window)")
      .toArray();
    if (!columns.some((column) => column.name === "dispatch_failed_at")) {
      ctx.storage.sql.exec("ALTER TABLE pilot_window ADD COLUMN dispatch_failed_at INTEGER");
    }
    const row = this.window();
    if (row?.accepted_at && !row.queued_at && !row.completed_at && !row.dispatch_failed_at) {
      // Earlier versions could leave a receipt without a queued message or a recovery alarm.
      ctx.blockConcurrencyWhile(async () => {
        if ((await ctx.storage.getAlarm()) === null)
          await ctx.storage.setAlarm(Date.now() + 60_000);
      });
    }
  }

  private window(): Window | null {
    return (
      this.ctx.storage.sql.exec<Window>("SELECT * FROM pilot_window WHERE id=1").toArray()[0] ??
      null
    );
  }

  private initialize(): Window | null {
    const start = configuredStart(this.env.PILOT_START_UNIX);
    if (start) {
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO pilot_window(id,starts_at) VALUES (1,?)",
        start,
      );
    }
    return this.window();
  }

  async status() {
    const row = this.initialize();
    const now = Date.now() / 1000;
    const armed = row !== null && configuredStart(this.env.PILOT_START_UNIX) === row.starts_at;
    let state = "disabled";
    if (row?.completed_at) state = "completed";
    else if (row?.dispatch_failed_at) state = "dispatch_failed";
    else if (row?.accepted_at) state = "accepted";
    else if (row && armed) {
      if (now < row.starts_at) state = "scheduled";
      else state = now < row.starts_at + duration ? "waiting" : "expired";
    }
    return {
      state,
      starts_at: row?.starts_at ?? null,
      ends_at: row ? row.starts_at + duration : null,
      accepted_events: row?.message_id ? 1 : 0,
      message_id: row?.message_id ?? null,
      accepted_at: row?.accepted_at ?? null,
      queued_at: row?.queued_at ?? null,
      completed_at: row?.completed_at ?? null,
      dispatch_failed_at: row?.dispatch_failed_at ?? null,
      mock_successes: row?.completed_at ? 1 : 0,
    };
  }

  async accept(
    event: TdlibCodeEvent,
  ): Promise<"accepted" | "duplicate" | "closed" | "dispatch_failed"> {
    const row = this.initialize();
    if (!row || configuredStart(this.env.PILOT_START_UNIX) !== row.starts_at) return "closed";
    if (row.message_id) {
      if (
        row.message_id !== event.message_id ||
        row.code !== event.code ||
        row.published_at !== event.published_at
      )
        return "closed";
      return (await this.enqueue()) ? "duplicate" : "dispatch_failed";
    }
    const published = Date.parse(event.published_at) / 1000;
    if (published < row.starts_at || published >= row.starts_at + duration) return "closed";
    const now = Date.now() / 1000;
    if (now < row.starts_at || now >= row.starts_at + duration) return "closed";

    // Arm recovery before claiming. A crash after the insert can never leave an
    // accepted post without either a queue message or a durable recovery alarm.
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
    const changes = this.ctx.storage.sql.exec(
      `UPDATE pilot_window
      SET message_id=?, code=?, published_at=?, accepted_at=unixepoch()
      WHERE id=1 AND message_id IS NULL AND unixepoch()>=starts_at AND unixepoch()<starts_at+?`,
      event.message_id,
      event.code,
      event.published_at,
      duration,
    ).rowsWritten;
    if (!changes) {
      const winner = this.window();
      if (
        winner?.message_id !== event.message_id ||
        winner.code !== event.code ||
        winner.published_at !== event.published_at
      )
        return "closed";
    }
    if (!(await this.enqueue())) return "dispatch_failed";
    return changes ? "accepted" : "duplicate";
  }

  private enqueue(): Promise<boolean> {
    // A retry can arrive while a queue send is in flight. All callers observe its outcome.
    this.dispatching ??= this.sendJob().finally(() => {
      this.dispatching = undefined;
    });
    return this.dispatching;
  }

  private async sendJob(): Promise<boolean> {
    const row = this.window();
    if (!row?.message_id || !row.accepted_at) throw new Error("missing_pilot_job");
    if (row.queued_at || row.completed_at) return true;
    if (row.dispatch_failed_at) return false;
    try {
      await this.env.PILOT_JOBS.send({ message_id: row.message_id });
    } catch (error) {
      if (Date.now() / 1000 < row.accepted_at + queueRecoverySeconds) throw error;
      const failed = this.ctx.storage.sql.exec(
        "UPDATE pilot_window SET dispatch_failed_at=unixepoch() WHERE id=1 AND queued_at IS NULL AND completed_at IS NULL",
      );
      // A delivery can reach the consumer even when the producer loses its acknowledgement.
      return failed.rowsWritten === 0;
    }
    this.ctx.storage.sql.exec(
      "UPDATE pilot_window SET queued_at=COALESCE(queued_at,unixepoch()) WHERE id=1",
    );
    return true;
  }

  override async alarm(): Promise<void> {
    const row = this.window();
    if (!row?.accepted_at || row.queued_at || row.completed_at || row.dispatch_failed_at) return;
    // The next retry also survives an outage during this alarm invocation.
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
    await this.enqueue();
  }

  async redeem(messageId: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const row = this.window();
      if (!row || row.message_id !== messageId || !row.code || row.completed_at) return;
      const provider = new MockWhiteoutProvider();
      const result = await provider.redeem(
        mockPlayer,
        row.code,
        `tdlib-pilot:${messageId}:${mockPlayer.playerId}`,
      );
      if (result.outcome !== "success" || !result.providerReceipt)
        throw new Error("unexpected_mock_result");
      this.ctx.storage.sql.exec(
        "UPDATE pilot_window SET queued_at=COALESCE(queued_at,unixepoch()),completed_at=unixepoch(),mock_receipt=?,dispatch_failed_at=NULL WHERE id=1",
        result.providerReceipt,
      );
    });
  }
}

export default {
  async fetch(request: Request, env: PilotBindings): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/health" && request.method === "GET") return Response.json({ status: "ok" });
    const status = path === "/pilot-status" && request.method === "GET";
    if (!status && !(path === "/tdlib-code" && request.method === "POST"))
      return errorResponse("not_found");
    const source = loadTdlibSource({ ...env }, []);
    if (!source || source.chatId !== sourceChannel) return errorResponse("invalid_configuration");
    try {
      const object = env.PILOT_WINDOW.getByName(pilotName);
      if (status) {
        if (!(await verifyIngestionAuth(request, source.secret)))
          return errorResponse("unauthorized");
        return Response.json(await object.status(), { headers: { "cache-control": "no-store" } });
      }
      const event = await readTdlibCode(request, source, new Date());
      if (event instanceof Response) return event;
      const result = await object.accept(event);
      if (result === "closed") return Response.json({ error: "pilot_closed" }, { status: 410 });
      if (result === "dispatch_failed")
        return Response.json({ error: "pilot_dispatch_failed" }, { status: 410 });
      return manualCodeResponse(result);
    } catch {
      return errorResponse("unavailable");
    }
  },
  async queue(batch: MessageBatch<unknown>, env: PilotBindings): Promise<void> {
    if (batch.queue !== jobsQueue) throw new Error("unexpected_pilot_queue");
    for (const message of batch.messages) {
      const body = message.body;
      if (
        !body ||
        typeof body !== "object" ||
        !("message_id" in body) ||
        typeof body.message_id !== "string"
      )
        throw new Error("invalid_pilot_job");
      await env.PILOT_WINDOW.getByName(pilotName).redeem(body.message_id);
      message.ack();
    }
  },
} satisfies ExportedHandler<PilotBindings>;
