import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomId } from "../../src/shared/doc";
import { CLOSE, type ServerMsg } from "../../src/shared/protocol";
import { admin, BASE, canonical, createBoard, origin, rect, sleep, TestClient } from "./helpers";

const clients: TestClient[] = [];
const track = (c: TestClient) => (clients.push(c), c);

afterAll(async () => {
  for (const c of clients) c.close();
  await admin("config", { clear: true });
});

describe("share creation", () => {
  it("creates a board with separate edit/view keys and a 7-day expiry", async () => {
    const { status, body } = await createBoard([rect("seed0001")]);
    expect(status).toBe(201);
    expect(body.editKey).not.toBe(body.viewKey);
    expect(body.expiresAt - body.createdAt).toBe(7 * 24 * 3600 * 1000);
  });

  it("creates an empty titled board; the title is cleaned and capped", async () => {
    const { status, body } = await createBoard(null, BASE, undefined, "  3조\n과학   탐구\u0007 발표  ");
    expect(status).toBe(201);
    expect(body.title).toBe("3조 과학 탐구 발표");
    const long = await createBoard(null, BASE, undefined, "가".repeat(100));
    expect(long.body.title).toBe("가".repeat(40));
    const untitled = await createBoard(null);
    expect(untitled.body.title).toBe("");

    const c = track(await new TestClient(body.boardId, body.editKey).open());
    await c.ready();
    expect(c.welcome!.title).toBe("3조 과학 탐구 발표");
    expect(c.store.view.size).toBe(0);
    const snap = (await (await fetch(`${BASE}/api/boards/${body.boardId}`, { headers: { Authorization: `Bearer ${body.viewKey}` } })).json()) as { title: string };
    expect(snap.title).toBe("3조 과학 탐구 발표");
    c.close();
  });

  it("board info (nickname screen): title, role and head count; key required; no content", async () => {
    const b = (await createBoard([rect("info0001")], BASE, undefined, "발표 준비")).body;
    const info = async (key: string) => {
      const r = await fetch(`${BASE}/api/boards/${b.boardId}/info`, { headers: { Authorization: `Bearer ${key}` } });
      return { status: r.status, body: (await r.json()) as any };
    };
    let r = await info(b.editKey);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ title: "발표 준비", role: "edit", createdAt: b.createdAt, expiresAt: b.expiresAt, online: 0 });
    const c = track(await new TestClient(b.boardId, b.editKey).open());
    await c.ready();
    r = await info(b.viewKey);
    expect(r.body.role).toBe("view");
    expect(r.body.online).toBe(1);
    expect(JSON.stringify(r.body)).not.toContain("info0001");
    expect((await info("A".repeat(32))).status).toBe(403);
    expect((await info("short")).status).toBe(403);
    const missing = "1" + b.boardId.slice(1, 9) + "Z".repeat(22);
    const r404 = await fetch(`${BASE}/api/boards/${missing}/info`, { headers: { Authorization: `Bearer ${b.editKey}` } });
    expect(r404.status).toBe(403); // a key for another board never matches
    c.close();
  });

  it("nicknames are plain one-line text, capped at 24 characters", async () => {
    const b = (await createBoard(null)).body;
    const c = track(await new TestClient(b.boardId, b.editKey).open({ hello: false }));
    c.send({ t: "hello", cid: c.cid, name: "  김\n민준<b>" + "가".repeat(30), lastSeq: -1 });
    await c.ready();
    expect(c.welcome!.you.name).toBe("김 민준<b>" + "가".repeat(17));
    c.close();
  });

  it("extend: editors move the expiry to now + 7 days for everyone; viewers cannot", async () => {
    const b = (await createBoard(null)).body;
    const e = track(await new TestClient(b.boardId, b.editKey).open());
    const v = track(await new TestClient(b.boardId, b.viewKey).open());
    await Promise.all([e.ready(), v.ready()]);
    const expiryMsgs = (c: TestClient) => c.inbox.filter((m) => m.t === "expiry") as Extract<ServerMsg, { t: "expiry" }>[];

    v.send({ t: "extend" });
    await v.waitFor(() => v.inbox.find((m) => m.t === "err" && m.code === "forbidden"), 5000, "forbidden");
    expect(expiryMsgs(e)).toHaveLength(0);

    await sleep(1500);
    const t0 = Date.now();
    e.send({ t: "extend" });
    const got = await v.waitFor(() => expiryMsgs(v)[0], 5000, "expiry to viewer");
    await e.waitFor(() => expiryMsgs(e)[0], 5000, "expiry to sender");
    expect(got.by).toBe(e.cid);
    expect(got.expiresAt).toBeGreaterThan(b.expiresAt);
    expect(got.expiresAt).toBeGreaterThanOrEqual(t0 + 7 * 24 * 3600 * 1000);
    expect(got.expiresAt).toBeLessThan(Date.now() + 7 * 24 * 3600 * 1000 + 1000);

    // stored: info, snapshot and a new connection all see it
    const info = (await (await fetch(`${BASE}/api/boards/${b.boardId}/info`, { headers: { Authorization: `Bearer ${b.viewKey}` } })).json()) as any;
    expect(info.expiresAt).toBe(got.expiresAt);
    const n = track(await new TestClient(b.boardId, b.viewKey).open());
    await n.ready();
    expect(n.welcome!.expiresAt).toBe(got.expiresAt);
    expect((await admin(`boards/${b.boardId}`)).expiresAt).toBe(got.expiresAt);

    // a second press within a second changes nothing but still answers
    e.send({ t: "extend" });
    await e.waitFor(() => expiryMsgs(e).length === 2, 5000, "second answer");
    expect(expiryMsgs(e)[1]!.expiresAt).toBe(got.expiresAt);
    for (const c of [e, v, n]) c.close();
  });

  it("rejects cross-origin creation and invalid documents", async () => {
    const r1 = await fetch(`${BASE}/api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ doc: { format: "whiteboard", version: 1, objects: [] }, turnstileToken: "x" }),
    });
    expect(r1.status).toBe(403);
    const r2 = await fetch(`${BASE}/api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin() },
      body: JSON.stringify({ doc: { format: "whiteboard", version: 1, objects: [{ id: "x", type: "script" }] }, turnstileToken: "x" }),
    });
    expect(r2.status).toBe(400);
  });

  it("API responses are not cacheable or indexable", async () => {
    const r = await fetch(`${BASE}/api/status`);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("x-robots-tag")).toContain("noindex");
  });
});

describe("realtime sync", () => {
  let board: Awaited<ReturnType<typeof createBoard>>["body"];
  beforeAll(async () => {
    board = (await createBoard([rect("seed0001", 0)])).body;
  });

  it("broadcasts ops between editors and to viewers; viewer cannot edit", async () => {
    const a = track(await new TestClient(board.boardId, board.editKey).open());
    const b = track(await new TestClient(board.boardId, board.editKey).open());
    const v = track(await new TestClient(board.boardId, board.viewKey).open());
    await Promise.all([a.ready(), b.ready(), v.ready()]);
    expect(a.welcome!.role).toBe("edit");
    expect(v.welcome!.role).toBe("view");
    expect(a.welcome!.viewKey).toBe(board.viewKey);
    expect(v.welcome!.viewKey).toBeUndefined();
    expect(a.store.view.has("seed0001")).toBe(true);

    a.commit([{ k: "add", obj: rect("fromA001", 100) }]);
    await a.settled();
    await b.waitFor(() => b.store.view.has("fromA001"), 3000, "B sees A's op");
    await v.waitFor(() => v.store.view.has("fromA001"), 3000, "viewer sees A's op");

    // viewer tries to edit (bypassing the UI)
    const before = canonical(a.store.view);
    const op = v.commit([{ k: "add", obj: rect("fromV001", 5) }]);
    await v.waitFor(() => v.nack(op.opId), 3000, "viewer nack");
    expect(v.nack(op.opId)!.code).toBe("forbidden");
    // also a forged delete
    const op2 = v.commit([{ k: "del", id: "seed0001" }]);
    await v.waitFor(() => v.nack(op2.opId), 3000, "viewer nack 2");
    await sleep(300);
    expect(canonical(a.store.view)).toBe(before);
    expect(v.store.view.has("seed0001")).toBe(true);

    // viewer still sees cursors and presence
    a.send({ t: "cur", x: 10, y: 20 });
    await v.waitFor(() => v.inbox.find((m) => m.t === "cur"), 3000, "cursor");
  });

  it("concurrent edits from several editors converge to the same state", async () => {
    const eds = await Promise.all([0, 1, 2, 3].map(() => new TestClient(board.boardId, board.editKey).open().then(track)));
    await Promise.all(eds.map((c) => c.ready()));
    const ids = ["shared01", "shared02", "shared03"];
    eds[0]!.commit(ids.map((id, i) => ({ k: "add" as const, obj: rect(id, i * 50) })));
    await eds[0]!.settled();
    await Promise.all(eds.map((c) => c.waitFor(() => ids.every((id) => c.store.view.has(id)), 3000, "seed")));
    // Everyone edits at once: same object (move/color), other objects, deletes, and update-after-delete.
    for (let round = 0; round < 15; round++) {
      eds.forEach((c, i) => {
        c.commit([{ k: "upd", id: "shared01", set: { x: round * 10 + i, color: i % 2 ? "#e03131" : "#1971c2" } }]);
        c.commit([{ k: "add", obj: rect(`e${i}r${round}x${randomId(4).replace(/[^A-Za-z0-9]/g, "z")}`, i) }]);
      });
      if (round === 5) eds[1]!.commit([{ k: "del", id: "shared02" }]);
      if (round === 6) eds[2]!.commit([{ k: "upd", id: "shared02", set: { x: 999 } }]); // may arrive after delete
    }
    await Promise.all(eds.map((c) => c.settled(10_000)));
    await sleep(500);
    const fresh = track(await new TestClient(board.boardId, board.viewKey).open());
    await fresh.ready();
    const expected = canonical(fresh.store.view);
    for (const c of eds) {
      expect(c.store.seq).toBe(fresh.store.seq);
      expect(canonical(c.store.view)).toBe(expected);
    }
    expect(fresh.store.view.has("shared02")).toBe(false); // delete wins over the later update
  });

  it("survives everyone leaving and restores from storage", async () => {
    const b2 = (await createBoard()).body;
    const a = await new TestClient(b2.boardId, b2.editKey).open();
    await a.ready();
    a.commit([{ k: "add", obj: rect("persist1", 1) }]);
    a.commit([{ k: "add", obj: { id: "text0001", type: "text", x: 0, y: 0, z: 3, color: "#1e1e1e", text: "<img src=x onerror=alert(1)> 한글", size: 28 } }]);
    await a.settled();
    a.close();
    await a.closed();
    await sleep(1500);
    const c = track(await new TestClient(b2.boardId, b2.viewKey).open());
    await c.ready();
    expect(c.store.view.has("persist1")).toBe(true);
    const t = c.store.view.get("text0001");
    expect(t?.type === "text" && t.text).toBe("<img src=x onerror=alert(1)> 한글"); // stored as plain text
    const snap = await fetch(`${BASE}/api/boards/${b2.boardId}`, { headers: { Authorization: `Bearer ${b2.viewKey}` } });
    expect(snap.status).toBe(200);
  });
});

describe("reconnect and de-duplication", () => {
  it("retransmitting an op after a lost ack does not duplicate it", async () => {
    const b = (await createBoard()).body;
    const a = track(await new TestClient(b.boardId, b.editKey).open());
    await a.ready();
    const op = a.store.commit([{ k: "add", obj: rect("dedup001", 7) }])!;
    a.send({ t: "op", op });
    // drop the connection before reading the ack
    a.ws.onmessage = null;
    a.close();
    await a.closed();
    const seqBefore = a.store.seq;
    // reconnect with the last known sequence, then retransmit with the same opId
    const a2 = track(new TestClient(b.boardId, b.editKey, a.cid));
    a2.store = a.store;
    await a2.open({ lastSeq: seqBefore, ticket: a.ticket });
    await a2.ready();
    for (const p of [...a2.store.pending]) a2.send({ t: "op", op: p });
    await a2.settled();
    a2.send({ t: "op", op }); // a third copy
    await sleep(400);
    const v = track(await new TestClient(b.boardId, b.viewKey).open());
    await v.ready();
    expect([...v.store.view.keys()].filter((k) => k === "dedup001")).toHaveLength(1);
    expect(v.store.seq).toBe(1);
    expect(canonical(a2.store.view)).toBe(canonical(v.store.view));
  });

  it("catches up incrementally from lastSeq", async () => {
    const b = (await createBoard()).body;
    const a = track(await new TestClient(b.boardId, b.editKey).open());
    await a.ready();
    for (let i = 0; i < 5; i++) a.commit([{ k: "add", obj: rect(`inc0000${i}`, i) }]);
    await a.settled();
    const late = track(new TestClient(b.boardId, b.viewKey));
    late.store.reset([], 2);
    // pretend we already had seq 1..2
    late.store.reset([...a.store.confirmed.values()].filter((o) => ["inc00000", "inc00001"].includes(o.id)), 2);
    await late.open({ lastSeq: 2 });
    await late.ready();
    expect(late.welcome!.ops?.length).toBe(3);
    expect(late.welcome!.objects).toBeUndefined();
    expect(canonical(late.store.view)).toBe(canonical(a.store.view));
  });
});

describe("access control", () => {
  it("rejects wrong keys, bad ids and foreign origins with readable close codes", async () => {
    const b = (await createBoard()).body;
    const wrong = await new TestClient(b.boardId, "A".repeat(32)).open({ hello: false });
    expect((await wrong.closed()).code).toBe(CLOSE.forbidden);
    const other = (await createBoard()).body;
    const crossKey = await new TestClient(b.boardId, other.editKey).open({ hello: false });
    expect((await crossKey.closed()).code).toBe(CLOSE.forbidden);
    const badId = await new TestClient("1" + "0".repeat(8) + "B".repeat(22), b.editKey).open({ hello: false });
    expect([CLOSE.expired, CLOSE.forbidden]).toContain((await badId.closed()).code);
    const evil = await new TestClient(b.boardId, b.editKey).open({ hello: false, originOverride: "https://evil.example" });
    expect((await evil.closed()).code).toBe(CLOSE.forbidden);
    const r = await fetch(`${BASE}/api/boards/${b.boardId}`, { headers: { Authorization: `Bearer ${"A".repeat(32)}` } });
    expect(r.status).toBe(403);
  });

  it("enforces message size and rate limits on open connections", async () => {
    const b = (await createBoard()).body;
    const a = track(await new TestClient(b.boardId, b.editKey).open());
    await a.ready();
    a.send("x".repeat(300 * 1024));
    await a.waitFor(() => a.inbox.find((m) => m.t === "err" && m.code === "too_large"), 3000, "too_large");
    // burst far above the per-connection rate
    for (let i = 0; i < 150; i++) a.send({ t: "cur", x: i, y: i });
    const op = a.commit([{ k: "add", obj: rect("ratelim1", 1) }]);
    await a.waitFor(() => a.nack(op.opId) || a.inbox.find((m) => m.t === "ack" && m.opId === op.opId), 3000, "rate response");
    expect(a.nack(op.opId)?.code).toBe("rate");
  });
});

describe("collaboration limits (operator controls)", () => {
  afterEach(async () => {
    await admin("config", { clear: true });
  });
  it("restricts in order: new boards → new joins → edits; personal export unaffected", async () => {
    const b = (await createBoard([rect("limit001")])).body;
    const a = track(await new TestClient(b.boardId, b.editKey).open());
    await a.ready();
    const ticket = a.ticket!;
    expect(ticket).toBeTruthy();

    // 1) stop new shared boards
    await admin("config", { mode: "no-create" });
    expect((await createBoard()).status).toBe(503);
    expect(((await (await fetch(`${BASE}/api/status`)).json()) as any).canCreate).toBe(false);
    const j1 = track(await new TestClient(b.boardId, b.editKey).open());
    expect((await j1.ready()).role).toBe("edit"); // joins still allowed

    // 2) stop new collaboration connections; a recent participant may come back
    await admin("config", { mode: "no-join" });
    const j2 = await new TestClient(b.boardId, b.viewKey).open({ hello: false });
    expect(await j2.closed()).toMatchObject({ code: CLOSE.limit, reason: "join_paused" });
    const back = track(await new TestClient(b.boardId, b.editKey, a.cid).open({ ticket }));
    expect((await back.ready()).role).toBe("edit");
    const op1 = a.commit([{ k: "add", obj: rect("limit002", 2) }]);
    await a.settled();
    expect(a.nack(op1.opId)).toBeUndefined();

    // 3) stop new edits on open sessions (after a short grace for in-flight saves)
    await admin("config", { mode: "read-only" });
    const r = track(await new TestClient(b.boardId, b.editKey, "c" + "r".repeat(10)).open({ ticket }));
    const w = await r.ready();
    expect(w.editable).toBe(false);
    await a.waitFor(() => a.inbox.find((m) => m.t === "mode" && m.level === 3), 3000, "mode message");
    await sleep(15_500);
    const op2 = a.commit([{ k: "add", obj: rect("limit003", 3) }]);
    await a.waitFor(() => a.nack(op2.opId), 3000, "limit nack").catch((e) => {
      console.log("inbox tail", JSON.stringify(a.inbox.slice(-5)), a.closeInfo);
      throw e;
    });
    expect(a.nack(op2.opId)!.code).toBe("limit");
    expect(a.store.pending.length).toBe(1); // kept locally for copy/export

    // 4) collaboration off: open connections are closed with a reason
    await admin("config", { mode: "off" });
    const r2 = await new TestClient(b.boardId, b.editKey).open({ ticket, hello: false });
    expect((await r2.closed()).code).toBe(CLOSE.limit);
    // Open boards learn the new level at their next usage flush (≤ 60 s after activity).
    a.send({ t: "cur", x: 1, y: 1 });
    await a.waitFor(() => a.closeInfo, 75_000, "close on off");
    expect(a.closeInfo!.code).toBe(CLOSE.limit);

    await admin("config", { clear: true });
    expect((await createBoard()).status).toBe(201);
  }, 120_000);

  it("usage-based thresholds escalate the level automatically", async () => {
    const st = await admin("usage");
    const used = st.usage.estDoRequests as number;
    // pretend the monthly budget is just above current use: create stops at 60%
    await admin("config", { monthlyDoRequests: Math.ceil(used / 0.65) });
    expect((await createBoard()).status).toBe(503);
    await admin("config", { monthlyDoRequests: Math.ceil(used / 0.85) });
    const st2 = await admin("usage");
    expect(st2.level).toBe(2);
    await admin("config", { clear: true });
  });

  it("concurrent create requests never exceed the remaining capacity", async () => {
    const st = await admin("usage");
    const used = st.usage.estDoRequests as number;
    // room for roughly 3 creates (3 units each) before the 60% create threshold
    const budget = Math.ceil((used + 9.5) / 0.6);
    await admin("config", { monthlyDoRequests: budget });
    const results = await Promise.all(Array.from({ length: 12 }, () => createBoard()));
    const ok = results.filter((r) => r.status === 201).length;
    const after = await admin("usage");
    expect(ok).toBeGreaterThan(0);
    expect(ok).toBeLessThanOrEqual(4);
    expect(after.usage.estDoRequests / budget).toBeLessThan(0.6 + 3 / budget + 12 / budget);
    await admin("config", { clear: true });
  });

  it("admin API requires the token", async () => {
    const r = await fetch(`${BASE}/api/admin/usage`);
    expect(r.status).toBe(401);
    const r2 = await fetch(`${BASE}/api/admin/usage`, { headers: { Authorization: "Bearer wrong-token-xxxxxxxxxxxx" } });
    expect(r2.status).toBe(401);
  });
});
