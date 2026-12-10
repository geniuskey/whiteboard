import { describe, expect, it } from "vitest";
import { applyOp, randomId, validateOp, type BoardObject, type Change, type Op } from "../src/shared/doc";
import { BoardStore } from "../src/client/store";

/**
 * Simulates the server (sequencing + same apply rules) and N clients with
 * optimistic local application, random network delays, and reconnects that
 * retransmit pending ops. All clients must end with the server's state.
 */

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

type Msg = { t: "op"; seq: number; op: Op } | { t: "ack"; opId: string; seq: number };

class Server {
  state = new Map<string, BoardObject>();
  seq = 0;
  seen = new Map<string, number>();
  log: { seq: number; op: Op; by: number }[] = [];
  receive(from: number, op: Op): { ack: Msg; broadcast?: Msg } {
    if (!validateOp(op)) throw new Error("invalid op");
    const dup = this.seen.get(op.opId);
    if (dup) return { ack: { t: "ack", opId: op.opId, seq: dup } };
    this.seq++;
    applyOp(this.state, op);
    this.seen.set(op.opId, this.seq);
    this.log.push({ seq: this.seq, op, by: from });
    return { ack: { t: "ack", opId: op.opId, seq: this.seq }, broadcast: { t: "op", seq: this.seq, op } };
  }
}

function canonical(m: Map<string, BoardObject>) {
  return JSON.stringify([...m.values()].sort((a, b) => (a.id < b.id ? -1 : 1)));
}

function randomChange(r: () => number, view: Map<string, BoardObject>, known: string[]): Change[] {
  const roll = r();
  const ids = known.length ? known : [];
  if (roll < 0.4 || ids.length === 0) {
    const id = randomId(10);
    known.push(id);
    return [{ k: "add", obj: { id, type: "rect", x: Math.round(r() * 100), y: Math.round(r() * 100), z: Math.floor(r() * 5), color: "#1e1e1e", width: 2, w: 10, h: 10 } }];
  }
  const id = ids[Math.floor(r() * ids.length)]!;
  if (roll < 0.75) return [{ k: "upd", id, set: { x: Math.round(r() * 500), ...(r() < 0.5 ? { color: "#e03131" } : {}) } }];
  if (roll < 0.9) return [{ k: "del", id }];
  // multi-change op touching two objects
  const id2 = ids[Math.floor(r() * ids.length)]!;
  return [
    { k: "upd", id, set: { y: Math.round(r() * 500) } },
    { k: "upd", id: id2, set: { x: Math.round(r() * 500) } },
  ];
}

function simulate(seed: number, clients = 3, steps = 400) {
  const r = rng(seed);
  const server = new Server();
  const stores = Array.from({ length: clients }, () => new BoardStore(false));
  const known: string[] = [];
  // in-flight messages with delivery time; per-connection FIFO is preserved
  let now = 0;
  const toServer: { at: number; from: number; op: Op }[][] = stores.map(() => []);
  const toClient: { at: number; msg: Msg }[][] = stores.map(() => []);
  const connected = stores.map(() => true);
  const lastAt = (q: { at: number }[]) => (q.length ? q[q.length - 1]!.at : now);

  const deliver = () => {
    for (let c = 0; c < clients; c++) {
      const q = toServer[c]!;
      while (q.length && q[0]!.at <= now) {
        const { op, from } = q.shift()!;
        const res = server.receive(from, op);
        const delay = 1 + Math.floor(r() * 5);
        toClient[from]!.push({ at: Math.max(lastAt(toClient[from]!), now + delay), msg: res.ack });
        if (res.broadcast) {
          for (let o = 0; o < clients; o++) if (o !== from && connected[o]) toClient[o]!.push({ at: Math.max(lastAt(toClient[o]!), now + 1 + Math.floor(r() * 5)), msg: res.broadcast });
        }
      }
    }
    for (let c = 0; c < clients; c++) {
      const q = toClient[c]!;
      while (q.length && q[0]!.at <= now) {
        const { msg } = q.shift()!;
        const s = stores[c]!;
        const ok = msg.t === "op" ? s.applyRemote(msg.seq, msg.op) : s.ack(msg.opId, msg.seq);
        if (!ok) reconnect(c);
      }
    }
  };

  const reconnect = (c: number) => {
    // drop everything in flight for this client, then catch up from its seq and retransmit pending
    toClient[c] = [];
    toServer[c] = [];
    const s = stores[c]!;
    for (const e of server.log) if (e.seq > s.seq) s.applyRemote(e.seq, e.op);
    for (const op of s.pending) toServer[c]!.push({ at: now + 1, from: c, op });
    connected[c] = true;
  };

  for (let step = 0; step < steps; step++) {
    now++;
    const c = Math.floor(r() * clients);
    const s = stores[c]!;
    if (r() < 0.05) {
      // connection drop: in-flight messages to this client are lost, and some ops to the server may be lost too
      connected[c] = false;
      toClient[c] = [];
      if (r() < 0.5) toServer[c] = [];
      reconnect(c);
    } else if (r() < 0.7) {
      const op = s.commit(randomChange(r, s.view, known));
      if (op) toServer[c]!.push({ at: Math.max(lastAt(toServer[c]!), now + 1 + Math.floor(r() * 6)), from: c, op });
    } else if (r() < 0.2 && s.canUndo()) {
      const op = s.undo();
      if (op) toServer[c]!.push({ at: Math.max(lastAt(toServer[c]!), now + 1 + Math.floor(r() * 6)), from: c, op });
    }
    deliver();
  }
  // drain
  for (let i = 0; i < 200; i++) {
    now++;
    deliver();
  }
  return { server, stores };
}

describe("convergence", () => {
  for (const seed of [1, 2, 3, 42, 1234, 99999]) {
    it(`all clients converge to the server state (seed ${seed})`, () => {
      const { server, stores } = simulate(seed);
      const expected = canonical(server.state);
      for (const s of stores) {
        expect(s.pending.length).toBe(0);
        expect(s.seq).toBe(server.seq);
        expect(canonical(s.view)).toBe(expected);
      }
      expect(server.state.size).toBeGreaterThan(0);
    });
  }

  it("retransmitted ops are not applied twice", () => {
    const server = new Server();
    const s = new BoardStore(false);
    const op = s.commit([{ k: "add", obj: { id: "obj00001", type: "rect", x: 0, y: 0, z: 1, color: "#1e1e1e", width: 2, w: 5, h: 5 } }])!;
    const a1 = server.receive(0, op).ack;
    const a2 = server.receive(0, op).ack; // retransmit after a lost ack
    expect(server.seq).toBe(1);
    expect(a1).toEqual(a2);
    expect(s.ack(op.opId, 1)).toBe(true);
    expect(s.ack(op.opId, 1)).toBe(true);
    expect(s.view.size).toBe(1);
  });

  it("undo only reverts the user's own change", () => {
    const a = new BoardStore(false);
    const opA = a.commit([{ k: "add", obj: { id: "objA0001", type: "rect", x: 0, y: 0, z: 1, color: "#1e1e1e", width: 2, w: 5, h: 5 } }])!;
    a.ack(opA.opId, 1);
    // someone else adds an object
    a.applyRemote(2, { opId: "remote01", changes: [{ k: "add", obj: { id: "objB0001", type: "rect", x: 9, y: 9, z: 2, color: "#1e1e1e", width: 2, w: 5, h: 5 } }] });
    const undo = a.undo()!;
    expect(undo.changes).toEqual([{ k: "del", id: "objA0001" }]);
    expect(a.view.has("objB0001")).toBe(true);
    expect(a.view.has("objA0001")).toBe(false);
  });

  it("undo of a move restores only the moved property", () => {
    const a = new BoardStore(true);
    a.commit([{ k: "add", obj: { id: "objA0001", type: "rect", x: 0, y: 0, z: 1, color: "#1e1e1e", width: 2, w: 5, h: 5 } }]);
    a.commit([{ k: "upd", id: "objA0001", set: { x: 50 } }]);
    a.undo();
    expect(a.view.get("objA0001")).toMatchObject({ x: 0, y: 0 });
    a.redo();
    expect(a.view.get("objA0001")).toMatchObject({ x: 50 });
  });
});
