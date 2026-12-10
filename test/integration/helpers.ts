import { randomId, type BoardObject, type Change, type Op } from "../../src/shared/doc";
import { KEY_PROTOCOL_PREFIX, PROTOCOL, type CreateBoardResponse, type ServerMsg, type WelcomeMsg } from "../../src/shared/protocol";
import { BoardStore } from "../../src/client/store";

export const BASE = process.env.WB_BASE_URL ?? "http://127.0.0.1:8791";
export const ADMIN = process.env.ADMIN_TOKEN ?? "dev-admin-token-0123456789";
export const TURNSTILE_TOKEN = process.env.TURNSTILE_TOKEN ?? "XXXX.DUMMY.TOKEN.XXXX";

export function origin(base = BASE) {
  return new URL(base).origin;
}

export async function createBoard(objects: BoardObject[] | null = [], base = BASE, token = TURNSTILE_TOKEN, title?: string) {
  const res = await fetch(`${base}/api/boards`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin(base) },
    body: JSON.stringify({ title, doc: objects ? { format: "whiteboard", version: 1, objects } : undefined, turnstileToken: token }),
  });
  return { status: res.status, body: (await res.json()) as CreateBoardResponse & { error?: string } };
}

export async function admin(path: string, body?: unknown, base = BASE) {
  const res = await fetch(`${base}/api/admin/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await res.json()) as any;
}

export function rect(id = randomId(12), x = 0): BoardObject {
  return { id, type: "rect", x, y: 0, z: 1, color: "#1e1e1e", width: 2, w: 40, h: 30 };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Minimal headless client that uses the real BoardStore (same code as the browser). */
export class TestClient {
  ws!: WebSocket;
  store = new BoardStore(false);
  inbox: ServerMsg[] = [];
  closeInfo: { code: number; reason: string } | null = null;
  welcome: WelcomeMsg | null = null;
  ticket: string | undefined;
  private waiters: (() => void)[] = [];
  sent = 0;

  constructor(
    public boardId: string,
    public key: string,
    public cid = "c" + randomId(10).replace(/[^A-Za-z0-9]/g, "x"),
    public base = BASE,
  ) {}

  open(opts: { lastSeq?: number; ticket?: string; hello?: boolean; originOverride?: string } = {}): Promise<this> {
    const url = this.base.replace(/^http/, "ws") + `/ws/${this.boardId}`;
    const protocols = [PROTOCOL, KEY_PROTOCOL_PREFIX + this.key];
    if (opts.ticket) protocols.push("t." + opts.ticket);
    this.closeInfo = null;
    this.welcome = null;
    // Node's WebSocket (undici) accepts headers; browsers send Origin automatically.
    this.ws = new WebSocket(url, { protocols, headers: { Origin: opts.originOverride ?? origin(this.base) } } as any);
    this.ws.onmessage = (e) => {
      if (e.data === "pong") return;
      const m = JSON.parse(String(e.data)) as ServerMsg;
      this.inbox.push(m);
      this.handle(m);
      this.notify();
    };
    this.ws.onclose = (e) => {
      this.closeInfo = { code: e.code, reason: e.reason };
      this.notify();
    };
    return new Promise((resolve, reject) => {
      this.ws.onopen = () => {
        if (opts.hello !== false) this.send({ t: "hello", cid: this.cid, name: "테스트", lastSeq: opts.lastSeq ?? -1 });
        resolve(this);
      };
      this.ws.onerror = () => {
        if (this.ws.readyState !== WebSocket.OPEN) setTimeout(() => (this.closeInfo ? resolve(this) : reject(new Error("ws error"))), 200);
      };
    });
  }

  private handle(m: ServerMsg) {
    switch (m.t) {
      case "welcome":
        this.welcome = m;
        this.ticket = m.ticket;
        if (m.objects) this.store.reset(m.objects, m.seq);
        else if (m.ops) for (const o of m.ops) this.store.applyRemote(o.seq, o.op);
        break;
      case "op":
        if (!this.store.applyRemote(m.seq, m.op)) throw new Error(`gap at ${m.seq}, have ${this.store.seq}`);
        break;
      case "ack":
        if (!this.store.ack(m.opId, m.seq)) throw new Error(`ack gap ${m.seq}`);
        break;
      case "nack":
        if (m.code !== "limit" && m.code !== "rate") this.store.reject(m.opId);
        break;
    }
  }

  private notify() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  async waitFor<T>(pred: () => T | undefined | null | false, timeout = 5000, what = "condition"): Promise<T> {
    const deadline = Date.now() + timeout;
    for (;;) {
      const v = pred();
      if (v) return v;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timeout waiting for ${what}`);
      await new Promise<void>((r) => {
        const t = setTimeout(r, Math.min(left, 100));
        this.waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
  }

  async ready() {
    return this.waitFor(() => this.welcome ?? (this.closeInfo ? ({ closed: this.closeInfo } as any) : null), 5000, "welcome");
  }
  async closed(timeout = 5000) {
    return this.waitFor(() => this.closeInfo, timeout, "close");
  }

  send(msg: unknown) {
    this.sent++;
    this.ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
  }

  commit(changes: Change[]): Op {
    const op = this.store.commit(changes)!;
    this.send({ t: "op", op });
    return op;
  }

  nack(opId: string) {
    return this.inbox.find((m) => m.t === "nack" && m.opId === opId) as Extract<ServerMsg, { t: "nack" }> | undefined;
  }

  async settled(timeout = 5000) {
    return this.waitFor(() => this.store.pending.length === 0, timeout, "pending ops acked");
  }

  close() {
    try {
      this.ws.close(1000, "bye");
    } catch {
      /* ignore */
    }
  }
}

export function canonical(m: Map<string, BoardObject>) {
  return JSON.stringify([...m.values()].sort((a, b) => (a.id < b.id ? -1 : 1)));
}
