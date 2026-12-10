// Board document model shared by the browser and the Durable Object.
// Both sides run the same validation and the same apply functions, so a
// sequence of ops applied in server order produces the same state everywhere.

export const DOC_FORMAT = "whiteboard";
export const DOC_VERSION = 1;

export const LIMITS = {
  maxCoord: 1e7,
  maxPoints: 8000, // numbers in pts (= 4000 points)
  maxText: 5000,
  minWidth: 0.5,
  maxWidth: 64,
  minFont: 8,
  maxFont: 240,
  maxChangesPerOp: 1000,
  maxObjects: 5000,
} as const;

export type ObjType = "stroke" | "line" | "rect" | "ellipse" | "text";

interface Base {
  id: string;
  x: number;
  y: number;
  z: number;
  color: string;
}
/** Freehand stroke. pts are [x0,y0,x1,y1,...] relative to (x,y). */
export interface StrokeObj extends Base {
  type: "stroke";
  width: number;
  pts: number[];
}
/** Straight line from (x,y) to (x+pts[2], y+pts[3]); pts[0..1] are always 0. */
export interface LineObj extends Base {
  type: "line";
  width: number;
  pts: number[];
}
export interface RectObj extends Base {
  type: "rect";
  width: number;
  w: number;
  h: number;
}
export interface EllipseObj extends Base {
  type: "ellipse";
  width: number;
  w: number;
  h: number;
}
export interface TextObj extends Base {
  type: "text";
  text: string;
  size: number;
}
export type BoardObject = StrokeObj | LineObj | RectObj | EllipseObj | TextObj;

export type Change =
  | { k: "add"; obj: BoardObject }
  | { k: "upd"; id: string; set: Partial<Omit<BoardObject, "id" | "type">> & Record<string, unknown> }
  | { k: "del"; id: string };

/** One atomic user action. opId is stable across retransmits. */
export interface Op {
  opId: string;
  changes: Change[];
}

export interface BoardDocFile {
  format: typeof DOC_FORMAT;
  version: number;
  objects: BoardObject[];
}

const ID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/;

const KEYS: Record<ObjType, readonly string[]> = {
  stroke: ["id", "type", "x", "y", "z", "color", "width", "pts"],
  line: ["id", "type", "x", "y", "z", "color", "width", "pts"],
  rect: ["id", "type", "x", "y", "z", "color", "width", "w", "h"],
  ellipse: ["id", "type", "x", "y", "z", "color", "width", "w", "h"],
  text: ["id", "type", "x", "y", "z", "color", "text", "size"],
};
const UPDATABLE = new Set(["x", "y", "z", "color", "width", "pts", "w", "h", "text", "size"]);

export function isId(v: unknown): v is string {
  return typeof v === "string" && ID_RE.test(v);
}

function isCoord(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= LIMITS.maxCoord;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function validField(key: string, v: unknown, type?: ObjType): boolean {
  switch (key) {
    case "x":
    case "y":
    case "z":
    case "w":
    case "h":
      return isCoord(v);
    case "color":
      return typeof v === "string" && COLOR_RE.test(v);
    case "width":
      return typeof v === "number" && Number.isFinite(v) && v >= LIMITS.minWidth && v <= LIMITS.maxWidth;
    case "size":
      return typeof v === "number" && Number.isFinite(v) && v >= LIMITS.minFont && v <= LIMITS.maxFont;
    case "text":
      return typeof v === "string" && v.length > 0 && v.length <= LIMITS.maxText;
    case "pts": {
      if (!Array.isArray(v) || v.length % 2 !== 0 || v.length > LIMITS.maxPoints) return false;
      if (type === "line" && v.length !== 4) return false;
      if (type === "stroke" && v.length < 2) return false;
      for (const n of v) if (!isCoord(n)) return false;
      return true;
    }
    default:
      return false;
  }
}

/** Strict object validation: exact key set for the type, all values valid. */
export function validateObject(o: unknown): o is BoardObject {
  if (!isPlainObject(o)) return false;
  const type = o.type as ObjType;
  const keys = KEYS[type];
  if (!keys) return false;
  if (!isId(o.id)) return false;
  const own = Object.keys(o);
  if (own.length !== keys.length) return false;
  for (const k of own) {
    if (!keys.includes(k)) return false;
    if (k === "id" || k === "type") continue;
    if (!validField(k, o[k], type)) return false;
  }
  return true;
}

export function validateChange(c: unknown): c is Change {
  if (!isPlainObject(c)) return false;
  switch (c.k) {
    case "add":
      return Object.keys(c).length === 2 && validateObject(c.obj);
    case "del":
      return Object.keys(c).length === 2 && isId(c.id);
    case "upd": {
      if (Object.keys(c).length !== 3 || !isId(c.id) || !isPlainObject(c.set)) return false;
      const ks = Object.keys(c.set);
      if (ks.length === 0) return false;
      for (const k of ks) {
        if (!UPDATABLE.has(k)) return false;
        if (!validField(k, c.set[k])) return false;
      }
      return true;
    }
    default:
      return false;
  }
}

export function validateOp(o: unknown): o is Op {
  if (!isPlainObject(o)) return false;
  if (Object.keys(o).length !== 2) return false;
  if (!isId(o.opId)) return false;
  if (!Array.isArray(o.changes) || o.changes.length === 0 || o.changes.length > LIMITS.maxChangesPerOp) return false;
  return o.changes.every(validateChange);
}

/**
 * Deterministic application of one change. Conflict rules:
 *  - add of an id that already exists: ignored (first add in server order wins;
 *    a retransmitted add is therefore harmless).
 *  - upd of a missing id (never created or already deleted): ignored —
 *    "delete wins over a later-arriving update".
 *  - upd that would produce an invalid object for its type: ignored.
 *  - concurrent upd of the same object: applied in server order, per property
 *    (last writer wins for each property it sets).
 *  - del of a missing id: ignored.
 * Returns true if the map changed.
 */
export function applyChange(map: Map<string, BoardObject>, c: Change): boolean {
  switch (c.k) {
    case "add":
      if (map.has(c.obj.id)) return false;
      if (map.size >= LIMITS.maxObjects) return false;
      map.set(c.obj.id, c.obj);
      return true;
    case "del":
      return map.delete(c.id);
    case "upd": {
      const old = map.get(c.id);
      if (!old) return false;
      const keys = KEYS[old.type];
      for (const k of Object.keys(c.set)) if (!keys.includes(k)) return false;
      const merged = { ...old, ...c.set } as BoardObject;
      if (!validateObject(merged)) return false;
      map.set(c.id, merged);
      return true;
    }
  }
}

export function applyOp(map: Map<string, BoardObject>, op: Op): boolean {
  let changed = false;
  for (const c of op.changes) if (applyChange(map, c)) changed = true;
  return changed;
}

/** Stable render order: z ascending, then id. */
export function sortObjects(objs: Iterable<BoardObject>): BoardObject[] {
  return [...objs].sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function toDocFile(objs: Iterable<BoardObject>): BoardDocFile {
  return { format: DOC_FORMAT, version: DOC_VERSION, objects: sortObjects(objs) };
}

/** Parse an imported/exported document. Invalid objects are dropped and counted. */
export function parseDocFile(raw: unknown): { objects: BoardObject[]; dropped: number } | null {
  if (!isPlainObject(raw)) return null;
  if (raw.format !== DOC_FORMAT) return null;
  if (typeof raw.version !== "number" || raw.version > DOC_VERSION) return null;
  if (!Array.isArray(raw.objects)) return null;
  const seen = new Set<string>();
  const objects: BoardObject[] = [];
  let dropped = 0;
  for (const o of raw.objects) {
    if (validateObject(o) && !seen.has(o.id) && objects.length < LIMITS.maxObjects) {
      seen.add(o.id);
      objects.push(o);
    } else dropped++;
  }
  return { objects, dropped };
}

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
export function randomId(len = 16): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  let s = "";
  for (const b of bytes) s += ID_ALPHABET[b & 63];
  return s;
}

/** Axis-aligned bounds in world coordinates (without stroke width). */
export function objectBounds(o: BoardObject, measureText?: (o: TextObj) => { w: number; h: number }) {
  switch (o.type) {
    case "stroke":
    case "line": {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i < o.pts.length; i += 2) {
        const px = o.pts[i]!, py = o.pts[i + 1]!;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      return { x: o.x + minX, y: o.y + minY, w: maxX - minX, h: maxY - minY };
    }
    case "rect":
    case "ellipse":
      return {
        x: Math.min(o.x, o.x + o.w),
        y: Math.min(o.y, o.y + o.h),
        w: Math.abs(o.w),
        h: Math.abs(o.h),
      };
    case "text": {
      const m = measureText ? measureText(o) : approxText(o);
      return { x: o.x, y: o.y, w: m.w, h: m.h };
    }
  }
}

export function approxText(o: TextObj) {
  const lines = o.text.split("\n");
  const longest = Math.max(...lines.map((l) => l.length));
  return { w: longest * o.size * 0.6, h: lines.length * o.size * 1.25 };
}
