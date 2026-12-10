import { DurableObject } from "cloudflare:workers";
import { applyChange, isId, validateOp, type BoardObject, type Op } from "../shared/doc";
import {
  CLOSE,
  MSG_LIMITS,
  cleanText,
  PROTOCOL,
  type ClientMsg,
  type Level,
  type NackCode,
  type Peer,
  type Role,
  type SeqOp,
  type ServerMsg,
} from "../shared/protocol";
import { periodKey } from "./budget";
import { settings, type Env } from "./env";

/**
 * One Durable Object per shared board.
 *
 * Storage (SQLite):
 *   meta(k, v)              board id, createdAt, expiresAt, usage bookkeeping
 *   objects(id, data)       the materialised board (the "snapshot")
 *   ops(seq, op_id, by, data) recent op log for catch-up and retransmit de-duplication
 *
 * Every accepted op gets the next board sequence number and is written in one
 * transaction. The ack/broadcast are sent after that write: the DO output gate
 * holds outgoing messages until storage confirms, so "saved" really means saved.
 *
 * WebSockets use the Hibernation API; per-connection state lives in the socket
 * attachment so it survives eviction.
 */

const OPS_KEEP = 1000; // ops kept for catch-up
const OPS_LOG_MAX_BYTES = 1_500_000;
const FLUSH_INTERVAL_MS = 60_000;
const EDIT_GRACE_MS = 15_000;
/** Extending writes storage: at most once a second per board. */
const EXTEND_MIN_STEP_MS = 1000;
const PING_INTERVAL_S = 40;
const PEER_COLORS = ["#e03131", "#1971c2", "#2f9e44", "#f08c00", "#9c36b5", "#0c8599", "#e8590c", "#5c940d", "#c2255c", "#3b5bdb"];

interface Attachment {
  role: Role;
  cid: string | null;
  name: string;
  color: string;
  joinedAt: number;
  expiresAt: number;
  /** token bucket */
  tk: number;
  tt: number;
  /** unreported usage */
  msgs: number;
  bytes: number;
  drops: number;
  /** delivered once in the welcome, then removed */
  viewKey?: string;
  ticket?: string;
}

interface Meta {
  boardId: string;
  /** Absent on boards created before titles existed. */
  title?: string;
  createdAt: number;
  expiresAt: number;
}

export interface InitArgs {
  boardId: string;
  title: string;
  createdAt: number;
  expiresAt: number;
  objects: BoardObject[];
}

export class BoardDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private meta: Meta | null | undefined; // undefined = not loaded yet
  private objects: Map<string, BoardObject> | null = null;
  private objBytes = new Map<string, number>();
  private totalBytes = 0;
  private seq = 0;
  private logBytes = 0;
  private minLogSeq = 1;
  private level: Level = 0;
  private freezeAt = 0;
  private alarmKnown = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Tables are created in init(), so an object whose board expired (deleteAll)
    // stays empty even if something wakes it again.
    // Answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---------- storage helpers ----------

  private getMeta<T>(k: string): T | undefined {
    const row = this.sql.exec<{ v: string }>(`SELECT v FROM meta WHERE k = ?`, k).toArray()[0];
    return row ? (JSON.parse(row.v) as T) : undefined;
  }
  private putMeta(k: string, v: unknown) {
    this.sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k, JSON.stringify(v));
  }

  private hasSchema(): boolean {
    return this.sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'`).toArray().length > 0;
  }

  private createSchema() {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS objects (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS ops (seq INTEGER PRIMARY KEY, op_id TEXT NOT NULL UNIQUE, by TEXT NOT NULL, data TEXT NOT NULL)`,
    );
  }

  private loadMeta(): Meta | null {
    if (this.meta === undefined) {
      this.meta = this.hasSchema() ? (this.getMeta<Meta>("board") ?? null) : null;
      if (this.meta) {
        this.level = (this.getMeta<Level>("level") ?? 0) as Level;
      }
    }
    return this.meta;
  }

  private loadState() {
    if (this.objects) return;
    const map = new Map<string, BoardObject>();
    this.objBytes.clear();
    this.totalBytes = 0;
    for (const row of this.sql.exec<{ id: string; data: string }>(`SELECT id, data FROM objects`)) {
      map.set(row.id, JSON.parse(row.data) as BoardObject);
      this.objBytes.set(row.id, row.data.length);
      this.totalBytes += row.data.length;
    }
    this.objects = map;
    const s = this.sql
      .exec<{ mx: number | null; mn: number | null; sz: number | null }>(
        `SELECT MAX(seq) AS mx, MIN(seq) AS mn, SUM(length(data)) AS sz FROM ops`,
      )
      .toArray()[0];
    const metaSeq = this.getMeta<number>("seq") ?? 0;
    this.seq = Math.max(s?.mx ?? 0, metaSeq);
    this.minLogSeq = s?.mn ?? this.seq + 1;
    this.logBytes = s?.sz ?? 0;
  }

  private expired(now = Date.now()): boolean {
    const m = this.loadMeta();
    return !m || now >= m.expiresAt;
  }

  // ---------- RPC: create & read ----------

  async init(args: InitArgs): Promise<{ ok: boolean; error?: string }> {
    if (this.loadMeta()) return { ok: false, error: "exists" };
    const meta: Meta = { boardId: args.boardId, title: args.title, createdAt: args.createdAt, expiresAt: args.expiresAt };
    this.ctx.storage.transactionSync(() => {
      this.createSchema();
      this.putMeta("board", meta);
      this.putMeta("seq", 0);
      for (const o of args.objects) {
        this.sql.exec(`INSERT INTO objects (id, data) VALUES (?, ?)`, o.id, JSON.stringify(o));
      }
      this.putMeta("reportedBytes", args.objects.reduce((n, o) => n + JSON.stringify(o).length, 0));
    });
    this.meta = meta;
    this.objects = null;
    await this.ctx.storage.setAlarm(args.expiresAt);
    this.alarmKnown = true;
    return { ok: true };
  }

  async snapshot(): Promise<
    | { ok: true; title: string; objects: BoardObject[]; seq: number; createdAt: number; expiresAt: number }
    | { ok: false; error: "expired" | "not_found" }
  > {
    const m = this.loadMeta();
    if (!m) return { ok: false, error: "not_found" };
    if (this.expired()) {
      await this.ensureAlarm(Date.now());
      return { ok: false, error: "expired" };
    }
    this.loadState();
    return { ok: true, title: m.title ?? "", objects: [...this.objects!.values()], seq: this.seq, createdAt: m.createdAt, expiresAt: m.expiresAt };
  }

  /** Title and head count for the nickname screen. Reads no board content. */
  async info(): Promise<
    { ok: true; title: string; createdAt: number; expiresAt: number; online: number } | { ok: false; error: "expired" | "not_found" }
  > {
    const m = this.loadMeta();
    if (!m) return { ok: false, error: "not_found" };
    if (this.expired()) {
      await this.ensureAlarm(Date.now());
      return { ok: false, error: "expired" };
    }
    return { ok: true, title: m.title ?? "", createdAt: m.createdAt, expiresAt: m.expiresAt, online: this.peers().length };
  }

  /** Operator/test view: counts only, never content. */
  async inspect() {
    const m = this.loadMeta();
    const count = (t: string) => (m ? (this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`).toArray()[0]?.n ?? 0) : 0);
    return {
      exists: !!m,
      createdAt: m?.createdAt ?? null,
      expiresAt: m?.expiresAt ?? null,
      objects: count("objects"),
      ops: count("ops"),
      connections: this.ctx.getWebSockets().length,
      level: this.level,
      alarm: await this.ctx.storage.getAlarm(),
      sqlBytes: this.ctx.storage.sql.databaseSize,
    };
  }

  // ---------- WebSocket upgrade ----------

  override async fetch(request: Request): Promise<Response> {
    const role = request.headers.get("X-WB-Role") as Role | null;
    const level = Number(request.headers.get("X-WB-Level") ?? "0") as Level;
    if (request.headers.get("Upgrade") !== "websocket" || (role !== "edit" && role !== "view")) {
      return new Response("bad request", { status: 400 });
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const headers = { "Sec-WebSocket-Protocol": PROTOCOL };

    const meta = this.loadMeta();
    const reject = (code: number, reason: string) => {
      server.accept();
      server.close(code, reason);
      return new Response(null, { status: 101, webSocket: client, headers });
    };
    // The Worker checked the link key, so this board was created: no data means it expired and was wiped.
    if (!meta) return reject(CLOSE.expired, "expired");
    if (this.expired()) {
      await this.ensureAlarm(Date.now());
      return reject(CLOSE.expired, "expired");
    }
    const max = settings(this.env).maxConnections;
    if (this.ctx.getWebSockets().length >= max) return reject(CLOSE.busy, "board_full");

    this.setLevel(level);
    const s = settings(this.env);
    const att: Attachment = {
      role,
      cid: null,
      name: "",
      color: "",
      joinedAt: Date.now(),
      expiresAt: meta.expiresAt,
      tk: s.msgBurst,
      tt: Date.now(),
      msgs: 0,
      bytes: 0,
      drops: 0,
      viewKey: request.headers.get("X-WB-ViewKey") ?? undefined,
      ticket: request.headers.get("X-WB-Ticket") ?? undefined,
    };
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment(att);
    return new Response(null, { status: 101, webSocket: client, headers });
  }

  // ---------- WebSocket events ----------

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const att = ws.deserializeAttachment() as Attachment;
    const now = Date.now();
    const size = typeof data === "string" ? data.length : data.byteLength;
    att.msgs++;
    att.bytes += size;

    if (now >= att.expiresAt) {
      ws.serializeAttachment(att);
      await this.expireNow();
      return;
    }
    // After hibernation the instance is new: reload board meta and the stored level.
    if (!this.loadMeta()) {
      ws.close(CLOSE.notFound, "not_found");
      return;
    }

    // token bucket per connection
    const s = settings(this.env);
    att.tk = Math.min(s.msgBurst, att.tk + ((now - att.tt) / 1000) * s.msgRate);
    att.tt = now;
    let msg: ClientMsg | null = null;
    if (typeof data === "string" && size <= MSG_LIMITS.maxMessageBytes) {
      try {
        msg = JSON.parse(data) as ClientMsg;
      } catch {
        msg = null;
      }
    }
    if (att.tk < 1) {
      att.drops++;
      ws.serializeAttachment(att);
      if (msg?.t === "op" && isId(msg.op?.opId)) this.send(ws, { t: "nack", opId: msg.op.opId, code: "rate" });
      if (att.drops > 300) ws.close(CLOSE.rate, "rate_limited");
      await this.scheduleFlush(now);
      return;
    }
    att.tk -= 1;

    if (!msg || typeof msg !== "object") {
      ws.serializeAttachment(att);
      if (size > MSG_LIMITS.maxMessageBytes) this.send(ws, { t: "err", code: "too_large" });
      else ws.close(CLOSE.protocol, "bad_message");
      return;
    }

    if (msg.t === "hello") {
      this.onHello(ws, att, msg);
    } else if (!att.cid) {
      ws.serializeAttachment(att);
      ws.close(CLOSE.protocol, "hello_required");
      return;
    } else if (msg.t === "op") {
      ws.serializeAttachment(att);
      this.onOp(ws, att, msg.op);
    } else if (msg.t === "cur") {
      if (this.level < 3 && isFiniteNum(msg.x) && isFiniteNum(msg.y)) {
        this.broadcast({ t: "cur", cid: att.cid, x: round1(msg.x), y: round1(msg.y) }, ws);
      }
    } else if (msg.t === "draft") {
      if (this.editable(att.role, now) && isId(msg.id) && validDraft(msg)) {
        this.broadcast(
          { t: "draft", cid: att.cid, id: msg.id, color: msg.color, width: msg.width, pts: msg.pts, reset: msg.reset === true || undefined },
          ws,
        );
      }
    } else if (msg.t === "name") {
      att.name = sanitizeName(msg.name);
      ws.serializeAttachment(att);
      this.broadcast({ t: "peers", peers: this.peers() });
    } else if (msg.t === "extend") {
      this.onExtend(ws, att, now);
    } else if (msg.t === "draftEnd") {
      if (isId(msg.id)) this.broadcast({ t: "draftEnd", cid: att.cid, id: msg.id }, ws);
    }
    ws.serializeAttachment(att);
    await this.scheduleFlush(now);
  }

  override async webSocketClose(ws: WebSocket, code: number, _reason: string, _wasClean: boolean) {
    this.onSocketGone(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
    } catch {
      /* already closed */
    }
  }

  override async webSocketError(ws: WebSocket) {
    this.onSocketGone(ws);
  }

  private onSocketGone(ws: WebSocket) {
    const att = ws.deserializeAttachment() as Attachment | null;
    if (!att) return;
    if (!this.loadMeta()) return;
    // Pings are answered by the runtime's auto-response, so estimate them here.
    const pings = Math.floor((Date.now() - att.joinedAt) / 1000 / PING_INTERVAL_S);
    const pend = this.getMeta<{ msgs: number; bytes: number }>("pendingUsage") ?? { msgs: 0, bytes: 0 };
    pend.msgs += att.msgs + pings;
    pend.bytes += att.bytes;
    this.putMeta("pendingUsage", pend);
    ws.serializeAttachment({ ...att, msgs: 0, bytes: 0, joinedAt: Date.now() });
    if (att.cid) this.broadcastPeers(ws);
    void this.scheduleFlush(Date.now()).catch(() => {});
  }

  // ---------- message handlers ----------

  private onHello(ws: WebSocket, att: Attachment, msg: Extract<ClientMsg, { t: "hello" }>) {
    const meta = this.loadMeta()!;
    this.loadState();
    if (typeof msg.cid !== "string" || !isId(msg.cid)) {
      ws.close(CLOSE.protocol, "bad_hello");
      return;
    }
    const firstHello = !att.cid;
    att.cid = msg.cid;
    att.name = sanitizeName(msg.name);
    if (!att.color) att.color = this.pickColor(ws);
    const viewKey = att.viewKey;
    const ticket = att.ticket;
    delete att.viewKey;
    delete att.ticket;
    ws.serializeAttachment(att);

    const lastSeq = Number.isInteger(msg.lastSeq) && msg.lastSeq >= 0 ? msg.lastSeq : -1;
    let objects: BoardObject[] | undefined;
    let ops: SeqOp[] | undefined;
    if (lastSeq >= 0 && lastSeq <= this.seq && lastSeq >= this.minLogSeq - 1) {
      ops = this.sql
        .exec<{ seq: number; by: string; data: string }>(`SELECT seq, by, data FROM ops WHERE seq > ? ORDER BY seq`, lastSeq)
        .toArray()
        .map((r) => ({ seq: r.seq, by: r.by, op: JSON.parse(r.data) as Op }));
    } else {
      objects = [...this.objects!.values()];
    }
    this.send(ws, {
      t: "welcome",
      role: att.role,
      boardId: meta.boardId,
      title: meta.title ?? "",
      createdAt: meta.createdAt,
      expiresAt: meta.expiresAt,
      level: this.level,
      editable: this.editable(att.role, Date.now()),
      you: { cid: att.cid, name: att.name, color: att.color, role: att.role },
      peers: this.peers(),
      viewKey,
      seq: this.seq,
      objects,
      ops,
      ticket,
    } as ServerMsg);
    if (firstHello) this.broadcast({ t: "peers", peers: this.peers() }, ws);
  }

  private onOp(ws: WebSocket, att: Attachment, op: Op) {
    const nack = (code: NackCode, msg?: string) => {
      if (op && isId(op.opId)) this.send(ws, { t: "nack", opId: op.opId, code, msg });
    };
    if (!validateOp(op)) return nack("invalid");
    if (att.role !== "edit") return nack("forbidden");
    this.loadState();

    // Retransmit of an op we already stored: ack with the original sequence.
    const dup = this.sql.exec<{ seq: number }>(`SELECT seq FROM ops WHERE op_id = ?`, op.opId).toArray()[0];
    if (dup) {
      this.send(ws, { t: "ack", opId: op.opId, seq: dup.seq });
      return;
    }
    if (!this.editable("edit", Date.now(), true)) return nack("limit", this.level >= 3 ? "collab_budget" : "board_cap");

    const s = settings(this.env);
    const map = this.objects!;
    const touched = new Map<string, BoardObject | undefined>();
    for (const c of op.changes) {
      const id = c.k === "add" ? c.obj.id : c.id;
      if (!touched.has(id)) touched.set(id, map.get(id));
      applyChange(map, c);
    }
    let delta = 0;
    const writes: { id: string; data: string | null }[] = [];
    for (const [id, before] of touched) {
      const after = map.get(id);
      if (after === before) continue;
      const data = after ? JSON.stringify(after) : null;
      delta += (data?.length ?? 0) - (this.objBytes.get(id) ?? 0);
      writes.push({ id, data });
    }
    if (delta > 0 && this.totalBytes + delta > s.boardMaxBytes) {
      for (const [id, before] of touched) {
        if (before) map.set(id, before);
        else map.delete(id);
      }
      return nack("too_large", "board_size");
    }

    const seq = this.seq + 1;
    const opJson = JSON.stringify(op);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`INSERT INTO ops (seq, op_id, by, data) VALUES (?, ?, ?, ?)`, seq, op.opId, att.cid!, opJson);
      for (const w of writes) {
        if (w.data === null) this.sql.exec(`DELETE FROM objects WHERE id = ?`, w.id);
        else this.sql.exec(`INSERT INTO objects (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, w.id, w.data);
      }
      this.logBytes += opJson.length;
      // Bound the op log (count and bytes). The objects table is the snapshot.
      if (seq - this.minLogSeq + 1 > OPS_KEEP + 200 || this.logBytes > OPS_LOG_MAX_BYTES) {
        let cut = Math.max(this.minLogSeq, seq - OPS_KEEP);
        if (this.logBytes > OPS_LOG_MAX_BYTES) cut = Math.max(cut, seq - 100);
        this.sql.exec(`DELETE FROM ops WHERE seq < ?`, cut);
        this.putMeta("seq", seq);
        const r = this.sql.exec<{ mn: number | null; sz: number | null }>(`SELECT MIN(seq) AS mn, SUM(length(data)) AS sz FROM ops`).toArray()[0];
        this.minLogSeq = r?.mn ?? seq;
        this.logBytes = r?.sz ?? 0;
      }
    });
    this.seq = seq;
    for (const w of writes) {
      if (w.data === null) this.objBytes.delete(w.id);
      else this.objBytes.set(w.id, w.data.length);
    }
    this.totalBytes += delta;

    this.send(ws, { t: "ack", opId: op.opId, seq });
    this.broadcast({ t: "op", seq, by: att.cid!, op }, ws);
  }

  /** Move the expiry to now + TTL and tell everyone. The alarm re-arms itself for the new time when it fires. */
  private onExtend(ws: WebSocket, att: Attachment, now: number) {
    if (att.role !== "edit") {
      this.send(ws, { t: "err", code: "forbidden" });
      return;
    }
    const meta = this.loadMeta()!;
    const next = now + settings(this.env).ttlMs;
    if (next - meta.expiresAt >= EXTEND_MIN_STEP_MS) {
      meta.expiresAt = next;
      this.putMeta("board", meta);
      this.meta = meta;
      att.expiresAt = next; // the caller serializes this socket's attachment after us
      for (const s of this.ctx.getWebSockets()) {
        if (s === ws) continue;
        const a = s.deserializeAttachment() as Attachment | null;
        if (a) s.serializeAttachment({ ...a, expiresAt: next });
      }
    }
    this.broadcast({ t: "expiry", expiresAt: meta.expiresAt, by: att.cid! });
  }

  // ---------- limits & level ----------

  /**
   * Can this role make new edits? When edits are paused, ops that were already
   * in flight are still accepted for a short grace period (`acceptInFlight`),
   * but clients are told to stop immediately.
   */
  private editable(role: Role, now: number, acceptInFlight = false): boolean {
    if (role !== "edit") return false;
    if (this.level >= 3 && !(acceptInFlight && this.freezeAt && now - this.freezeAt < EDIT_GRACE_MS)) return false;
    const cap = this.getBoardPeriodMsgs();
    return cap.msgs < settings(this.env).boardPeriodMsgCap;
  }

  private boardPeriod: { key: string; msgs: number } | null = null;
  private getBoardPeriodMsgs() {
    if (!this.boardPeriod) this.boardPeriod = this.getMeta<{ key: string; msgs: number }>("period") ?? { key: "", msgs: 0 };
    const key = periodKey(Date.now(), settings(this.env).billingDay);
    if (this.boardPeriod.key !== key) this.boardPeriod = { key, msgs: 0 };
    return this.boardPeriod;
  }

  private setLevel(level: Level) {
    if (!Number.isInteger(level) || level < 0 || level > 4 || level === this.level) return;
    const prev = this.level;
    this.level = level;
    if (this.loadMeta()) this.putMeta("level", level);
    if (level >= 3 && prev < 3) this.freezeAt = Date.now();
    if (level >= 4) {
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(CLOSE.limit, "collab_off");
        } catch {
          /* ignore */
        }
      }
      return;
    }
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      this.send(ws, {
        t: "mode",
        level,
        editable: this.editable(att.role, Date.now()),
        reason: level >= 3 ? "collab_budget" : undefined,
      });
    }
  }

  // ---------- alarm: usage flush + expiry ----------

  private async ensureAlarm(at: number) {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > at) await this.ctx.storage.setAlarm(at);
    this.alarmKnown = true;
  }

  private async scheduleFlush(now: number) {
    if (this.alarmKnown && this.flushAt && this.flushAt > now) return;
    const meta = this.loadMeta();
    if (!meta) return;
    const at = Math.min(meta.expiresAt, now + FLUSH_INTERVAL_MS);
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > at) await this.ctx.storage.setAlarm(at);
    this.flushAt = Math.min(cur ?? Infinity, at);
    this.alarmKnown = true;
  }
  private flushAt = 0;

  override async alarm() {
    this.alarmKnown = false;
    this.flushAt = 0;
    const meta = this.loadMeta();
    if (!meta) {
      // Nothing stored (already cleaned up). deleteAll is idempotent.
      await this.ctx.storage.deleteAll();
      return;
    }
    const now = Date.now();
    if (now >= meta.expiresAt) {
      await this.expireNow();
      return;
    }
    await this.flushUsage(false);
    // Next wake-up: the expiry, unless activity during the flush already armed an earlier one.
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > meta.expiresAt) await this.ctx.storage.setAlarm(meta.expiresAt);
    this.alarmKnown = true;
  }

  private async flushUsage(expired: boolean) {
    let msgs = 0, bytes = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (!att) continue;
      msgs += att.msgs;
      bytes += att.bytes;
      if (att.msgs || att.bytes) ws.serializeAttachment({ ...att, msgs: 0, bytes: 0 });
    }
    const pend = this.getMeta<{ msgs: number; bytes: number }>("pendingUsage");
    if (pend) {
      msgs += pend.msgs;
      bytes += pend.bytes;
    }
    this.loadState();
    const reported = this.getMeta<number>("reportedBytes") ?? 0;
    const current = expired ? 0 : this.totalBytes + this.logBytes;
    const storageDelta = current - reported;
    if (msgs === 0 && storageDelta === 0 && !expired) return;

    const bp = this.getBoardPeriodMsgs();
    try {
      const budget = this.env.BUDGET.get(this.env.BUDGET.idFromName("global"));
      const r = await budget.report({ msgs, bytes, storageDelta, expired });
      if (!expired) {
        bp.msgs += msgs;
        this.ctx.storage.transactionSync(() => {
          this.sql.exec(`DELETE FROM meta WHERE k = 'pendingUsage'`);
          this.putMeta("reportedBytes", current);
          this.putMeta("period", bp);
        });
        this.setLevel(r.level);
        // board message cap may have just been crossed
        if (bp.msgs >= settings(this.env).boardPeriodMsgCap) {
          for (const ws of this.ctx.getWebSockets()) this.send(ws, { t: "mode", level: this.level, editable: false, reason: "board_cap" });
        }
      }
    } catch (e) {
      // Keep counts for the next flush; never log board content or keys.
      console.warn("budget report failed", String(e).slice(0, 200));
      // counts were moved out of the attachments; keep them for the next flush
      if (!expired) this.putMeta("pendingUsage", { msgs, bytes });
    }
  }

  private async expireNow() {
    // Close connections first; access is refused by expiry checks regardless of this alarm.
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(CLOSE.expired, "expired");
      } catch {
        /* ignore */
      }
    }
    if (this.loadMeta()) await this.flushUsage(true);
    await this.ctx.storage.deleteAll();
    this.meta = null;
    this.objects = null;
    this.objBytes.clear();
    this.totalBytes = 0;
    this.seq = 0;
    this.logBytes = 0;
    this.alarmKnown = false;
    this.flushAt = 0;
  }

  // ---------- presence ----------

  private peers(exclude?: WebSocket): Peer[] {
    const out: Peer[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      const a = ws.deserializeAttachment() as Attachment | null;
      if (a?.cid && ws.readyState === WebSocket.OPEN) out.push({ cid: a.cid, name: a.name, color: a.color, role: a.role });
    }
    return out;
  }

  private pickColor(self: WebSocket): string {
    const used = new Map<string, number>();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === self) continue;
      const a = ws.deserializeAttachment() as Attachment | null;
      if (a?.color) used.set(a.color, (used.get(a.color) ?? 0) + 1);
    }
    let best = PEER_COLORS[0]!, bestN = Infinity;
    for (const c of PEER_COLORS) {
      const n = used.get(c) ?? 0;
      if (n < bestN) { best = c; bestN = n; }
    }
    return best;
  }

  /** Send the participant list to everyone. `gone` is a socket that is closing. */
  private broadcastPeers(gone?: WebSocket) {
    const msg: ServerMsg = { t: "peers", peers: this.peers(gone) };
    this.broadcast(msg, gone);
  }

  // ---------- send helpers ----------

  private send(ws: WebSocket, msg: ServerMsg) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* socket closing */
    }
  }

  private broadcast(msg: ServerMsg, exclude?: WebSocket) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      const a = ws.deserializeAttachment() as Attachment | null;
      if (!a?.cid) continue; // not ready yet; will get state in its welcome
      try {
        ws.send(data);
      } catch {
        /* ignore */
      }
    }
  }
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e7;
}
function round1(n: number) {
  return Math.round(n * 10) / 10;
}
function validDraft(m: Extract<ClientMsg, { t: "draft" }>): boolean {
  if (typeof m.color !== "string" || !/^#[0-9a-f]{6}$/.test(m.color)) return false;
  if (!isFiniteNum(m.width) || m.width < 0.5 || m.width > 64) return false;
  if (!Array.isArray(m.pts) || m.pts.length % 2 || m.pts.length > MSG_LIMITS.maxDraftPts) return false;
  return m.pts.every(isFiniteNum);
}
function sanitizeName(v: unknown): string {
  // plain text only; the client renders it with textContent
  return cleanText(v, MSG_LIMITS.maxNameLen) || "익명";
}
