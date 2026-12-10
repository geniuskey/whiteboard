import { parseDocFile, toDocFile, type BoardObject } from "../shared/doc";
import { drawAll, unionBounds } from "./render";

function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Render all objects on white and download as PNG. */
export async function exportPng(objects: Iterable<BoardObject>): Promise<void> {
  const list = [...objects];
  const b = unionBounds(list) ?? { x: 0, y: 0, w: 800, h: 600 };
  const pad = 32;
  const w = b.w + pad * 2, h = b.h + pad * 2;
  const scale = Math.max(0.1, Math.min(2, 8192 / Math.max(w, h), Math.sqrt(40_000_000 / (w * h))));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas_unavailable");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(scale, 0, 0, scale, (pad - b.x) * scale, (pad - b.y) * scale);
  drawAll(ctx, list);
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
  if (!blob) throw new Error("png_failed");
  download(blob, `whiteboard-${stamp()}.png`);
}

export function exportJson(objects: Iterable<BoardObject>) {
  const doc = toDocFile(objects);
  download(new Blob([JSON.stringify(doc)], { type: "application/json" }), `whiteboard-${stamp()}.json`);
}

/** Ask the user for a JSON backup and parse it. */
export function pickJson(): Promise<{ objects: BoardObject[]; dropped: number } | "invalid" | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.addEventListener("change", async () => {
      const f = input.files?.[0];
      if (!f) return resolve(null);
      if (f.size > 20_000_000) return resolve("invalid");
      try {
        const parsed = parseDocFile(JSON.parse(await f.text()));
        resolve(parsed ?? "invalid");
      } catch {
        resolve("invalid");
      }
    });
    input.addEventListener("cancel", () => resolve(null));
    input.click();
  });
}
