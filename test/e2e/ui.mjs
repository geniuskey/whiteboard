// Browser end-to-end check of the group-board flow:
// home → create (title + nickname) → invite link → others enter a nickname → realtime editing
// (mouse and touch), participant list, view-only link, rename, export / start from JSON,
// recent boards, reload, persistence after everyone leaves, bad and expired links.
//
//   WB_BASE_URL=http://127.0.0.1:8791 node test/e2e/ui.mjs
import { chromium, devices } from "playwright";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const BASE = process.env.WB_BASE_URL ?? "http://127.0.0.1:8791";
const HEADED = !!process.env.HEADED;
const TITLE = "3조 과학 탐구 발표";
const results = [];
const step = async (name, fn) => {
  const t = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t });
    console.log(`  ✓ ${name} (${Date.now() - t}ms)`);
  } catch (e) {
    results.push({ name, ok: false, err: String(e?.message ?? e) });
    console.log(`  ✗ ${name}\n    ${String(e?.stack ?? e).split("\n").slice(0, 4).join("\n    ")}`);
    throw e;
  }
};

const browser = await chromium.launch({ headless: !HEADED });
const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
const mobile = await browser.newContext({ ...devices["iPhone 13"], acceptDownloads: true });
const other = await browser.newContext({ viewport: { width: 1100, height: 760 } });

const pageErrors = [];
for (const ctx of [desktop, mobile, other]) ctx.on("page", (p) => p.on("pageerror", (e) => pageErrors.push(e.message)));

const count = (page) => page.evaluate(() => window.__wb.store.view.size);
const tool = (page, label) => page.getByRole("button", { name: label, exact: true }).click();
async function drag(page, pts, opts = {}) {
  await page.mouse.move(pts[0][0], pts[0][1]);
  await page.mouse.down();
  for (const [x, y] of pts.slice(1)) await page.mouse.move(x, y, { steps: opts.steps ?? 4 });
  await page.mouse.up();
}
const waitSaved = (page) => page.locator(".status[data-kind=ok]").waitFor({ timeout: 10000 });
const peerNames = async (page) => {
  await page.locator(".peers").click();
  const names = await page.locator(".peer-list .peer-name").allInnerTexts();
  await page.keyboard.press("Escape");
  return names;
};
async function join(page, url, nickname) {
  await page.goto(url);
  await page.getByRole("textbox", { name: "닉네임" }).fill(nickname);
  await page.getByRole("button", { name: "입장하기" }).click();
  await waitSaved(page);
}

// A real board on the short-TTL dev server (SHARE_TTL_SECONDS=25), created now so it has
// expired by the last step. Skipped where that server is not running (e.g. against preview).
const SHORT = process.env.SHORT_BASE_URL ?? "http://127.0.0.1:8792";
const shortBoard = await fetch(`${SHORT}/api/boards`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Origin: new URL(SHORT).origin },
  body: JSON.stringify({ title: "곧 만료", turnstileToken: "XXXX.DUMMY.TOKEN.XXXX" }),
})
  .then((r) => (r.ok ? r.json() : null))
  .catch(() => null);

// ---------------------------------------------------------------------------
console.log("Home and board creation");
const page = await desktop.newPage();
const homeCalls = [];
page.on("request", (r) => {
  const u = new URL(r.url());
  if (u.pathname.startsWith("/api/") || u.pathname.startsWith("/ws/")) homeCalls.push(u.pathname);
});
await step("home shows the create form without calling the collaboration server", async () => {
  await page.goto(BASE + "/");
  await page.getByRole("heading", { name: "새 보드 만들기" }).waitFor();
  await page.getByText("보드는 7일 뒤 만료되고").waitFor();
  await page.waitForTimeout(500);
  assert.deepEqual(homeCalls, []);
});
await step("a nickname is required", async () => {
  await page.getByLabel("내 닉네임").fill("   ");
  await page.getByRole("button", { name: "보드 만들기" }).click();
  await page.getByText("닉네임을 입력하세요.").waitFor();
  assert.match(page.url(), /\/$/);
});
let editUrl, viewUrl;
await step("creates a titled board, skips the nickname screen and shows the invite link", async () => {
  await page.getByLabel("보드 이름").fill(TITLE);
  await page.getByLabel("내 닉네임").fill("민준");
  await page.getByRole("button", { name: "보드 만들기" }).click();
  await page.waitForURL(/\/s\/#/, { timeout: 20000 });
  await page.getByRole("heading", { name: "보드를 만들었습니다" }).waitFor({ timeout: 10000 });
  editUrl = await page.getByRole("textbox", { name: "초대 링크" }).inputValue();
  assert.match(editUrl, /\/s\/#1[0-9a-z]{8}[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{32}$/);
  await page.locator("dialog summary").click();
  viewUrl = await page.getByRole("textbox", { name: "보기 전용 링크" }).inputValue();
  assert.notEqual(editUrl, viewUrl);
  assert.match(await page.locator("dialog .expiry").innerText(), /만료: .*20\d\d/);
  await page.keyboard.press("Escape");
  await waitSaved(page);
  assert.equal(await page.locator(".board-title").innerText(), TITLE);
  assert.equal(await page.title(), `${TITLE} — 화이트보드`);
  assert.match(await page.locator(".expiry-chip").innerText(), /만료/);
  assert.equal(await page.locator(".join-card").count(), 0);
  assert.equal(await count(page), 0);
  assert.deepEqual(await peerNames(page), ["민준"]);
  assert.equal(await page.locator('meta[name="robots"]').getAttribute("content"), "noindex, nofollow, noarchive");
});

console.log("Editing tools (desktop, mouse)");
await step("pen, line, rect, ellipse, text", async () => {
  await drag(page, [[300, 300], [340, 320], [380, 300], [420, 340], [460, 310]]);
  await tool(page, "선");
  await drag(page, [[300, 420], [500, 460]]);
  await tool(page, "사각형");
  await drag(page, [[550, 250], [700, 350]]);
  await tool(page, "원");
  await drag(page, [[750, 250], [880, 360]]);
  await tool(page, "텍스트");
  await page.mouse.click(560, 450);
  await page.keyboard.type("안녕 <b>world</b>");
  await page.mouse.click(900, 600); // commit by clicking elsewhere
  await page.waitForTimeout(100);
  assert.equal(await count(page), 5);
  const types = await page.evaluate(() => [...window.__wb.store.view.values()].map((o) => o.type).sort());
  assert.deepEqual(types, ["ellipse", "line", "rect", "stroke", "text"]);
  const txt = await page.evaluate(() => [...window.__wb.store.view.values()].find((o) => o.type === "text").text);
  assert.equal(txt, "안녕 <b>world</b>");
  assert.equal(await page.locator(".stage b").count(), 0, "text is not rendered as HTML");
});
await step("colors and stroke width apply", async () => {
  await tool(page, "펜");
  await page.getByRole("button", { name: "색상 #e03131" }).click();
  await page.getByRole("button", { name: "굵기 굵게" }).click();
  await drag(page, [[300, 550], [400, 600], [450, 560]]);
  const last = await page.evaluate(() => [...window.__wb.store.view.values()].sort((a, b) => b.z - a.z)[0]);
  assert.equal(last.color, "#e03131");
  assert.equal(last.width, 9);
});
await step("select, move, delete, eraser, undo/redo", async () => {
  await tool(page, "선택·이동");
  const before = await page.evaluate(() => [...window.__wb.store.view.values()].find((o) => o.type === "rect"));
  await drag(page, [[620, 300], [660, 330]]);
  const after = await page.evaluate(() => [...window.__wb.store.view.values()].find((o) => o.type === "rect"));
  assert.ok(Math.abs(after.x - before.x - 40) < 2 && Math.abs(after.y - before.y - 30) < 2, "rect moved");
  await page.mouse.click(815, 305); // inside ellipse
  await page.keyboard.press("Delete");
  assert.equal(await count(page), 5);
  await page.keyboard.press("Control+z");
  assert.equal(await count(page), 6);
  await page.keyboard.press("Control+Shift+z");
  assert.equal(await count(page), 5);
  await page.keyboard.press("Control+z");
  await tool(page, "지우개");
  await drag(page, [[400, 430], [400, 460]]); // across the line
  assert.equal(await count(page), 5);
  assert.ok(!(await page.evaluate(() => [...window.__wb.store.view.values()].some((o) => o.type === "line"))));
});
await step("zoom and pan", async () => {
  const z0 = await page.locator(".zoom-label").innerText();
  await page.mouse.move(640, 400);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -300);
  await page.keyboard.up("Control");
  assert.notEqual(z0, await page.locator(".zoom-label").innerText());
  const cam0 = await page.evaluate(() => ({ ...window.__wb.editor.cam }));
  await tool(page, "화면 이동");
  await drag(page, [[600, 400], [500, 350]]);
  const cam1 = await page.evaluate(() => ({ ...window.__wb.editor.cam }));
  assert.ok(cam1.x !== cam0.x && cam1.y !== cam0.y);
  await page.locator(".zoom-label").click();
  assert.equal(await page.locator(".zoom-label").innerText(), "100%");
});
let n0 = 0;
await step("everything is saved on the server; a reload in the same tab skips the nickname screen", async () => {
  await waitSaved(page);
  n0 = await count(page);
  await page.reload();
  await waitSaved(page);
  assert.equal(await page.locator(".join-card").count(), 0);
  await page.waitForFunction((n) => window.__wb.store.view.size === n, n0);
  assert.deepEqual(await peerNames(page), ["민준"]);
});

// ---------------------------------------------------------------------------
console.log("Joining with a nickname and editing together");
const b = await other.newPage();
await step("a teammate opening the link sees the board name and must enter a nickname", async () => {
  await b.goto(editUrl);
  await b.getByRole("heading", { name: TITLE }).waitFor();
  await b.getByText("지금 1명 참여 중").waitFor();
  assert.equal(await b.locator(".board-canvas").count(), 0, "board not shown before the nickname");
  await b.getByRole("textbox", { name: "닉네임" }).fill("");
  await b.getByRole("button", { name: "입장하기" }).click();
  await b.getByText("닉네임을 입력하세요.").waitFor();
  await b.getByRole("textbox", { name: "닉네임" }).fill("서연");
  await b.getByRole("button", { name: "입장하기" }).click();
  await waitSaved(b);
  assert.equal(await count(b), n0);
  assert.equal(await b.locator(".board-title").innerText(), TITLE);
});
await step("both see each other's strokes, shapes and text in real time", async () => {
  await tool(page, "펜");
  await drag(page, [[200, 200], [260, 240], [320, 210]]);
  await b.waitForFunction((n) => window.__wb.store.view.size === n + 1, n0, { timeout: 5000 });
  await tool(b, "사각형");
  await drag(b, [[400, 400], [520, 480]]);
  await tool(b, "텍스트");
  await b.mouse.click(600, 300);
  await b.keyboard.type("함께 편집");
  await b.keyboard.press("Escape");
  await page.waitForFunction((n) => window.__wb.store.view.size === n + 3, n0, { timeout: 5000 });
  assert.ok(await page.evaluate(() => [...window.__wb.store.view.values()].some((o) => o.type === "text" && o.text === "함께 편집")));
  await waitSaved(page);
  assert.match(await page.locator(".status").innerText(), /저장됨/);
});
await step("participant list shows nicknames; cursors carry them", async () => {
  await page.waitForFunction(() => document.querySelector(".peers")?.title === "참가자 2명");
  assert.deepEqual(await peerNames(page), ["민준", "서연"]);
  assert.deepEqual(await peerNames(b), ["서연", "민준"]);
  await page.mouse.move(700, 500);
  await page.mouse.move(720, 520, { steps: 5 });
  await b.waitForFunction(() => window.__wb.editor.remoteCursors.size >= 1, null, { timeout: 5000 });
});
await step("renaming updates everyone's participant list", async () => {
  await b.getByRole("button", { name: "더 보기" }).click();
  await b.getByRole("menuitem", { name: "닉네임 바꾸기" }).click();
  await b.getByRole("textbox", { name: "닉네임" }).fill("서연(발표)");
  await b.getByRole("button", { name: "바꾸기" }).click();
  await page.waitForFunction(() => window.__wb.sync.info.peers.some((p) => p.name === "서연(발표)"), null, { timeout: 5000 });
  assert.deepEqual(await peerNames(page), ["민준", "서연(발표)"]);
});

await step("extend: expiry chip → '7일 연장하기' moves the expiry to now + 7 days for everyone", async () => {
  const before = await page.evaluate(() => window.__wb.sync.info.expiresAt);
  await page.locator(".expiry-chip").click();
  await page.getByText("누르면 지금부터 7일 뒤").waitFor();
  const t0 = Date.now();
  await page.getByRole("button", { name: "7일 연장하기" }).click();
  await page.waitForFunction((x) => window.__wb.sync.info.expiresAt > x, before, { timeout: 5000 });
  const after = await page.evaluate(() => window.__wb.sync.info.expiresAt);
  assert.ok(after >= t0 + 7 * 86400000 - 2000 && after <= Date.now() + 7 * 86400000 + 2000, `${after - t0}`);
  await page.getByText("만료를 ", { exact: false }).first().waitFor();
  await b.waitForFunction((x) => window.__wb.sync.info.expiresAt === x, after, { timeout: 5000 });
  await b.getByText("민준님이 만료를").waitFor();
  // the menu offers it too
  await b.getByRole("button", { name: "더 보기" }).click();
  assert.ok(await b.getByRole("menuitem", { name: "만료 7일 연장" }).isVisible());
  await b.keyboard.press("Escape");
});

console.log("Mobile (touch)");
const m = await mobile.newPage();
const cdp = await mobile.newCDPSession(m);
const touch = async (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
await step("joins on a phone and draws with one finger", async () => {
  await join(m, editUrl, "지호");
  const n = await count(m);
  await touch("touchStart", [[100, 300]]);
  for (let i = 1; i <= 10; i++) await touch("touchMove", [[100 + i * 15, 300 + (i % 2) * 20]]);
  await touch("touchEnd", []);
  await m.waitForFunction((k) => window.__wb.store.view.size === k + 1, n);
  await page.waitForFunction((k) => window.__wb.store.view.size === k + 1, n, { timeout: 5000 });
});
await step("two-finger pinch zooms without drawing", async () => {
  const n = await count(m);
  const z0 = await m.evaluate(() => window.__wb.editor.cam.z);
  await touch("touchStart", [[150, 400]]);
  await touch("touchStart", [[150, 400], [250, 400]]);
  for (let i = 1; i <= 8; i++) await touch("touchMove", [[150 - i * 10, 400], [250 + i * 10, 400]]);
  await touch("touchEnd", []);
  const z1 = await m.evaluate(() => window.__wb.editor.cam.z);
  assert.ok(z1 > z0 * 1.3, `zoomed ${z0} → ${z1}`);
  assert.equal(await count(m), n);
});
await step("the phone top bar fits: participants, invite, export and menu are all on screen", async () => {
  for (const name of [/참가자 \d명 보기/, "초대", "내보내기", "더 보기"]) {
    const box = await m.getByRole("button", { name }).boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390, `${name} visible`);
  }
});
await step("view-only link: nickname screen says so; can look and export but cannot edit", async () => {
  const v = await mobile.newPage();
  await v.goto(viewUrl);
  await v.getByText("보기 전용 링크입니다").waitFor();
  await v.getByRole("textbox", { name: "닉네임" }).fill("선생님");
  await v.getByRole("button", { name: "입장하기" }).tap();
  await waitSaved(v);
  assert.match(await v.locator(".badge").textContent(), /보기 전용/);
  assert.equal(await v.getByRole("button", { name: "펜", exact: true }).isHidden(), true);
  await v.locator(".expiry-chip").tap();
  await v.getByText("보기 전용 링크로는 연장할 수 없습니다.").waitFor();
  assert.equal(await v.getByRole("button", { name: "7일 연장하기" }).count(), 0);
  await v.locator(".board-title").tap();
  const n = await count(v);
  const vcdp = await mobile.newCDPSession(v);
  await vcdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 100, y: 300 }] });
  for (let i = 1; i < 6; i++) await vcdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 100 + i * 20, y: 300 }] });
  await vcdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await v.waitForTimeout(300);
  assert.equal(await count(v), n);
  await v.getByRole("button", { name: "내보내기" }).tap();
  const [png] = await Promise.all([v.waitForEvent("download"), v.getByRole("menuitem", { name: /PNG/ }).tap()]);
  assert.ok((await png.path()).length > 0);
  await page.waitForFunction(() => window.__wb.sync.info.peers.some((p) => p.name === "선생님" && p.role === "view"), null, { timeout: 5000 });
  await v.close();
});

// ---------------------------------------------------------------------------
console.log("Export, start from a file, recent boards");
let jsonPath, total;
await step("exports PNG and JSON", async () => {
  total = await count(page);
  await page.getByRole("button", { name: "내보내기" }).click();
  const [png] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: /PNG/ }).click()]);
  const pngBuf = readFileSync(await png.path());
  assert.equal(pngBuf.subarray(1, 4).toString(), "PNG");
  assert.ok(pngBuf.length > 1000);
  await page.getByRole("button", { name: "내보내기" }).click();
  const [js] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: /JSON 백업/ }).click()]);
  jsonPath = await js.path();
  const doc = JSON.parse(readFileSync(jsonPath, "utf8"));
  assert.equal(doc.format, "whiteboard");
  assert.equal(doc.objects.length, total);
});
await step("home lists recent boards: created here vs. joined", async () => {
  const h = await desktop.newPage();
  await h.goto(BASE + "/");
  const item = h.locator(".recent-list li", { hasText: TITLE });
  await item.waitFor();
  assert.match(await item.innerText(), /내가 만든 보드/);
  const h2 = await other.newPage();
  await h2.goto(BASE + "/");
  const joined = h2.locator(".recent-list li", { hasText: TITLE });
  await joined.waitFor();
  assert.match(await joined.innerText(), /참여한 보드/);
  assert.equal(await h2.getByLabel("내 닉네임").inputValue(), "서연(발표)", "nickname remembered");
  await h2.close();
  // opening it from the list goes straight to the board's nickname screen with the saved name
  await item.getByRole("link").click();
  await h.getByRole("heading", { name: TITLE }).waitFor();
  assert.equal(await h.getByRole("textbox", { name: "닉네임" }).inputValue(), "민준");
  await h.close();
});
await step("a new board can start from a JSON backup", async () => {
  const h = await desktop.newPage();
  await h.goto(BASE + "/");
  await h.getByLabel("보드 이름").fill("복사본");
  const [chooser] = await Promise.all([h.waitForEvent("filechooser"), h.getByRole("button", { name: "JSON 백업 파일로 시작하기" }).click()]);
  await chooser.setFiles(jsonPath);
  await h.getByText(`시작 내용: JSON 파일 (${total}개 객체)`).waitFor();
  await h.getByRole("button", { name: "보드 만들기" }).click();
  await h.waitForURL(/\/s\/#/, { timeout: 20000 });
  await waitSaved(h);
  assert.equal(await count(h), total);
  assert.notEqual(h.url(), editUrl);
  await h.close();
});
await step("a drawing left by the old personal-board version can seed a new board", async () => {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.goto(BASE + "/");
  await p.evaluate(
    () =>
      new Promise((res, rej) => {
        const r = indexedDB.open("whiteboard", 1);
        r.onupgradeneeded = () => r.result.createObjectStore("kv");
        r.onsuccess = () => {
          const tx = r.result.transaction("kv", "readwrite");
          tx.objectStore("kv").put({ version: 1, objects: [{ id: "legacy0001", type: "rect", x: 0, y: 0, z: 1, color: "#1e1e1e", width: 2, w: 40, h: 30 }], updatedAt: Date.now() }, "board:personal");
          tx.oncomplete = res;
          tx.onerror = () => rej(tx.error);
        };
      }),
  );
  await p.reload();
  await p.getByText("이 브라우저에 남아 있는 그림").waitFor();
  const useB = p.getByRole("button", { name: "이 그림으로 새 보드 만들기" });
  await useB.scrollIntoViewIfNeeded(); // below the fold, inside the home page's own scroll container
  await useB.click();
  await p.getByText("시작 내용: 이전에 이 브라우저에 그린 그림 (1개 객체)").waitFor();
  await ctx.close();
});

// ---------------------------------------------------------------------------
console.log("Persistence and bad links");
await step("board survives everyone leaving and reopens with the saved content", async () => {
  const n = await count(page);
  await page.close();
  await b.close();
  await m.close();
  await new Promise((r) => setTimeout(r, 1500));
  const again = await other.newPage();
  await join(again, editUrl, "다시");
  assert.equal(await count(again), n);
  await again.close();
});
await step("wrong key: refused on the nickname screen, before joining", async () => {
  const p = await other.newPage();
  await p.goto(editUrl.replace(/\.[A-Za-z0-9_-]{32}$/, "." + "k".repeat(32)));
  await p.getByRole("heading", { name: "링크를 열 수 없습니다" }).waitFor();
  await p.goto(BASE + "/s/#not-a-board");
  await p.getByRole("heading", { name: "링크를 열 수 없습니다" }).waitFor();
  await p.close();
});
if (shortBoard) {
  await step("expired board link shows a notice and a new-board button", async () => {
    await new Promise((r) => setTimeout(r, Math.max(0, shortBoard.expiresAt - Date.now() + 2000)));
    const p = await other.newPage();
    await p.goto(`${SHORT}/s/#${shortBoard.boardId}.${shortBoard.editKey}`);
    await p.getByRole("heading", { name: "만료된 보드" }).waitFor();
    await p.getByText("만료된 보드는 서버에서 자동으로 정리됩니다.").waitFor();
    assert.ok(await p.getByRole("link", { name: "새 보드 만들기" }).isVisible());
    await p.close();
  });
} else console.log("  - expired board link: skipped (no short-TTL server at " + SHORT + ")");
await step("no uncaught page errors", async () => {
  assert.deepEqual(pageErrors, []);
});

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
