import type { Op } from "../shared/doc";
import { CLOSE, KEY_PROTOCOL_PREFIX, PROTOCOL, type ClientMsg, type Level, type Peer, type Role, type ServerMsg, type WelcomeMsg } from "../shared/protocol";
import { idb } from "./idb";
import type { BoardStore } from "./store";

export type ConnState =
  | "connecting" // first connection attempt
  | "online" // synced
  | "reconnecting" // lost connection; retrying with backoff
  | "expired" // board expired: no retry
  | "denied" // bad link
  | "notfound"
  | "limited" // collaboration paused by limits: no automatic retry
  | "error";

export interface SyncInfo {
  state: ConnState;
  role: Role | null;
  editable: boolean;
  level: Level;
  pending: number;
  /** All local changes acknowledged by the server. */
  saved: boolean;
  peers: Peer[];
  you: Peer | null;
  expiresAt: number;
  createdAt: number;
  viewKey: string | null;
  retryAt: number;
  reason: string;
  lastSavedAt: number;
}

export interface SyncEvents {
  info(i: SyncInfo): void;
  welcome?(w: WelcomeMsg, first: boolean): void;
  peers?(peers: Peer[], selfCid: string): void;
  cursor?(cid: string, x: number, y: number): void;
  draft?(cid: string, id: string, color: string, width: number, pts: number[], reset?: boolean): void;
  draftEnd?(id: string): void;
  rejected?(code: string): void;
  /** Someone (maybe this tab) extended the board. */
  extended?(expiresAt: number, byCid: string): void;
}

const HEARTBEAT_MS = 40_000;
const PONG_TIMEOUT_MS = 12_000;

export function sessionCid(): string {
  // Per-tab identity for cursors/presence (not an account).
  try {
    let c = sessionStorage.getItem("wb:cid");
    if (!c) {
      c = Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
      sessionStorage.setItem("wb:cid", c);
    }
    return c;
  } catch {
    return Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
  }
}

export class SyncClient {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private retryTimer = 0;
  private heartbeat = 0;
  private pongTimer = 0;
  private synced = false;
  private everSynced = false;
  private stopped = false;
  private ticket: string | null = null;
  private persistTimer = 0;
  info: SyncInfo;

  constructor(
    private boardId: string,
    private key: string,
    private store: BoardStore,
    private cid: string,
    private name: () => string,
    private ev: SyncEvents,
    /** Known expiry, or Infinity until the server says (boards can be extended past the time in their id). */
    expiresAt: number,
  ) {
    this.info = {
      state: "connecting", role: null, editable: false, level: 0, pending: store.pending.length, saved: store.pending.length === 0,
      peers: [], you: null, expiresAt, createdAt: 0, viewKey: null, retryAt: 0, reason: "", lastSavedAt: 0,
    };
    window.addEventListener("online", this.onOnline);
    document.addEventListener("visibilitychange", this.onVisible);
  }

  private emit(patch: Partial<SyncInfo> = {}) {
    Object.assign(this.info, patch, { pending: this.store.pending.length });
    this.info.saved = this.store.pending.length === 0;
    this.ev.info({ ...this.info });
  }

  async start() {
    // Restore unacknowledged ops from a previous visit (same op ids → de-duplicated by the server).
    try {
      const saved = await idb.get<Op[]>(this.pendingKey());
      if (saved?.length) this.store.setPending(saved);
    } catch {
      /* storage unavailable: pending ops only live in memory */
    }
    this.connect();
  }

  private pendingKey() {
    return `pending:${this.boardId}`;
  }

  private persistPending() {
    clearTimeout(this.persistTimer);
    this.persistTimer = window.setTimeout(() => {
      const ops = this.store.pending;
      (ops.length ? idb.set(this.pendingKey(), ops) : idb.del(this.pendingKey())).catch(() => {});
    }, 300);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.heartbeat);
    clearTimeout(this.pongTimer);
    window.removeEventListener("online", this.onOnline);
    document.removeEventListener("visibilitychange", this.onVisible);
    try {
      this.ws?.close(1000, "bye");
    } catch {
      /* ignore */
    }
    this.ws = null;
  }

  /** Try again after a non-retryable stop (e.g. "limited"), on user request. */
  retryNow() {
    if (this.info.state === "expired" || this.info.state === "denied" || this.info.state === "notfound") return;
    this.stopped = false;
    this.attempt = 0;
    clearTimeout(this.retryTimer);
    this.connect();
  }

  private onOnline = () => {
    if (this.info.state === "reconnecting") {
      clearTimeout(this.retryTimer);
      this.connect();
    }
  };
  private onVisible = () => {
    if (document.visibilityState === "visible" && this.info.state === "reconnecting" && this.info.retryAt - Date.now() > 2000) {
      clearTimeout(this.retryTimer);
      this.connect();
    }
  };

  private connect() {
    if (this.stopped) return;
    if (Date.now() >= this.info.expiresAt) {
      this.emit({ state: "expired", editable: false });
      return;
    }
    this.synced = false;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const protocols = [PROTOCOL, KEY_PROTOCOL_PREFIX + this.key];
    if (this.ticket) protocols.push("t." + this.ticket);
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${proto}//${location.host}/ws/${this.boardId}`, protocols);
    } catch {
      this.scheduleRetry("error");
      return;
    }
    this.ws = ws;
    this.emit({ state: this.everSynced ? "reconnecting" : "connecting", retryAt: 0 });
    ws.onopen = () => {
      this.send({ t: "hello", cid: this.cid, name: this.name(), lastSeq: this.everSynced ? this.store.seq : -1 });
      clearInterval(this.heartbeat);
      this.heartbeat = window.setInterval(() => this.ping(), HEARTBEAT_MS);
    };
    ws.onmessage = (e) => {
      if (ws !== this.ws) return;
      if (e.data === "pong") {
        clearTimeout(this.pongTimer);
        return;
      }
      let msg: ServerMsg;
      try {
        msg = JSON.parse(e.data as string) as ServerMsg;
      } catch {
        return;
      }
      this.onMessage(msg);
    };
    ws.onclose = (e) => {
      if (ws !== this.ws) return;
      this.ws = null;
      clearInterval(this.heartbeat);
      clearTimeout(this.pongTimer);
      this.onClose(e.code, e.reason);
    };
    ws.onerror = () => {
      /* close follows */
    };
  }

  private ping() {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send("ping");
    clearTimeout(this.pongTimer);
    this.pongTimer = window.setTimeout(() => {
      // half-open connection: force a reconnect
      try {
        this.ws?.close(4000, "timeout");
      } catch {
        /* ignore */
      }
      const ws = this.ws;
      this.ws = null;
      if (ws) this.onClose(1006, "timeout");
    }, PONG_TIMEOUT_MS);
  }

  private onClose(code: number, reason: string) {
    this.synced = false;
    if (this.stopped) return;
    switch (code) {
      case CLOSE.expired:
        this.emit({ state: "expired", editable: false, reason });
        return;
      case CLOSE.forbidden:
        this.emit({ state: "denied", editable: false, reason });
        return;
      case CLOSE.notFound:
        this.emit({ state: "notfound", editable: false, reason });
        return;
      case CLOSE.limit:
        this.emit({ state: "limited", editable: false, reason });
        return;
      case CLOSE.protocol:
        this.emit({ state: "error", editable: false, reason });
        return;
      case CLOSE.rate:
        this.scheduleRetry(reason, 30_000);
        return;
      case CLOSE.busy:
        this.scheduleRetry(reason, 5_000);
        return;
      default:
        this.scheduleRetry(reason);
    }
  }

  private scheduleRetry(reason: string, min = 0) {
    if (this.stopped) return;
    // exponential backoff with jitter: 1s, 2s, 4s … 30s
    const base = Math.min(30_000, 1000 * 2 ** this.attempt);
    const delay = Math.max(min, base / 2 + Math.random() * (base / 2));
    this.attempt = Math.min(this.attempt + 1, 6);
    clearTimeout(this.retryTimer);
    this.retryTimer = window.setTimeout(() => this.connect(), delay);
    this.emit({ state: "reconnecting", retryAt: Date.now() + delay, reason });
  }

  private send(msg: ClientMsg | string): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
    return true;
  }

  private onMessage(msg: ServerMsg) {
    switch (msg.t) {
      case "welcome": {
        const first = !this.everSynced;
        if (msg.objects) {
          this.store.reset(msg.objects, msg.seq);
        } else if (msg.ops) {
          for (const o of msg.ops) {
            if (!this.store.applyRemote(o.seq, o.op)) {
              this.resync();
              return;
            }
          }
        }
        if (msg.ticket) this.ticket = msg.ticket;
        this.synced = true;
        this.everSynced = true;
        this.attempt = 0;
        this.ev.welcome?.(msg, first);
        this.emit({
          state: "online", role: msg.role, editable: msg.editable, level: msg.level, peers: msg.peers, you: msg.you,
          expiresAt: msg.expiresAt, createdAt: msg.createdAt, viewKey: msg.viewKey ?? this.info.viewKey, reason: "",
        });
        this.ev.peers?.(msg.peers, this.cid);
        this.flush();
        this.persistPending();
        return;
      }
      case "op":
        if (!this.store.applyRemote(msg.seq, msg.op)) return this.resync();
        this.persistPending();
        this.emit();
        return;
      case "ack":
        if (!this.store.ack(msg.opId, msg.seq)) return this.resync();
        this.persistPending();
        this.emit({ lastSavedAt: Date.now() });
        return;
      case "nack":
        if (msg.code === "rate") {
          setTimeout(() => this.flush(), 2000);
          return;
        }
        if (msg.code === "limit" || msg.code === "expired") {
          // keep the op locally; the user can copy the board or export it
          this.emit({ editable: false, reason: msg.msg ?? msg.code });
          this.ev.rejected?.(msg.code);
          return;
        }
        this.store.reject(msg.opId);
        this.persistPending();
        this.emit();
        this.ev.rejected?.(msg.code);
        return;
      case "peers":
        this.emit({ peers: msg.peers });
        this.ev.peers?.(msg.peers, this.cid);
        return;
      case "cur":
        this.ev.cursor?.(msg.cid, msg.x, msg.y);
        return;
      case "draft":
        this.ev.draft?.(msg.cid, msg.id, msg.color, msg.width, msg.pts, msg.reset);
        return;
      case "draftEnd":
        this.ev.draftEnd?.(msg.id);
        return;
      case "mode":
        this.emit({ level: msg.level, editable: msg.editable, reason: msg.reason ?? "" });
        if (msg.editable) this.flush();
        return;
      case "expiry":
        this.emit({ expiresAt: msg.expiresAt });
        this.ev.extended?.(msg.expiresAt, msg.by);
        return;
      case "err":
        this.ev.rejected?.(msg.code);
        return;
    }
  }

  /** Lost an op somewhere: reconnect and catch up from our last sequence. */
  private resync() {
    try {
      this.ws?.close(4001, "resync");
    } catch {
      /* ignore */
    }
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      this.attempt = 0;
      this.scheduleRetry("resync");
    }
  }

  /** Send every unacknowledged op, in order. */
  private flush() {
    if (!this.synced || !this.info.editable) return;
    for (const op of this.store.pending) if (!this.send({ t: "op", op })) break;
  }

  // ---- called by the app ----

  sendOp(op: Op) {
    this.persistPending();
    this.emit();
    if (this.synced && this.info.editable) this.send({ t: "op", op });
  }
  sendDraft(id: string, color: string, width: number, pts: number[], reset: boolean) {
    if (this.synced && this.info.editable) this.send({ t: "draft", id, color, width, pts, reset });
  }
  sendDraftEnd(id: string) {
    if (this.synced && this.info.editable) this.send({ t: "draftEnd", id });
  }
  sendCursor(x: number, y: number) {
    if (!this.synced || this.info.level >= 3 || !Number.isFinite(x)) return;
    this.send({ t: "cur", x, y });
  }
  rename(name: string) {
    if (this.synced) this.send({ t: "name", name });
  }
  /** Ask the server to move the expiry to now + 7 days. False when not connected. */
  extend(): boolean {
    return this.synced && this.send({ t: "extend" });
  }
  /** Ops that can no longer be delivered (shown as "unsaved" when the session ends). */
  get unsaved() {
    return this.store.pending.length;
  }
  clearPersisted() {
    idb.del(this.pendingKey()).catch(() => {});
  }
}
