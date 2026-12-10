import { LIMITS, randomId, type BoardObject, type Change, type Op, type TextObj } from "../shared/doc";
import type { Peer } from "../shared/protocol";
import { bounds, drawObject, font, hitTest, LINE_HEIGHT, measureText, r1, simplify, strokePath, unionBounds } from "./render";
import type { BoardStore } from "./store";

export type Tool = "select" | "hand" | "pen" | "eraser" | "line" | "rect" | "ellipse" | "text";

export const COLORS = ["#1e1e1e", "#e03131", "#f08c00", "#2f9e44", "#1971c2", "#7048e8", "#c2255c", "#868e96"];
export const SIZES = [
  { label: "가늘게", width: 2, font: 18 },
  { label: "보통", width: 4, font: 28 },
  { label: "굵게", width: 9, font: 44 },
];

export interface Camera {
  x: number;
  y: number;
  z: number;
}

export interface DraftChunk {
  id: string;
  color: string;
  width: number;
  pts: number[];
  reset: boolean;
}

export interface EditorHooks {
  commit(op: Op): void;
  draft?(d: DraftChunk): void;
  draftEnd?(id: string): void;
  cursor?(x: number, y: number): void;
  change?(): void; // selection/tool/camera changed (for UI refresh)
  camera?(cam: Camera): void;
}

type Action =
  | { kind: "pan"; sx: number; sy: number; cam: Camera }
  | { kind: "draw"; id: string; pts: number[]; sent: number; timer: number }
  | { kind: "shape"; type: "line" | "rect" | "ellipse"; x0: number; y0: number; x1: number; y1: number; shift: boolean }
  | { kind: "erase"; ids: Set<string> }
  | { kind: "move"; wx: number; wy: number; dx: number; dy: number; moved: boolean }
  | { kind: "marquee"; x0: number; y0: number; x1: number; y1: number; additive: boolean; base: Set<string> };

const DRAFT_INTERVAL_MS = 100;
const CURSOR_INTERVAL_MS = 120;
const MIN_Z = 0.1;
const MAX_Z = 8;

export class Editor {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private host: HTMLElement;
  store: BoardStore;
  hooks: EditorHooks;

  cam: Camera = { x: 0, y: 0, z: 1 };
  tool: Tool = "pen";
  color = COLORS[0]!;
  sizeIdx = 1;
  readOnly = false;
  selection = new Set<string>();

  remoteCursors = new Map<string, { x: number; y: number; at: number }>();
  peers = new Map<string, Peer>();
  remoteDrafts = new Map<string, { cid: string; color: string; width: number; pts: number[]; at: number }>();

  private action: Action | null = null;
  private pointers = new Map<number, { x: number; y: number; type: string }>();
  private pinch: { d: number; mx: number; my: number; cam: Camera } | null = null;
  private spaceDown = false;
  private dirty = true;
  private sorted: BoardObject[] | null = null;
  private hidden = new Set<string>();
  private textEditor: { el: HTMLTextAreaElement; obj: TextObj | null; x: number; y: number; size: number; color: string } | null = null;
  private lastCursorSent = 0;
  private cursorTimer = 0;
  private pendingCursor: { x: number; y: number } | null = null;
  private dpr = 1;
  private w = 0;
  private h = 0;
  private raf = 0;
  private disposers: (() => void)[] = [];

  constructor(host: HTMLElement, store: BoardStore, hooks: EditorHooks) {
    this.host = host;
    this.store = store;
    this.hooks = hooks;
    this.canvas = document.createElement("canvas");
    this.canvas.className = "board-canvas";
    this.canvas.setAttribute("aria-label", "그림판 캔버스");
    this.canvas.tabIndex = 0;
    host.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d")!;
    this.bindStore(store);
    this.resize();
    const ro = new ResizeObserver(() => this.resize());
    ro.observe(host);
    this.disposers.push(() => ro.disconnect());
    this.bindInput();
    const loop = () => {
      this.raf = requestAnimationFrame(loop);
      this.tick();
    };
    this.raf = requestAnimationFrame(loop);
  }

  private unbindStore: (() => void) | null = null;
  bindStore(store: BoardStore) {
    this.unbindStore?.();
    this.store = store;
    this.unbindStore = (() => {
      const off = store.on(() => {
        this.sorted = null;
        // drop selection of objects that no longer exist
        for (const id of this.selection) if (!store.view.has(id)) this.selection.delete(id);
        // a confirmed stroke replaces its remote draft
        for (const id of this.remoteDrafts.keys()) if (store.view.has(id)) this.remoteDrafts.delete(id);
        if (this.textEditor?.obj && !store.view.has(this.textEditor.obj.id)) this.closeTextEditor(false);
        this.invalidate();
        this.hooks.change?.();
      });
      return () => void off();
    })();
    this.sorted = null;
    this.selection.clear();
    this.invalidate();
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.unbindStore?.();
    for (const d of this.disposers) d();
    this.canvas.remove();
  }

  invalidate() {
    this.dirty = true;
  }

  // ---------- coordinates ----------

  toWorld(sx: number, sy: number) {
    return { x: sx / this.cam.z + this.cam.x, y: sy / this.cam.z + this.cam.y };
  }
  toScreen(wx: number, wy: number) {
    return { x: (wx - this.cam.x) * this.cam.z, y: (wy - this.cam.y) * this.cam.z };
  }

  setCamera(cam: Camera) {
    this.cam = { x: cam.x, y: cam.y, z: Math.min(MAX_Z, Math.max(MIN_Z, cam.z)) };
    this.positionTextEditor();
    this.invalidate();
    this.hooks.camera?.(this.cam);
    this.hooks.change?.();
  }

  zoomAt(factor: number, sx = this.w / 2, sy = this.h / 2) {
    const z = Math.min(MAX_Z, Math.max(MIN_Z, this.cam.z * factor));
    const w = this.toWorld(sx, sy);
    this.setCamera({ x: w.x - sx / z, y: w.y - sy / z, z });
  }

  resetZoom() {
    const c = this.toWorld(this.w / 2, this.h / 2);
    this.setCamera({ x: c.x - this.w / 2, y: c.y - this.h / 2, z: 1 });
  }

  fitContent(maxZ = 1) {
    const b = unionBounds(this.store.view.values());
    if (!b) {
      this.setCamera({ x: -this.w / 2 + 200, y: -this.h / 2 + 200, z: 1 });
      return;
    }
    const pad = 60;
    const z = Math.min(maxZ, Math.max(MIN_Z, Math.min((this.w - pad * 2) / Math.max(b.w, 1), (this.h - pad * 2) / Math.max(b.h, 1))));
    this.setCamera({ x: b.x + b.w / 2 - this.w / 2 / z, y: b.y + b.h / 2 - this.h / 2 / z, z });
  }

  private resize() {
    const r = this.host.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 3);
    this.w = r.width;
    this.h = r.height;
    this.canvas.width = Math.max(1, Math.round(r.width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * this.dpr));
    this.canvas.style.width = `${r.width}px`;
    this.canvas.style.height = `${r.height}px`;
    this.invalidate();
  }

  // ---------- tools & style ----------

  setTool(t: Tool) {
    if (this.readOnly && t !== "hand" && t !== "select") t = "hand";
    if (this.textEditor) this.closeTextEditor(true);
    this.cancelAction();
    this.tool = t;
    if (t !== "select") this.selection.clear();
    this.canvas.dataset.tool = t;
    this.invalidate();
    this.hooks.change?.();
  }

  setReadOnly(ro: boolean) {
    this.readOnly = ro;
    if (ro) {
      if (this.textEditor) this.closeTextEditor(false);
      this.cancelAction();
      if (this.tool !== "hand" && this.tool !== "select") this.setTool("hand");
    }
    this.hooks.change?.();
  }

  get strokeWidth() {
    return SIZES[this.sizeIdx]!.width;
  }
  get fontSize() {
    return SIZES[this.sizeIdx]!.font;
  }

  setColor(c: string) {
    this.color = c;
    if (this.selection.size && !this.readOnly) {
      const changes: Change[] = [];
      for (const id of this.selection) {
        const o = this.store.view.get(id);
        if (o && o.color !== c) changes.push({ k: "upd", id, set: { color: c } });
      }
      this.commit(changes);
    }
    if (this.textEditor) {
      this.textEditor.color = c;
      this.textEditor.el.style.color = c;
    }
    this.hooks.change?.();
  }

  setSize(i: number) {
    this.sizeIdx = i;
    const s = SIZES[i]!;
    if (this.selection.size && !this.readOnly) {
      const changes: Change[] = [];
      for (const id of this.selection) {
        const o = this.store.view.get(id);
        if (!o) continue;
        if (o.type === "text") {
          if (o.size !== s.font) changes.push({ k: "upd", id, set: { size: s.font } });
        } else if (o.width !== s.width) changes.push({ k: "upd", id, set: { width: s.width } });
      }
      this.commit(changes);
    }
    if (this.textEditor) {
      this.textEditor.size = s.font;
      this.positionTextEditor();
    }
    this.hooks.change?.();
  }

  // ---------- commands ----------

  private commit(changes: Change[]) {
    if (!changes.length || this.readOnly) return;
    const op = this.store.commit(changes);
    if (op) this.hooks.commit(op);
  }

  deleteSelection() {
    if (this.readOnly || !this.selection.size) return;
    const changes: Change[] = [...this.selection].filter((id) => this.store.view.has(id)).map((id) => ({ k: "del" as const, id }));
    this.selection.clear();
    this.commit(changes);
  }

  selectAll() {
    this.setTool("select");
    for (const id of this.store.view.keys()) this.selection.add(id);
    this.invalidate();
    this.hooks.change?.();
  }

  undo() {
    if (this.readOnly) return;
    if (this.textEditor) this.closeTextEditor(true);
    const op = this.store.undo();
    if (op) this.hooks.commit(op);
  }
  redo() {
    if (this.readOnly) return;
    const op = this.store.redo();
    if (op) this.hooks.commit(op);
  }

  private nextZ(): number {
    let max = 0;
    for (const o of this.store.view.values()) if (o.z > max) max = o.z;
    return Math.floor(max) + 1;
  }

  private sortedObjects(): BoardObject[] {
    if (!this.sorted) {
      this.sorted = [...this.store.view.values()].sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    return this.sorted;
  }

  private topHit(wx: number, wy: number, mode: "area" | "ink"): BoardObject | null {
    const list = this.sortedObjects();
    const tol = 6 / this.cam.z;
    for (let i = list.length - 1; i >= 0; i--) {
      const o = list[i]!;
      if (hitTest(o, wx, wy, tol, mode)) return o;
    }
    return null;
  }

  // ---------- remote presence ----------

  setPeers(peers: Peer[], selfCid?: string) {
    this.peers = new Map(peers.filter((p) => p.cid !== selfCid).map((p) => [p.cid, p]));
    for (const cid of this.remoteCursors.keys()) if (!this.peers.has(cid)) this.remoteCursors.delete(cid);
    for (const [id, d] of this.remoteDrafts) if (!this.peers.has(d.cid)) this.remoteDrafts.delete(id);
    this.invalidate();
  }
  remoteCursor(cid: string, x: number, y: number) {
    this.remoteCursors.set(cid, { x, y, at: performance.now() });
    this.invalidate();
  }
  remoteDraft(cid: string, id: string, color: string, width: number, pts: number[], reset?: boolean) {
    if (this.store.view.has(id)) return;
    let d = this.remoteDrafts.get(id);
    if (!d || reset) {
      d = { cid, color, width, pts: [], at: 0 };
      this.remoteDrafts.set(id, d);
    }
    d.pts.push(...pts);
    d.at = performance.now();
    const last = pts.length >= 2 ? { x: pts[pts.length - 2]!, y: pts[pts.length - 1]! } : null;
    if (last) this.remoteCursors.set(cid, { ...last, at: d.at });
    this.invalidate();
  }
  remoteDraftEnd(id: string) {
    this.remoteDrafts.delete(id);
    this.invalidate();
  }

  // ---------- input ----------

  private bindInput() {
    const c = this.canvas;
    const on = <K extends keyof HTMLElementEventMap>(el: HTMLElement | Window, ev: K, fn: (e: HTMLElementEventMap[K]) => void, opts?: AddEventListenerOptions) => {
      el.addEventListener(ev, fn as EventListener, opts);
      this.disposers.push(() => el.removeEventListener(ev, fn as EventListener, opts));
    };
    on(c, "pointerdown", (e) => this.onDown(e));
    on(c, "pointermove", (e) => this.onMove(e));
    on(c, "pointerup", (e) => this.onUp(e));
    on(c, "pointercancel", (e) => this.onUp(e, true));
    on(c, "lostpointercapture", (e) => {
      if (this.pointers.has(e.pointerId)) this.onUp(e, false);
    });
    on(c, "pointerleave", () => {
      if (!this.action) this.hooks.cursor?.(NaN, NaN);
    });
    on(c, "wheel", (e) => this.onWheel(e), { passive: false });
    on(c, "dblclick", (e) => this.onDblClick(e));
    on(c, "contextmenu", (e) => e.preventDefault());
    on(window, "keydown", (e) => this.onKey(e, true));
    on(window, "keyup", (e) => this.onKey(e, false));
    // Safari pinch gestures on the trackpad
    const prevent = (e: Event) => e.preventDefault();
    c.addEventListener("gesturestart", prevent);
    this.disposers.push(() => c.removeEventListener("gesturestart", prevent));
  }

  private local(e: { clientX: number; clientY: number }) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private onDown(e: PointerEvent) {
    if (this.textEditor) {
      this.closeTextEditor(true);
      if (this.tool === "text") return;
    }
    this.canvas.focus({ preventScroll: true });
    const p = this.local(e);
    this.pointers.set(e.pointerId, { ...p, type: e.pointerType });
    try {
      this.canvas.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }

    const touches = [...this.pointers.values()].filter((q) => q.type === "touch");
    if (e.pointerType === "touch" && touches.length === 2) {
      // Second finger: switch to pinch-zoom/pan, discard the started action.
      this.cancelAction();
      const a = touches[0]!, b = touches[1]!;
      this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, cam: { ...this.cam } };
      return;
    }
    if (this.pinch || this.pointers.size > 1) return;
    if (e.pointerType === "mouse" && e.button !== 0 && e.button !== 1) return;

    const w = this.toWorld(p.x, p.y);
    if (e.button === 1 || this.spaceDown || this.tool === "hand" || (this.readOnly && this.tool !== "select")) {
      this.action = { kind: "pan", sx: p.x, sy: p.y, cam: { ...this.cam } };
      this.canvas.classList.add("panning");
      return;
    }
    if (this.readOnly) {
      this.action = { kind: "pan", sx: p.x, sy: p.y, cam: { ...this.cam } };
      return;
    }

    switch (this.tool) {
      case "pen": {
        const id = randomId(16);
        this.action = { kind: "draw", id, pts: [r1(w.x), r1(w.y)], sent: 0, timer: 0 };
        this.selection.clear();
        this.scheduleDraft();
        break;
      }
      case "eraser": {
        this.action = { kind: "erase", ids: new Set() };
        this.eraseAt(w.x, w.y);
        break;
      }
      case "line":
      case "rect":
      case "ellipse":
        this.action = { kind: "shape", type: this.tool, x0: w.x, y0: w.y, x1: w.x, y1: w.y, shift: e.shiftKey };
        break;
      case "text": {
        const hit = this.topHit(w.x, w.y, "area");
        if (hit?.type === "text") this.openTextEditor(hit);
        else this.openTextEditor(null, w.x, w.y);
        this.pointers.delete(e.pointerId);
        break;
      }
      case "select": {
        const hit = this.topHit(w.x, w.y, "area");
        if (hit) {
          if (e.shiftKey) {
            if (this.selection.has(hit.id)) this.selection.delete(hit.id);
            else this.selection.add(hit.id);
          } else if (!this.selection.has(hit.id)) {
            this.selection = new Set([hit.id]);
          }
          this.action = { kind: "move", wx: w.x, wy: w.y, dx: 0, dy: 0, moved: false };
        } else if (e.pointerType === "touch") {
          if (!e.shiftKey) this.selection.clear();
          this.action = { kind: "pan", sx: p.x, sy: p.y, cam: { ...this.cam } };
        } else {
          const base = e.shiftKey ? new Set(this.selection) : new Set<string>();
          if (!e.shiftKey) this.selection.clear();
          this.action = { kind: "marquee", x0: w.x, y0: w.y, x1: w.x, y1: w.y, additive: e.shiftKey, base };
        }
        this.hooks.change?.();
        break;
      }
    }
    this.invalidate();
  }

  private onMove(e: PointerEvent) {
    const p = this.local(e);
    const prev = this.pointers.get(e.pointerId);
    if (prev) this.pointers.set(e.pointerId, { ...p, type: prev.type });

    if (this.pinch) {
      const touches = [...this.pointers.values()].filter((q) => q.type === "touch");
      if (touches.length >= 2) {
        const a = touches[0]!, b = touches[1]!;
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
        const z0 = this.pinch.cam.z;
        const z = Math.min(MAX_Z, Math.max(MIN_Z, z0 * (d / Math.max(this.pinch.d, 1))));
        // keep the world point under the initial midpoint under the current midpoint
        const wx = this.pinch.mx / z0 + this.pinch.cam.x;
        const wy = this.pinch.my / z0 + this.pinch.cam.y;
        this.setCamera({ x: wx - mx / z, y: wy - my / z, z });
      }
      return;
    }

    const w = this.toWorld(p.x, p.y);
    if (e.pointerType !== "touch" || this.action) this.sendCursor(w.x, w.y);
    const a = this.action;
    if (!a) {
      if (this.tool === "eraser" || this.tool === "select") this.invalidate();
      return;
    }
    switch (a.kind) {
      case "pan":
        this.setCamera({ x: a.cam.x - (p.x - a.sx) / this.cam.z, y: a.cam.y - (p.y - a.sy) / this.cam.z, z: this.cam.z });
        break;
      case "draw": {
        // use coalesced events for smoother high-rate input
        const evs = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [];
        const list = evs.length ? evs : [e];
        for (const ev of list) {
          const q = this.local(ev);
          const ww = this.toWorld(q.x, q.y);
          const lx = a.pts[a.pts.length - 2]!, ly = a.pts[a.pts.length - 1]!;
          if (Math.hypot(ww.x - lx, ww.y - ly) * this.cam.z < 1) continue;
          if (a.pts.length >= LIMITS.maxPoints * 3) break;
          a.pts.push(r1(ww.x), r1(ww.y));
        }
        this.invalidate();
        break;
      }
      case "erase":
        this.eraseAt(w.x, w.y);
        break;
      case "shape":
        a.x1 = w.x;
        a.y1 = w.y;
        a.shift = e.shiftKey;
        this.invalidate();
        break;
      case "move":
        a.dx = w.x - a.wx;
        a.dy = w.y - a.wy;
        if (Math.hypot(a.dx, a.dy) * this.cam.z > 2) a.moved = true;
        this.invalidate();
        break;
      case "marquee": {
        a.x1 = w.x;
        a.y1 = w.y;
        const x = Math.min(a.x0, a.x1), y = Math.min(a.y0, a.y1), x2 = Math.max(a.x0, a.x1), y2 = Math.max(a.y0, a.y1);
        const sel = new Set(a.base);
        for (const o of this.store.view.values()) {
          const b = bounds(o);
          if (b.x >= x && b.y >= y && b.x + b.w <= x2 && b.y + b.h <= y2) sel.add(o.id);
        }
        this.selection = sel;
        this.invalidate();
        this.hooks.change?.();
        break;
      }
    }
  }

  private onUp(e: PointerEvent, cancelled = false) {
    this.pointers.delete(e.pointerId);
    if (this.pinch) {
      if ([...this.pointers.values()].filter((q) => q.type === "touch").length < 2) this.pinch = null;
      return;
    }
    const a = this.action;
    if (!a) return;
    this.action = null;
    this.canvas.classList.remove("panning");
    if (cancelled) {
      this.discardAction(a);
      return;
    }
    switch (a.kind) {
      case "draw":
        this.finishStroke(a);
        break;
      case "erase":
        for (const id of a.ids) this.hidden.delete(id);
        this.commit([...a.ids].filter((id) => this.store.view.has(id)).map((id) => ({ k: "del" as const, id })));
        break;
      case "shape":
        this.finishShape(a);
        break;
      case "move":
        if (a.moved && (a.dx || a.dy)) {
          const changes: Change[] = [];
          for (const id of this.selection) {
            const o = this.store.view.get(id);
            if (o) changes.push({ k: "upd", id, set: { x: r1(o.x + a.dx), y: r1(o.y + a.dy) } });
          }
          this.commit(changes);
        }
        break;
    }
    this.invalidate();
    this.hooks.change?.();
  }

  private cancelAction() {
    const a = this.action;
    this.action = null;
    if (a) this.discardAction(a);
  }

  private discardAction(a: Action) {
    if (a.kind === "draw") {
      clearTimeout(a.timer);
      if (a.sent > 0) this.hooks.draftEnd?.(a.id);
    }
    if (a.kind === "erase") for (const id of a.ids) this.hidden.delete(id);
    this.canvas.classList.remove("panning");
    this.invalidate();
  }

  private onWheel(e: WheelEvent) {
    e.preventDefault();
    const p = this.local(e);
    if (e.ctrlKey || e.metaKey) {
      const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025));
      this.zoomAt(factor, p.x, p.y);
    } else {
      const k = e.deltaMode === 1 ? 20 : 1;
      const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
      const dy = e.shiftKey && !e.deltaX ? 0 : e.deltaY;
      this.setCamera({ x: this.cam.x + (dx * k) / this.cam.z, y: this.cam.y + (dy * k) / this.cam.z, z: this.cam.z });
    }
  }

  private onDblClick(e: MouseEvent) {
    if (this.readOnly) return;
    const p = this.local(e);
    const w = this.toWorld(p.x, p.y);
    const hit = this.topHit(w.x, w.y, "area");
    if (hit?.type === "text") {
      this.openTextEditor(hit);
    } else if (this.tool === "select" && !hit) {
      this.openTextEditor(null, w.x, w.y);
    }
  }

  private onKey(e: KeyboardEvent, down: boolean) {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (document.querySelector("dialog[open]")) return;
    if (e.code === "Space") {
      this.spaceDown = down;
      this.canvas.classList.toggle("space-pan", down);
      if (down) e.preventDefault();
      return;
    }
    if (!down) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (mod && k === "z") {
      e.preventDefault();
      if (e.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (mod && k === "y") {
      e.preventDefault();
      this.redo();
      return;
    }
    if (mod && k === "a") {
      e.preventDefault();
      this.selectAll();
      return;
    }
    if (mod && (k === "=" || k === "+")) {
      e.preventDefault();
      this.zoomAt(1.2);
      return;
    }
    if (mod && k === "-") {
      e.preventDefault();
      this.zoomAt(1 / 1.2);
      return;
    }
    if (mod && k === "0") {
      e.preventDefault();
      this.resetZoom();
      return;
    }
    if (mod || e.altKey) return;
    if (k === "delete" || k === "backspace") {
      if (this.selection.size) {
        e.preventDefault();
        this.deleteSelection();
      }
      return;
    }
    if (k === "escape") {
      this.selection.clear();
      this.cancelAction();
      this.invalidate();
      this.hooks.change?.();
      return;
    }
    const map: Record<string, Tool> = { v: "select", h: "hand", p: "pen", b: "pen", e: "eraser", l: "line", r: "rect", o: "ellipse", t: "text" };
    const tool = map[k];
    if (tool) this.setTool(tool);
  }

  private sendCursor(x: number, y: number) {
    if (!this.hooks.cursor) return;
    this.pendingCursor = { x, y };
    const now = performance.now();
    const wait = CURSOR_INTERVAL_MS - (now - this.lastCursorSent);
    if (wait <= 0) {
      this.flushCursor();
    } else if (!this.cursorTimer) {
      this.cursorTimer = window.setTimeout(() => this.flushCursor(), wait);
    }
  }
  private flushCursor() {
    this.cursorTimer = 0;
    if (!this.pendingCursor) return;
    // While drawing, the draft carries the position: skip separate cursor messages.
    if (this.action?.kind !== "draw") this.hooks.cursor?.(r1(this.pendingCursor.x), r1(this.pendingCursor.y));
    this.lastCursorSent = performance.now();
    this.pendingCursor = null;
  }

  // ---------- drawing ----------

  private scheduleDraft() {
    const a = this.action;
    if (a?.kind !== "draw" || !this.hooks.draft) return;
    a.timer = window.setTimeout(() => {
      this.flushDraft(a);
      if (this.action === a) this.scheduleDraft();
    }, DRAFT_INTERVAL_MS);
  }

  private flushDraft(a: Extract<Action, { kind: "draw" }>) {
    if (!this.hooks.draft || a.sent >= a.pts.length) return;
    // At most 200 points per message; the rest goes in the next tick.
    const chunk = a.pts.slice(a.sent, a.sent + 400);
    this.hooks.draft({ id: a.id, color: this.color, width: this.strokeWidth, pts: chunk, reset: a.sent === 0 });
    a.sent += chunk.length;
  }

  private finishStroke(a: Extract<Action, { kind: "draw" }>) {
    clearTimeout(a.timer);
    let pts = a.pts;
    let tol = 0.35 / this.cam.z;
    pts = simplify(pts, tol);
    while (pts.length > LIMITS.maxPoints) {
      tol *= 2;
      pts = simplify(a.pts, tol);
    }
    const x0 = pts[0]!, y0 = pts[1]!;
    const rel = pts.map((v, i) => r1(v - (i % 2 === 0 ? x0 : y0)));
    const obj: BoardObject = { id: a.id, type: "stroke", x: x0, y: y0, z: this.nextZ(), color: this.color, width: this.strokeWidth, pts: rel };
    this.commit([{ k: "add", obj }]);
  }

  private shapeGeom(a: Extract<Action, { kind: "shape" }>) {
    let x1 = a.x1, y1 = a.y1;
    if (a.shift) {
      const dx = x1 - a.x0, dy = y1 - a.y0;
      if (a.type === "line") {
        const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        const len = Math.hypot(dx, dy);
        x1 = a.x0 + Math.cos(ang) * len;
        y1 = a.y0 + Math.sin(ang) * len;
      } else {
        const s = Math.max(Math.abs(dx), Math.abs(dy));
        x1 = a.x0 + Math.sign(dx || 1) * s;
        y1 = a.y0 + Math.sign(dy || 1) * s;
      }
    }
    return { x0: a.x0, y0: a.y0, x1, y1 };
  }

  private shapeObject(a: Extract<Action, { kind: "shape" }>, id: string, z: number): BoardObject | null {
    const g = this.shapeGeom(a);
    const minSize = 3 / this.cam.z;
    if (Math.hypot(g.x1 - g.x0, g.y1 - g.y0) < minSize) return null;
    const base = { id, z, color: this.color, width: this.strokeWidth };
    if (a.type === "line") {
      return { ...base, type: "line", x: r1(g.x0), y: r1(g.y0), pts: [0, 0, r1(g.x1 - g.x0), r1(g.y1 - g.y0)] };
    }
    const x = r1(Math.min(g.x0, g.x1)), y = r1(Math.min(g.y0, g.y1));
    return { ...base, type: a.type, x, y, w: r1(Math.abs(g.x1 - g.x0)), h: r1(Math.abs(g.y1 - g.y0)) };
  }

  private finishShape(a: Extract<Action, { kind: "shape" }>) {
    const obj = this.shapeObject(a, randomId(16), this.nextZ());
    if (obj) this.commit([{ k: "add", obj }]);
  }

  private eraseAt(wx: number, wy: number) {
    const a = this.action;
    if (a?.kind !== "erase") return;
    const tol = 8 / this.cam.z;
    for (const o of this.sortedObjects()) {
      if (a.ids.has(o.id)) continue;
      if (hitTest(o, wx, wy, tol, "ink")) {
        a.ids.add(o.id);
        this.hidden.add(o.id);
      }
    }
    this.invalidate();
  }

  // ---------- text editing ----------

  private openTextEditor(obj: TextObj | null, x = 0, y = 0) {
    if (this.readOnly) return;
    this.closeTextEditor(true);
    const el = document.createElement("textarea");
    el.className = "text-editor";
    el.spellcheck = false;
    el.setAttribute("aria-label", "텍스트 입력");
    el.maxLength = LIMITS.maxText;
    const size = obj ? obj.size : this.fontSize;
    const color = obj ? obj.color : this.color;
    el.value = obj ? obj.text : "";
    this.textEditor = { el, obj, x: obj ? obj.x : x, y: obj ? obj.y : y - size * 0.6, size, color };
    if (obj) this.hidden.add(obj.id);
    el.addEventListener("input", () => this.positionTextEditor());
    el.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape" || (e.key === "Enter" && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        this.closeTextEditor(true);
      }
    });
    el.addEventListener("blur", () => {
      // commit when focus leaves (but not when we re-render)
      setTimeout(() => {
        if (this.textEditor?.el === el && document.activeElement !== el) this.closeTextEditor(true);
      }, 0);
    });
    this.host.appendChild(el);
    this.positionTextEditor();
    el.focus();
    if (obj) el.select();
    this.invalidate();
  }

  private positionTextEditor() {
    const t = this.textEditor;
    if (!t) return;
    const s = this.toScreen(t.x, t.y);
    const z = this.cam.z;
    const el = t.el;
    el.style.left = `${s.x}px`;
    el.style.top = `${s.y}px`;
    el.style.font = font(t.size * z);
    el.style.lineHeight = String(LINE_HEIGHT);
    el.style.color = t.color;
    el.style.padding = `${t.size * z * 0.1}px 0 0 0`;
    // grow with content
    const lines = el.value.split("\n");
    const m = measureText({ id: "measure0", type: "text", x: 0, y: 0, z: 0, color: "#000000", text: el.value || " ", size: t.size });
    el.style.width = `${Math.max(m.w * z + t.size * z, 40)}px`;
    el.style.height = `${Math.max(lines.length, 1) * t.size * z * LINE_HEIGHT + t.size * z * 0.3}px`;
  }

  private closeTextEditor(commit: boolean) {
    const t = this.textEditor;
    if (!t) return;
    this.textEditor = null;
    const text = t.el.value.replace(/\s+$/, "").slice(0, LIMITS.maxText);
    t.el.remove();
    if (t.obj) this.hidden.delete(t.obj.id);
    if (commit && !this.readOnly) {
      if (t.obj) {
        const cur = this.store.view.get(t.obj.id);
        if (cur?.type === "text") {
          if (!text.trim()) this.commit([{ k: "del", id: cur.id }]);
          else {
            const set: Record<string, unknown> = {};
            if (cur.text !== text) set.text = text;
            if (cur.color !== t.color) set.color = t.color;
            if (cur.size !== t.size) set.size = t.size;
            if (Object.keys(set).length) this.commit([{ k: "upd", id: cur.id, set }]);
          }
        }
      } else if (text.trim()) {
        const obj: BoardObject = { id: randomId(16), type: "text", x: r1(t.x), y: r1(t.y), z: this.nextZ(), color: t.color, text, size: t.size };
        this.commit([{ k: "add", obj }]);
      }
    }
    this.invalidate();
    this.canvas.focus({ preventScroll: true });
  }

  // ---------- rendering ----------

  private tick() {
    const now = performance.now();
    // expire stale remote cursors/drafts
    for (const [cid, c] of this.remoteCursors) if (now - c.at > 10_000) { this.remoteCursors.delete(cid); this.dirty = true; }
    for (const [id, d] of this.remoteDrafts) if (now - d.at > 15_000) { this.remoteDrafts.delete(id); this.dirty = true; }
    if (!this.dirty) return;
    this.dirty = false;
    this.render();
  }

  private render() {
    const { ctx, dpr, cam } = this;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#fbfbfa";
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    this.drawGrid();

    ctx.setTransform(dpr * cam.z, 0, 0, dpr * cam.z, -cam.x * cam.z * dpr, -cam.y * cam.z * dpr);
    const vis = { x: cam.x, y: cam.y, w: this.w / cam.z, h: this.h / cam.z };
    const a = this.action;
    const moving = a?.kind === "move" && a.moved ? a : null;
    for (const o of this.sortedObjects()) {
      if (this.hidden.has(o.id)) continue;
      const b = bounds(o);
      const pad = ("width" in o ? o.width : 0) + (moving ? Math.abs(moving.dx) + Math.abs(moving.dy) : 0);
      if (b.x - pad > vis.x + vis.w || b.y - pad > vis.y + vis.h || b.x + b.w + pad < vis.x || b.y + b.h + pad < vis.y) continue;
      if (moving && this.selection.has(o.id)) {
        ctx.save();
        ctx.translate(moving.dx, moving.dy);
        drawObject(ctx, o);
        ctx.restore();
      } else drawObject(ctx, o);
    }

    // remote in-progress strokes
    for (const d of this.remoteDrafts.values()) {
      ctx.strokeStyle = d.color;
      ctx.lineWidth = d.width;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.globalAlpha = 0.75;
      ctx.stroke(strokePath(d.pts));
      ctx.globalAlpha = 1;
    }

    // local in-progress action
    if (a?.kind === "draw") {
      ctx.strokeStyle = this.color;
      ctx.lineWidth = this.strokeWidth;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.stroke(strokePath(a.pts));
    } else if (a?.kind === "shape") {
      const o = this.shapeObject(a, "preview00", 0);
      if (o) drawObject(ctx, o);
    }

    // selection
    if (this.selection.size) {
      ctx.lineWidth = 1.5 / cam.z;
      ctx.strokeStyle = "#4c6ef5";
      ctx.setLineDash([5 / cam.z, 4 / cam.z]);
      for (const id of this.selection) {
        const o = this.store.view.get(id);
        if (!o) continue;
        const b = bounds(o);
        const pad = ("width" in o ? o.width / 2 : 0) + 4 / cam.z;
        const dx = moving ? moving.dx : 0, dy = moving ? moving.dy : 0;
        ctx.strokeRect(b.x - pad + dx, b.y - pad + dy, b.w + pad * 2, b.h + pad * 2);
      }
      ctx.setLineDash([]);
    }
    if (a?.kind === "marquee") {
      ctx.fillStyle = "rgba(76,110,245,0.08)";
      ctx.strokeStyle = "rgba(76,110,245,0.8)";
      ctx.lineWidth = 1 / cam.z;
      const x = Math.min(a.x0, a.x1), y = Math.min(a.y0, a.y1);
      ctx.fillRect(x, y, Math.abs(a.x1 - a.x0), Math.abs(a.y1 - a.y0));
      ctx.strokeRect(x, y, Math.abs(a.x1 - a.x0), Math.abs(a.y1 - a.y0));
    }

    // remote cursors (screen space)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (const [cid, c] of this.remoteCursors) {
      const peer = this.peers.get(cid);
      if (!peer) continue;
      const s = this.toScreen(c.x, c.y);
      if (s.x < -20 || s.y < -20 || s.x > this.w + 20 || s.y > this.h + 20) continue;
      ctx.fillStyle = peer.color;
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(s.x, s.y + 16);
      ctx.lineTo(s.x + 4.5, s.y + 12);
      ctx.lineTo(s.x + 11, s.y + 12);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.font = `600 12px ${"system-ui, sans-serif"}`;
      const label = peer.name;
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = peer.color;
      roundRect(ctx, s.x + 10, s.y + 16, tw + 12, 20, 6);
      ctx.fill();
      ctx.fillStyle = "#fff";
      ctx.textBaseline = "middle";
      ctx.fillText(label, s.x + 16, s.y + 26.5);
    }
  }

  private drawGrid() {
    const { ctx, dpr, cam } = this;
    let step = 24 * cam.z;
    while (step < 12) step *= 2;
    while (step > 48) step /= 2;
    const ox = (-cam.x * cam.z) % step;
    const oy = (-cam.y * cam.z) % step;
    ctx.fillStyle = "#dcdcd8";
    const r = Math.max(0.6, Math.min(1.2, cam.z)) * dpr;
    for (let x = ox < 0 ? ox + step : ox; x < this.w; x += step) {
      for (let y = oy < 0 ? oy + step : oy; y < this.h; y += step) {
        ctx.fillRect(x * dpr - r / 2, y * dpr - r / 2, r, r);
      }
    }
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
