import { describe, expect, it } from "vitest";
import { applyChange, applyOp, parseDocFile, toDocFile, validateObject, validateOp, type BoardObject } from "../src/shared/doc";
import { boardExpiry, encodeExpiry, parseShareHash, BOARD_ID_RE } from "../src/shared/protocol";

const stroke = (id: string, x = 0): BoardObject => ({ id, type: "stroke", x, y: 0, z: 1, color: "#1e1e1e", width: 4, pts: [0, 0, 10, 10] });
const rect = (id: string): BoardObject => ({ id, type: "rect", x: 0, y: 0, z: 2, color: "#e03131", width: 2, w: 50, h: 30 });
const text = (id: string, t = "안녕"): BoardObject => ({ id, type: "text", x: 0, y: 0, z: 3, color: "#1e1e1e", text: t, size: 28 });

describe("validation", () => {
  it("accepts well-formed objects", () => {
    expect(validateObject(stroke("abcdef01"))).toBe(true);
    expect(validateObject(rect("abcdef02"))).toBe(true);
    expect(validateObject(text("abcdef03"))).toBe(true);
    expect(validateObject({ id: "abcdef04", type: "line", x: 1, y: 2, z: 0, color: "#000000", width: 2, pts: [0, 0, 5, 5] })).toBe(true);
  });
  it("rejects unknown keys, bad types, HTML-ish colors, oversize", () => {
    expect(validateObject({ ...stroke("abcdef01"), extra: 1 })).toBe(false);
    expect(validateObject({ ...stroke("abcdef01"), color: "red" })).toBe(false);
    expect(validateObject({ ...stroke("abcdef01"), color: "#FFFFFF" })).toBe(false);
    expect(validateObject({ ...stroke("abcdef01"), pts: [0, 0, 1] })).toBe(false);
    expect(validateObject({ ...stroke("abcdef01"), x: Infinity })).toBe(false);
    expect(validateObject({ ...stroke("abcdef01"), id: "<script>" })).toBe(false);
    expect(validateObject({ ...text("abcdef03"), text: "" })).toBe(false);
    expect(validateObject({ ...text("abcdef03"), text: "x".repeat(5001) })).toBe(false);
    expect(validateObject({ id: "abcdef04", type: "line", x: 1, y: 2, z: 0, color: "#000000", width: 2, pts: [0, 0, 5, 5, 6, 6] })).toBe(false);
    expect(validateObject({ id: "abcdef05", type: "image", x: 0, y: 0 })).toBe(false);
  });
  it("validates ops strictly", () => {
    expect(validateOp({ opId: "op000001", changes: [{ k: "add", obj: stroke("abcdef01") }] })).toBe(true);
    expect(validateOp({ opId: "op000001", changes: [] })).toBe(false);
    expect(validateOp({ opId: "op000001", changes: [{ k: "upd", id: "abcdef01", set: { id: "zzzzzzzz" } }] })).toBe(false);
    expect(validateOp({ opId: "op000001", changes: [{ k: "upd", id: "abcdef01", set: { type: "rect" } }] })).toBe(false);
    expect(validateOp({ opId: "op000001", changes: [{ k: "upd", id: "abcdef01", set: { x: 5 } }] })).toBe(true);
    expect(validateOp({ opId: "op000001", changes: [{ k: "del", id: "abcdef01" }], extra: 1 })).toBe(false);
  });
});

describe("conflict rules", () => {
  it("add of an existing id is ignored (first add wins)", () => {
    const m = new Map<string, BoardObject>();
    expect(applyChange(m, { k: "add", obj: stroke("abcdef01", 1) })).toBe(true);
    expect(applyChange(m, { k: "add", obj: stroke("abcdef01", 99) })).toBe(false);
    expect(m.get("abcdef01")!.x).toBe(1);
  });
  it("update after delete is ignored", () => {
    const m = new Map<string, BoardObject>([["abcdef01", stroke("abcdef01")]]);
    applyChange(m, { k: "del", id: "abcdef01" });
    expect(applyChange(m, { k: "upd", id: "abcdef01", set: { x: 5 } })).toBe(false);
    expect(m.has("abcdef01")).toBe(false);
  });
  it("concurrent updates: last writer per property in server order", () => {
    const m = new Map<string, BoardObject>([["abcdef02", rect("abcdef02")]]);
    applyChange(m, { k: "upd", id: "abcdef02", set: { x: 10, color: "#2f9e44" } });
    applyChange(m, { k: "upd", id: "abcdef02", set: { x: 20 } });
    expect(m.get("abcdef02")).toMatchObject({ x: 20, color: "#2f9e44" });
  });
  it("updates that don't fit the type are ignored", () => {
    const m = new Map<string, BoardObject>([["abcdef02", rect("abcdef02")]]);
    expect(applyChange(m, { k: "upd", id: "abcdef02", set: { text: "hi" } })).toBe(false);
    expect(applyChange(m, { k: "upd", id: "abcdef02", set: { pts: [0, 0] } })).toBe(false);
  });
  it("retransmitted op is harmless for adds", () => {
    const m = new Map<string, BoardObject>();
    const op = { opId: "op000001", changes: [{ k: "add" as const, obj: stroke("abcdef01") }] };
    applyOp(m, op);
    applyOp(m, op);
    expect(m.size).toBe(1);
  });
});

describe("files and links", () => {
  it("round-trips the JSON document", () => {
    const objs = [stroke("abcdef01"), rect("abcdef02"), text("abcdef03", "<b>not html</b>")];
    const parsed = parseDocFile(JSON.parse(JSON.stringify(toDocFile(objs))));
    expect(parsed?.dropped).toBe(0);
    expect(parsed?.objects).toHaveLength(3);
    expect(parseDocFile({ format: "other", version: 1, objects: [] })).toBeNull();
    expect(parseDocFile({ format: "whiteboard", version: 99, objects: [] })).toBeNull();
    expect(parseDocFile({ format: "whiteboard", version: 1, objects: [stroke("abcdef01"), stroke("abcdef01"), { bad: 1 }] })?.dropped).toBe(2);
  });
  it("encodes expiry in the board id", () => {
    const exp = Date.UTC(2026, 11, 18, 6, 0, 0);
    const id = "1" + encodeExpiry(exp) + "A".repeat(22);
    expect(BOARD_ID_RE.test(id)).toBe(true);
    expect(boardExpiry(id)).toBe(exp);
    expect(parseShareHash(`#${id}.${"k".repeat(32)}`)).toEqual({ boardId: id, key: "k".repeat(32) });
    expect(parseShareHash(`#${id}`)).toBeNull();
    expect(parseShareHash(`#${id}.short`)).toBeNull();
  });
});
