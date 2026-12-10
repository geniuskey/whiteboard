import { describe, expect, it } from "vitest";
import { CLOSE } from "../../src/shared/protocol";
import { admin, createBoard, rect, sleep, TestClient } from "./helpers";

// Runs against a dev server started with SHARE_TTL_SECONDS=25 and MAX_CONNECTIONS_PER_BOARD=3.
const BASE = process.env.SHORT_BASE_URL ?? "http://127.0.0.1:8792";

describe("expiry (shortened TTL)", () => {
  it("closes open connections at expiry, blocks reconnects and wipes storage", async () => {
    const { status, body: b } = await createBoard([rect("exp00001")], BASE);
    expect(status).toBe(201);
    expect(b.expiresAt - b.createdAt).toBe(Number(process.env.SHORT_TTL ?? 25) * 1000);

    const a = await new TestClient(b.boardId, b.editKey, undefined, BASE).open();
    const c2 = await new TestClient(b.boardId, b.viewKey, undefined, BASE).open();
    const c3 = await new TestClient(b.boardId, b.viewKey, undefined, BASE).open();
    await Promise.all([a.ready(), c2.ready(), c3.ready()]);
    // per-board connection cap
    const c4 = await new TestClient(b.boardId, b.viewKey, undefined, BASE).open({ hello: false });
    expect(await c4.closed()).toMatchObject({ code: CLOSE.busy, reason: "board_full" });

    a.commit([{ k: "add", obj: rect("exp00002", 5) }]);
    await a.settled();
    const before = await admin(`boards/${b.boardId}`, undefined, BASE);
    expect(before).toMatchObject({ exists: true, objects: 2, ops: 1, expiresAt: b.expiresAt });
    expect(before.alarm).toBeLessThanOrEqual(b.expiresAt);

    const wait = b.expiresAt - Date.now();
    await a.waitFor(() => a.closeInfo, wait + 8000, "close at expiry");
    expect(a.closeInfo!.code).toBe(CLOSE.expired);
    expect(Date.now()).toBeGreaterThanOrEqual(b.expiresAt);

    const again = await new TestClient(b.boardId, b.editKey, undefined, BASE).open({ hello: false });
    expect((await again.closed()).code).toBe(CLOSE.expired);
    const snap = await fetch(`${BASE}/api/boards/${b.boardId}`, { headers: { Authorization: `Bearer ${b.viewKey}` } });
    expect(snap.status).toBe(410);

    await sleep(1000);
    const after = await admin(`boards/${b.boardId}`, undefined, BASE);
    expect(after).toMatchObject({ exists: false, objects: 0, ops: 0, alarm: null });
    for (const c of [c2, c3]) expect(c.closeInfo?.code).toBe(CLOSE.expired);
  }, 60_000);

  it("an extended board stays open past the expiry in its id, then expires at the new time", async () => {
    const ttl = Number(process.env.SHORT_TTL ?? 25) * 1000;
    const { body: b } = await createBoard([rect("ext00001")], BASE);
    const a = await new TestClient(b.boardId, b.editKey, undefined, BASE).open();
    await a.ready();
    await sleep(ttl / 2);
    a.send({ t: "extend" });
    const ext = await a.waitFor(() => a.inbox.find((m) => m.t === "expiry") as { expiresAt: number } | undefined, 5000, "expiry");
    expect(ext.expiresAt).toBeGreaterThan(b.expiresAt + ttl / 3);

    await sleep(b.expiresAt - Date.now() + 2000); // past the original expiry
    expect(a.closeInfo).toBeNull();
    a.commit([{ k: "add", obj: rect("ext00002", 5) }]);
    await a.settled();
    const late = await new TestClient(b.boardId, b.viewKey, undefined, BASE).open();
    expect((await late.ready()).t).toBe("welcome");
    expect(late.store.view.size).toBe(2);
    const info = await fetch(`${BASE}/api/boards/${b.boardId}/info`, { headers: { Authorization: `Bearer ${b.viewKey}` } });
    expect(info.status).toBe(200);
    const snap = await fetch(`${BASE}/api/boards/${b.boardId}`, { headers: { Authorization: `Bearer ${b.viewKey}` } });
    expect(snap.status).toBe(200);

    await a.waitFor(() => a.closeInfo, ext.expiresAt - Date.now() + 8000, "close at the new expiry");
    expect(a.closeInfo!.code).toBe(CLOSE.expired);
    expect(Date.now()).toBeGreaterThanOrEqual(ext.expiresAt);
    expect((await fetch(`${BASE}/api/boards/${b.boardId}/info`, { headers: { Authorization: `Bearer ${b.viewKey}` } })).status).toBe(410);
    late.close();
  }, 90_000);
});
