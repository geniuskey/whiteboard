import { applyChange, applyOp, randomId, type BoardObject, type Change, type Op } from "../shared/doc";

/**
 * Client-side board state.
 *
 * confirmed = state after every op the server has sequenced (shared boards),
 *             or simply the document (personal boards).
 * pending   = local ops not yet acknowledged, in send order.
 * view      = confirmed + pending replayed, i.e. what the user sees.
 *
 * Remote ops are applied to `confirmed` in server order and `view` is rebuilt
 * by replaying pending ops on top. Because the server applies ops in exactly
 * that order with the same functions, every client converges once acks arrive.
 */
export class BoardStore {
  confirmed = new Map<string, BoardObject>();
  view = new Map<string, BoardObject>();
  pending: Op[] = [];
  seq = 0;
  /** true for personal boards: ops are final immediately. */
  readonly local: boolean;
  private listeners = new Set<(why: "local" | "remote" | "reset") => void>();
  private undoStack: Change[][] = [];
  private redoStack: Change[][] = [];

  constructor(local: boolean) {
    this.local = local;
  }

  on(fn: (why: "local" | "remote" | "reset") => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(why: "local" | "remote" | "reset") {
    for (const fn of this.listeners) fn(why);
  }

  reset(objects: Iterable<BoardObject>, seq = 0) {
    this.confirmed = new Map();
    for (const o of objects) this.confirmed.set(o.id, o);
    this.seq = seq;
    this.rebuildView();
    this.emit("reset");
  }

  /** Clear undo history (e.g. when the board is replaced). */
  clearHistory() {
    this.undoStack = [];
    this.redoStack = [];
  }

  private rebuildView() {
    if (this.local || this.pending.length === 0) {
      this.view = this.local ? this.confirmed : new Map(this.confirmed);
      return;
    }
    const v = new Map(this.confirmed);
    for (const op of this.pending) applyOp(v, op);
    this.view = v;
  }

  /** Apply a user action. Returns the op (to send) or null if nothing changed. */
  commit(changes: Change[], opts: { history?: boolean } = {}): Op | null {
    if (changes.length === 0) return null;
    const inverse = this.inverseOf(changes);
    const op: Op = { opId: randomId(16), changes };
    if (this.local) {
      applyOp(this.confirmed, op);
      this.view = this.confirmed;
    } else {
      this.pending.push(op);
      applyOp(this.view, op);
    }
    if (opts.history !== false && inverse.length) {
      this.undoStack.push(inverse);
      if (this.undoStack.length > 200) this.undoStack.shift();
      this.redoStack = [];
    }
    this.emit("local");
    return op;
  }

  /** Changes that undo `changes` against the current view (own changes only). */
  private inverseOf(changes: Change[]): Change[] {
    const scratch = new Map<string, BoardObject | undefined>();
    const cur = (id: string) => (scratch.has(id) ? scratch.get(id) : this.view.get(id));
    const inv: Change[] = [];
    for (const c of changes) {
      if (c.k === "add") {
        if (!cur(c.obj.id)) inv.unshift({ k: "del", id: c.obj.id });
        scratch.set(c.obj.id, c.obj);
      } else if (c.k === "del") {
        const o = cur(c.id);
        if (o) inv.unshift({ k: "add", obj: o });
        scratch.set(c.id, undefined);
      } else {
        const o = cur(c.id);
        if (!o) continue;
        const prev: Record<string, unknown> = {};
        for (const k of Object.keys(c.set)) prev[k] = (o as unknown as Record<string, unknown>)[k];
        inv.unshift({ k: "upd", id: c.id, set: prev as Change extends { set: infer S } ? S : never });
        scratch.set(c.id, { ...o, ...c.set } as BoardObject);
      }
    }
    return inv;
  }

  canUndo() {
    return this.undoStack.length > 0;
  }
  canRedo() {
    return this.redoStack.length > 0;
  }

  undo(): Op | null {
    return this.step(this.undoStack, this.redoStack);
  }
  redo(): Op | null {
    return this.step(this.redoStack, this.undoStack);
  }
  private step(from: Change[][], to: Change[][]): Op | null {
    while (from.length) {
      const changes = from.pop()!;
      // Skip steps that no longer do anything (e.g. someone else deleted the object).
      const probe = new Map(this.view);
      let effective = false;
      for (const c of changes) if (applyChange(probe, c)) effective = true;
      if (!effective) continue;
      const inverse = this.inverseOf(changes);
      const op = this.commit(changes, { history: false });
      if (inverse.length) to.push(inverse);
      return op;
    }
    return null;
  }

  // ---- shared-board events ----

  /** An op sequenced by the server (from another client, or our own seen during catch-up). */
  applyRemote(seq: number, op: Op): boolean {
    if (seq <= this.seq) return true; // already applied
    if (seq !== this.seq + 1) return false; // gap: caller resyncs
    applyOp(this.confirmed, op);
    this.seq = seq;
    const idx = this.pending.findIndex((p) => p.opId === op.opId);
    if (idx >= 0) this.pending.splice(idx, 1);
    this.rebuildView();
    this.emit("remote");
    return true;
  }

  /** Our op was stored with sequence `seq`. */
  ack(opId: string, seq: number): boolean {
    const idx = this.pending.findIndex((p) => p.opId === opId);
    if (idx < 0) return true;
    if (seq <= this.seq) {
      // Already reflected in confirmed (e.g. via catch-up): just drop it.
      this.pending.splice(idx, 1);
      this.rebuildView();
      this.emit("remote");
      return true;
    }
    if (seq !== this.seq + 1) return false;
    const [op] = this.pending.splice(idx, 1);
    applyOp(this.confirmed, op!);
    this.seq = seq;
    if (idx !== 0) this.rebuildView();
    else if (this.pending.length === 0) this.view = new Map(this.confirmed);
    this.emit("remote");
    return true;
  }

  /** Server refused an op permanently: drop it and show the result. */
  reject(opId: string) {
    const idx = this.pending.findIndex((p) => p.opId === opId);
    if (idx < 0) return;
    this.pending.splice(idx, 1);
    this.rebuildView();
    this.emit("remote");
  }

  setPending(ops: Op[]) {
    this.pending = ops;
    this.rebuildView();
    this.emit("reset");
  }
}
