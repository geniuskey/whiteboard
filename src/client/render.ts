import { objectBounds, sortObjects, type BoardObject, type TextObj } from "../shared/doc";

export const FONT_FAMILY =
  '"Pretendard", "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", system-ui, -apple-system, "Segoe UI", sans-serif';
export const LINE_HEIGHT = 1.25;

const pathCache = new WeakMap<BoardObject, Path2D>();
const textCache = new WeakMap<TextObj, { w: number; h: number; lines: string[] }>();
let measureCtx: CanvasRenderingContext2D | null = null;

export function font(size: number) {
  return `${size}px ${FONT_FAMILY}`;
}

export function measureText(o: TextObj): { w: number; h: number; lines: string[] } {
  let m = textCache.get(o);
  if (m) return m;
  if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d")!;
  measureCtx.font = font(o.size);
  const lines = o.text.split("\n");
  let w = 0;
  for (const l of lines) w = Math.max(w, measureCtx.measureText(l).width);
  m = { w: Math.max(w, o.size * 0.3), h: lines.length * o.size * LINE_HEIGHT, lines };
  textCache.set(o, m);
  return m;
}

export function bounds(o: BoardObject) {
  return objectBounds(o, measureText);
}

/** Smooth freehand path through points (quadratic curves via midpoints). */
export function strokePath(pts: ArrayLike<number>, ox = 0, oy = 0): Path2D {
  const p = new Path2D();
  const n = pts.length / 2;
  if (n === 0) return p;
  const x = (i: number) => pts[i * 2]! + ox;
  const y = (i: number) => pts[i * 2 + 1]! + oy;
  p.moveTo(x(0), y(0));
  if (n === 1) {
    p.lineTo(x(0) + 0.01, y(0));
    return p;
  }
  if (n === 2) {
    p.lineTo(x(1), y(1));
    return p;
  }
  for (let i = 1; i < n - 1; i++) {
    const mx = (x(i) + x(i + 1)) / 2;
    const my = (y(i) + y(i + 1)) / 2;
    p.quadraticCurveTo(x(i), y(i), mx, my);
  }
  p.lineTo(x(n - 1), y(n - 1));
  return p;
}

function pathFor(o: BoardObject): Path2D {
  let p = pathCache.get(o);
  if (p) return p;
  switch (o.type) {
    case "stroke":
      p = strokePath(o.pts, o.x, o.y);
      break;
    case "line":
      p = new Path2D();
      p.moveTo(o.x + o.pts[0]!, o.y + o.pts[1]!);
      p.lineTo(o.x + o.pts[2]!, o.y + o.pts[3]!);
      break;
    case "rect":
      p = new Path2D();
      p.rect(o.x, o.y, o.w, o.h);
      break;
    case "ellipse":
      p = new Path2D();
      p.ellipse(o.x + o.w / 2, o.y + o.h / 2, Math.abs(o.w / 2), Math.abs(o.h / 2), 0, 0, Math.PI * 2);
      break;
    default:
      p = new Path2D();
  }
  pathCache.set(o, p);
  return p;
}

export function drawObject(ctx: CanvasRenderingContext2D, o: BoardObject) {
  if (o.type === "text") {
    const m = measureText(o);
    ctx.fillStyle = o.color;
    ctx.font = font(o.size);
    ctx.textBaseline = "top";
    m.lines.forEach((line, i) => ctx.fillText(line, o.x, o.y + i * o.size * LINE_HEIGHT + o.size * 0.1));
    return;
  }
  ctx.strokeStyle = o.color;
  ctx.lineWidth = o.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.stroke(pathFor(o));
}

export interface ViewRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function drawAll(ctx: CanvasRenderingContext2D, objs: Iterable<BoardObject>, visible?: ViewRect, hidden?: Set<string>) {
  for (const o of sortObjects(objs)) {
    if (hidden?.has(o.id)) continue;
    if (visible) {
      const b = bounds(o);
      const pad = "width" in o ? o.width : 0;
      if (b.x - pad > visible.x + visible.w || b.y - pad > visible.y + visible.h || b.x + b.w + pad < visible.x || b.y + b.h + pad < visible.y) continue;
    }
    drawObject(ctx, o);
  }
}

export function unionBounds(objs: Iterable<BoardObject>): ViewRect | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const o of objs) {
    const b = bounds(o);
    const pad = "width" in o ? o.width / 2 : 0;
    minX = Math.min(minX, b.x - pad);
    minY = Math.min(minY, b.y - pad);
    maxX = Math.max(maxX, b.x + b.w + pad);
    maxY = Math.max(maxY, b.y + b.h + pad);
  }
  return Number.isFinite(minX) ? { x: minX, y: minY, w: maxX - minX, h: maxY - minY } : null;
}

// ---- hit testing ----

function distToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx, cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

/**
 * Does point (px,py) touch the object? `tol` is in world units.
 * mode "area" also counts the inside of shapes and text boxes (selection);
 * mode "ink" only counts drawn ink (eraser).
 */
export function hitTest(o: BoardObject, px: number, py: number, tol: number, mode: "area" | "ink"): boolean {
  const b = bounds(o);
  const pad = ("width" in o ? o.width / 2 : 0) + tol;
  if (px < b.x - pad || px > b.x + b.w + pad || py < b.y - pad || py > b.y + b.h + pad) return false;
  switch (o.type) {
    case "text":
      return true;
    case "stroke":
    case "line": {
      const n = o.pts.length / 2;
      if (n === 1) return Math.hypot(px - o.x - o.pts[0]!, py - o.y - o.pts[1]!) <= pad;
      for (let i = 0; i < n - 1; i++) {
        const d = distToSeg(px, py, o.x + o.pts[i * 2]!, o.y + o.pts[i * 2 + 1]!, o.x + o.pts[i * 2 + 2]!, o.y + o.pts[i * 2 + 3]!);
        if (d <= pad) return true;
      }
      return false;
    }
    case "rect": {
      if (mode === "area") return true;
      const x2 = b.x + b.w, y2 = b.y + b.h;
      return (
        distToSeg(px, py, b.x, b.y, x2, b.y) <= pad ||
        distToSeg(px, py, x2, b.y, x2, y2) <= pad ||
        distToSeg(px, py, x2, y2, b.x, y2) <= pad ||
        distToSeg(px, py, b.x, y2, b.x, b.y) <= pad
      );
    }
    case "ellipse": {
      const rx = b.w / 2, ry = b.h / 2;
      const cx = b.x + rx, cy = b.y + ry;
      if (rx < 1 || ry < 1) return true;
      const nx = (px - cx) / rx, ny = (py - cy) / ry;
      const r = Math.hypot(nx, ny);
      if (mode === "area") return r <= 1 + pad / Math.min(rx, ry);
      // approximate distance to the outline
      return Math.abs(r - 1) * Math.min(rx, ry) <= pad;
    }
  }
}

/** Ramer–Douglas–Peucker simplification on a flat [x,y,...] array. */
export function simplify(pts: number[], tol: number): number[] {
  const n = pts.length / 2;
  if (n <= 2) return pts.slice();
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack: [number, number][] = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let maxD = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const d = distToSeg(pts[i * 2]!, pts[i * 2 + 1]!, pts[a * 2]!, pts[a * 2 + 1]!, pts[b * 2]!, pts[b * 2 + 1]!);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tol && idx > 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i * 2]!, pts[i * 2 + 1]!);
  return out;
}

export function r1(n: number) {
  return Math.round(n * 10) / 10;
}
