// Collaboration load measurement.
//
//   WB_BASE_URL=https://whiteboard-preview.geniuskey.workers.dev ADMIN_TOKEN=... \
//   node test/load/load.mjs --clients 28 --seconds 120
//
// Each simulated participant behaves like a person at a whiteboard:
//  - moves the cursor (5 msgs/s while active, 70% of the time),
//  - draws a ~1 s stroke every 4–8 s: drafts every 100 ms, then one op,
//  - sometimes moves an object.
// Measures delivery latency (sender → other clients, same machine clock),
// ack latency (op → "saved"), reconnects, messages, and server-side storage.

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => (a.startsWith("--") ? [...acc, [a.slice(2), arr[i + 1]]] : acc), []),
);
const BASE = process.env.WB_BASE_URL ?? "http://127.0.0.1:8791";
const ADMIN = process.env.ADMIN_TOKEN ?? "dev-admin-token-0123456789";
const N = Number(args.clients ?? 4);
const SECONDS = Number(args.seconds ?? 60);
const VIEWERS = Number(args.viewers ?? 0);
const ORIGIN = new URL(BASE).origin;
const WS = BASE.replace(/^http/, "ws");

const rid = (n = 12) => {
  const a = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < n; i++) s += a[Math.floor(Math.random() * a.length)];
  return s;
};
const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function admin(path) {
  const r = await fetch(`${BASE}/api/admin/${path}`, { headers: { Authorization: `Bearer ${ADMIN}` } });
  return r.json();
}

const sentAt = new Map(); // opId -> ms
const draftSentAt = new Map(); // draft id -> ms (first chunk)
const deliver = []; // op delivery latency to other clients
const draftDeliver = [];
const ackLat = [];
const joinLat = [];
let reconnects = 0;
let unexpectedCloses = 0;
const closeCodes = {};
const nacks = {};
let totalSent = 0;
let totalRecv = 0;

class Client {
  constructor(i, boardId, key) {
    this.i = i;
    this.boardId = boardId;
    this.key = key;
    this.cid = "load" + rid(10);
    this.seq = 0;
    this.sent = 0;
    this.recv = 0;
    this.objects = new Set();
    this.firstDraft = new Set();
    this.stopped = false;
    this.ticket = null;
    this.ready = false;
  }
  connect() {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const protocols = ["wb1", "k." + this.key];
      if (this.ticket) protocols.push("t." + this.ticket);
      const ws = new WebSocket(`${WS}/ws/${this.boardId}`, { protocols, headers: { Origin: ORIGIN } });
      this.ws = ws;
      ws.onopen = () => this.send({ t: "hello", cid: this.cid, name: `참가자${this.i}`, lastSeq: this.ready ? this.seq : -1 });
      ws.onmessage = (e) => {
        if (e.data === "pong") return;
        this.recv++;
        totalRecv++;
        const m = JSON.parse(e.data);
        const now = Date.now();
        if (m.t === "welcome") {
          joinLat.push(now - t0);
          this.ticket = m.ticket;
          if (m.objects) {
            this.objects = new Set(m.objects.map((o) => o.id));
            this.seq = m.seq;
          } else for (const o of m.ops ?? []) this.applyOp(o.seq, o.op);
          this.ready = true;
          resolve();
        } else if (m.t === "op") {
          const s = sentAt.get(m.op.opId);
          if (s) deliver.push(now - s);
          this.applyOp(m.seq, m.op);
        } else if (m.t === "ack") {
          const s = sentAt.get(m.opId);
          if (s && this.mine?.has(m.opId)) ackLat.push(now - s);
          if (m.seq === this.seq + 1) {
            this.seq = m.seq;
            for (const c of this.pendingOps.get(m.opId) ?? []) this.applyChange(c);
          }
          this.pendingOps.delete(m.opId);
        } else if (m.t === "draft") {
          if (!this.firstDraft.has(m.id)) {
            this.firstDraft.add(m.id);
            const s = draftSentAt.get(m.id);
            if (s) draftDeliver.push(now - s);
          }
        } else if (m.t === "nack") {
          nacks[m.code] = (nacks[m.code] ?? 0) + 1;
        }
      };
      ws.onclose = (e) => {
        if (this.stopped) return;
        unexpectedCloses++;
        closeCodes[e.code] = (closeCodes[e.code] ?? 0) + 1;
        if (e.code >= 4400 && e.code !== 4430 && e.code !== 4503) {
          resolve();
          return;
        }
        reconnects++;
        setTimeout(() => this.connect(), 500 + Math.random() * 1500);
      };
    });
  }
  pendingOps = new Map();
  mine = new Set();
  applyChange(c) {
    if (c.k === "add") this.objects.add(c.obj.id);
    else if (c.k === "del") this.objects.delete(c.id);
  }
  applyOp(seq, op) {
    if (seq <= this.seq) return;
    this.seq = seq;
    for (const c of op.changes) this.applyChange(c);
  }
  send(m) {
    if (this.ws?.readyState !== 1) return false;
    this.ws.send(JSON.stringify(m));
    this.sent++;
    totalSent++;
    return true;
  }
  sendOp(changes) {
    const op = { opId: rid(16), changes };
    sentAt.set(op.opId, Date.now());
    this.mine.add(op.opId);
    this.pendingOps.set(op.opId, changes);
    this.send({ t: "op", op });
  }
  async run(until, viewer) {
    let x = 100 + this.i * 40, y = 100 + (this.i % 7) * 60;
    let nextStroke = Date.now() + 2000 + Math.random() * 4000;
    const ping = setInterval(() => this.ws?.readyState === 1 && this.ws.send("ping"), 40_000);
    while (Date.now() < until) {
      const active = Math.random() < 0.7;
      if (!viewer && Date.now() >= nextStroke) {
        // draw a ~1s stroke: 10 drafts × 8 points, then the op
        const id = rid(16);
        const pts = [];
        for (let k = 0; k < 10; k++) {
          const chunk = [];
          for (let j = 0; j < 8; j++) {
            x += Math.random() * 6 - 2;
            y += Math.random() * 6 - 3;
            chunk.push(Math.round(x * 10) / 10, Math.round(y * 10) / 10);
          }
          pts.push(...chunk);
          if (k === 0) draftSentAt.set(id, Date.now());
          this.send({ t: "draft", id, color: "#1e1e1e", width: 4, pts: chunk, reset: k === 0 || undefined });
          await sleep(100);
        }
        const ox = pts[0], oy = pts[1];
        const rel = pts.map((v, j) => Math.round((v - (j % 2 ? oy : ox)) * 10) / 10);
        this.sendOp([{ k: "add", obj: { id, type: "stroke", x: ox, y: oy, z: Date.now() % 100000, color: "#1e1e1e", width: 4, pts: rel } }]);
        nextStroke = Date.now() + 4000 + Math.random() * 4000;
        if (Math.random() < 0.2 && this.objects.size) {
          const any = [...this.objects][Math.floor(Math.random() * this.objects.size)];
          this.sendOp([{ k: "upd", id: any, set: { x: Math.round(Math.random() * 800) } }]);
        }
      } else if (active) {
        x += Math.random() * 10 - 5;
        y += Math.random() * 10 - 5;
        this.send({ t: "cur", x: Math.round(x), y: Math.round(y) });
        await sleep(200);
      } else await sleep(200);
    }
    clearInterval(ping);
  }
}

const colo = await fetch(`${BASE}/api/status`).then((r) => r.headers.get("cf-ray")?.split("-")[1] ?? "local");
const before = await admin("usage");
const create = await fetch(`${BASE}/api/boards`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Origin: ORIGIN },
  body: JSON.stringify({ doc: { format: "whiteboard", version: 1, objects: [] }, turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" }),
});
const board = await create.json();
if (!board.boardId) throw new Error("create failed: " + JSON.stringify(board));
console.log(`board ${board.boardId.slice(0, 10)}… colo=${colo} clients=${N} (+${VIEWERS} viewers) seconds=${SECONDS}`);

const clients = [];
for (let i = 0; i < N + VIEWERS; i++) {
  clients.push(new Client(i, board.boardId, i < N ? board.editKey : board.viewKey));
}
const tJoin = Date.now();
await Promise.all(clients.map((c, i) => sleep(i * 40).then(() => c.connect())));
const joinAll = Date.now() - tJoin;
const t0 = Date.now();
const until = t0 + SECONDS * 1000;
await Promise.all(clients.map((c, i) => c.run(until, i >= N)));
await sleep(3000);
const elapsed = (Date.now() - t0) / 1000;

const seqs = clients.map((c) => c.seq);
const sizes = clients.map((c) => c.objects.size);
const converged = new Set(seqs).size === 1 && new Set(sizes).size === 1;
for (const c of clients) {
  c.stopped = true;
  c.ws.close(1000, "done");
}
const inspect = await admin(`boards/${board.boardId}`);
console.log("waiting 65s for the board's batched usage report…");
await sleep(65_000);
const after = await admin("usage");

const ops = [...sentAt.keys()].length;
const result = {
  date: new Date().toISOString(),
  base: BASE,
  colo,
  participants: N,
  viewers: VIEWERS,
  seconds: Math.round(elapsed),
  joinAllMs: joinAll,
  joinMs: { p50: pct(joinLat, 50), p95: pct(joinLat, 95), max: pct(joinLat, 100) },
  clientMessagesSent: totalSent,
  sentPerClientPerSec: +(totalSent / (N + VIEWERS) / elapsed).toFixed(2),
  messagesReceived: totalRecv,
  ops,
  opDeliveryMs: { n: deliver.length, p50: pct(deliver, 50), p95: pct(deliver, 95), p99: pct(deliver, 99), max: pct(deliver, 100) },
  draftDeliveryMs: { n: draftDeliver.length, p50: pct(draftDeliver, 50), p95: pct(draftDeliver, 95), max: pct(draftDeliver, 100) },
  ackMs: { n: ackLat.length, p50: pct(ackLat, 50), p95: pct(ackLat, 95), max: pct(ackLat, 100) },
  unexpectedCloses,
  reconnects,
  closeCodes,
  nacks,
  converged,
  finalSeq: seqs[0],
  objects: inspect.objects,
  opsLogRows: inspect.ops,
  sqlBytes: inspect.sqlBytes,
  serverUsageDelta: {
    msgs: after.usage.msgs - before.usage.msgs,
    estDoRequests: Math.round(after.usage.estDoRequests - before.usage.estDoRequests),
    joins: after.usage.joins - before.usage.joins + (after.usage.rejoins - before.usage.rejoins),
  },
  estDoRequestsPerParticipantHour: Math.round(((after.usage.estDoRequests - before.usage.estDoRequests) / (N + VIEWERS)) * (3600 / elapsed)),
};
console.log(JSON.stringify(result, null, 2));
process.exit(0);
