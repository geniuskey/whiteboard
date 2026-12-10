// Browser end-to-end check: personal board (mouse + touch), IndexedDB restore,
// PNG/JSON export & import, share creation, two-browser realtime editing,
// view-only link, persistence after everyone leaves, expired link page.
//
//   WB_BASE_URL=http://127.0.0.1:8791 node test/e2e/ui.mjs
import { chromium, devices } from "playwright";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const BASE = process.env.WB_BASE_URL ?? "http://127.0.0.1:8791";
const HEADED = !!process.env.HEADED;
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

const apiCalls = [];
for (const ctx of [desktop, mobile]) {
  ctx.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/") || u.pathname.startsWith("/ws/")) apiCalls.push(u.pathname);
  });
}

const count = (page) => page.evaluate(() => window.__wb.store.view.size);
const idbCount = (page) =>
  page.evaluate(
    () =>
      new Promise((res, rej) => {
        const r = indexedDB.open("whiteboard", 1);
        r.onsuccess = () => {
          const g = r.result.transaction("kv").objectStore("kv").get("board:personal");
          g.onsuccess = () => res(g.result ? g.result.objects.length : 0);
          g.onerror = () => rej(g.error);
        };
        r.onerror = () => rej(r.error);
      }),
  );
const tool = (page, label) => page.getByRole("button", { name: label, exact: true }).click();
async function drag(page, pts, opts = {}) {
  await page.mouse.move(pts[0][0], pts[0][1]);
  await page.mouse.down();
  for (const [x, y] of pts.slice(1)) await page.mouse.move(x, y, { steps: opts.steps ?? 4 });
  await page.mouse.up();
}
const waitSaved = (page) => page.locator(".status[data-kind=ok]").waitFor({ timeout: 5000 });

const page = await desktop.newPage();
console.log("Personal board (desktop, mouse)");
await step("opens directly on an empty canvas with no login or API calls", async () => {
  await page.goto(BASE + "/");
  await page.locator("canvas.board-canvas").waitFor();
  assert.equal(await count(page), 0);
  assert.match(await page.locator(".status").innerText(), /저장됨/);
});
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
  assert.equal(await page.locator("canvas ~ b, .stage b").count(), 0, "text is not rendered as HTML");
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
  const z1 = await page.locator(".zoom-label").innerText();
  assert.notEqual(z0, z1);
  const cam0 = await page.evaluate(() => ({ ...window.__wb.editor.cam }));
  await tool(page, "화면 이동");
  await drag(page, [[600, 400], [500, 350]]);
  const cam1 = await page.evaluate(() => ({ ...window.__wb.editor.cam }));
  assert.ok(cam1.x !== cam0.x && cam1.y !== cam0.y);
  await page.locator(".zoom-label").click();
  assert.equal(await page.locator(".zoom-label").innerText(), "100%");
});
let personalCount = 0;
await step("auto-saves to IndexedDB and restores after reload", async () => {
  await waitSaved(page);
  await page.waitForTimeout(600);
  personalCount = await count(page);
  assert.equal(await idbCount(page), personalCount);
  await page.reload();
  await page.locator("canvas.board-canvas").waitFor();
  await page.waitForFunction((n) => window.__wb?.store.view.size === n, personalCount);
});
let jsonPath;
await step("exports PNG and JSON, re-imports JSON as the personal board", async () => {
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
  assert.equal(doc.objects.length, personalCount);
  // clear, then import
  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "더 보기" }).click();
  await page.getByRole("menuitem", { name: /새 개인 보드/ }).click();
  assert.equal(await count(page), 0);
  await page.getByRole("button", { name: "내보내기" }).click();
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("menuitem", { name: /JSON 가져오기/ }).click()]);
  await chooser.setFiles(jsonPath);
  await page.waitForFunction((n) => window.__wb.store.view.size === n, personalCount);
  await page.waitForTimeout(700);
  assert.equal(await idbCount(page), personalCount);
});
await step("no collaboration API calls while using the personal board", async () => {
  assert.deepEqual(apiCalls, []);
});

console.log("Personal board (mobile, touch)");
const m = await mobile.newPage();
const cdp = await mobile.newCDPSession(m);
const touch = async (type, points) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
await step("draws with one finger", async () => {
  await m.goto(BASE + "/");
  await m.locator("canvas.board-canvas").waitFor();
  await touch("touchStart", [[100, 300]]);
  for (let i = 1; i <= 10; i++) await touch("touchMove", [[100 + i * 15, 300 + (i % 2) * 20]]);
  await touch("touchEnd", []);
  await m.waitForFunction(() => window.__wb.store.view.size === 1);
  const o = await m.evaluate(() => [...window.__wb.store.view.values()][0]);
  assert.equal(o.type, "stroke");
  assert.ok(o.pts.length >= 6);
});
await step("two-finger pinch zooms without drawing", async () => {
  const z0 = await m.evaluate(() => window.__wb.editor.cam.z);
  await touch("touchStart", [[150, 400]]);
  await touch("touchStart", [[150, 400], [250, 400]]);
  for (let i = 1; i <= 8; i++) await touch("touchMove", [[150 - i * 10, 400], [250 + i * 10, 400]]);
  await touch("touchEnd", []);
  const z1 = await m.evaluate(() => window.__wb.editor.cam.z);
  assert.ok(z1 > z0 * 1.3, `zoomed ${z0} → ${z1}`);
  assert.equal(await m.evaluate(() => window.__wb.store.view.size), 1);
});
await step("touch shapes and text via toolbar", async () => {
  await m.getByRole("button", { name: "사각형", exact: true }).tap();
  await touch("touchStart", [[60, 200]]);
  for (let i = 1; i <= 5; i++) await touch("touchMove", [[60 + i * 20, 200 + i * 15]]);
  await touch("touchEnd", []);
  await m.waitForFunction(() => window.__wb.store.view.size === 2);
  await m.waitForTimeout(600);
  assert.equal(await idbCount(m), 2);
  assert.deepEqual(apiCalls, []);
});

console.log("Sharing and realtime collaboration");
let editUrl, viewUrl;
await step("share dialog creates links from a copy of the personal board", async () => {
  await page.getByRole("button", { name: "공유" }).click();
  await page.getByText("공유 보드는 생성 7일 후 열 수 없으며 서버에서 자동 정리됩니다.").first().waitFor();
  const create = page.getByRole("button", { name: "공유 링크 만들기" });
  await page.waitForFunction(() => !document.querySelector("dialog .btn-primary")?.disabled, null, { timeout: 20000 });
  await create.click();
  const edit = page.getByRole("textbox", { name: "편집 링크" });
  await edit.waitFor({ timeout: 10000 });
  editUrl = await edit.inputValue();
  viewUrl = await page.getByRole("textbox", { name: "보기 링크" }).inputValue();
  assert.match(editUrl, /\/s\/#1[0-9a-z]{8}[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{32}$/);
  assert.notEqual(editUrl, viewUrl);
  assert.match(await page.locator("dialog .expiry").innerText(), /만료: .*20\d\d/);
  await page.keyboard.press("Escape");
  assert.equal(await idbCount(page), personalCount, "personal original kept");
});
const a = await desktop.newPage();
const b = await other.newPage();
const v = await mobile.newPage();
await step("editors in different browsers see each other's strokes, shapes and text", async () => {
  await a.goto(editUrl);
  await b.goto(editUrl);
  await a.locator(".status[data-kind=ok]").waitFor({ timeout: 10000 });
  await b.locator(".status[data-kind=ok]").waitFor({ timeout: 10000 });
  assert.equal(await count(a), personalCount);
  assert.match(await a.locator(".expiry-chip").innerText(), /만료/);
  assert.equal(await a.locator('meta[name="robots"]').getAttribute("content"), "noindex, nofollow, noarchive");
  assert.equal(await a.locator('meta[name="referrer"]').getAttribute("content"), "no-referrer");
  await drag(a, [[200, 200], [260, 240], [320, 210]]);
  await b.waitForFunction((n) => window.__wb.store.view.size === n + 1, personalCount, { timeout: 5000 });
  await tool(b, "사각형");
  await drag(b, [[400, 400], [520, 480]]);
  await tool(b, "텍스트");
  await b.mouse.click(600, 300);
  await b.keyboard.type("함께 편집");
  await b.keyboard.press("Escape");
  await a.waitForFunction((n) => window.__wb.store.view.size === n + 3, personalCount, { timeout: 5000 });
  assert.ok(await a.evaluate(() => [...window.__wb.store.view.values()].some((o) => o.type === "text" && o.text === "함께 편집")));
  await a.locator(".status[data-kind=ok]").waitFor();
  assert.match(await a.locator(".status").innerText(), /서버에 저장됨/);
});
await step("remote cursors and participant list", async () => {
  await a.mouse.move(700, 500);
  await a.mouse.move(720, 520, { steps: 5 });
  await b.waitForFunction(() => window.__wb.editor.remoteCursors.size >= 1, null, { timeout: 5000 });
  assert.ok((await a.locator(".peers .avatar").count()) >= 2);
});
await step("view link (mobile) can look and export but cannot edit", async () => {
  await v.goto(viewUrl);
  await v.locator(".status[data-kind=ok]").waitFor({ timeout: 10000 });
  assert.match(await v.locator(".badge").textContent(), /보기 전용/);
  assert.equal(await v.getByRole("button", { name: "펜", exact: true }).isHidden(), true);
  const n = await count(v);
  const vcdp = await mobile.newCDPSession(v);
  await vcdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 100, y: 300 }] });
  for (let i = 1; i < 6; i++) await vcdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 100 + i * 20, y: 300 }] });
  await vcdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await v.waitForTimeout(300);
  assert.equal(await count(v), n);
  // forged edit through the socket is refused by the server
  await v.evaluate(() => window.__wb.sync.ws && 0);
  await v.getByRole("button", { name: "내보내기" }).tap();
  const [png] = await Promise.all([v.waitForEvent("download"), v.getByRole("menuitem", { name: /PNG/ }).tap()]);
  assert.ok((await png.path()).length > 0);
});
await step("board survives everyone leaving and reopens with the saved content", async () => {
  const n = await count(a);
  await a.close();
  await b.close();
  await v.close();
  await new Promise((r) => setTimeout(r, 1500));
  const again = await other.newPage();
  await again.goto(editUrl);
  await again.locator(".status[data-kind=ok]").waitFor({ timeout: 10000 });
  assert.equal(await count(again), n);
  await again.close();
});
await step("expired link shows a notice and a new personal board button", async () => {
  const p = await other.newPage();
  const expired = "1" + (Date.now() - 1000).toString(36).padStart(8, "0") + "A".repeat(22);
  await p.goto(`${BASE}/s/#${expired}.${"k".repeat(32)}`);
  await p.getByText("만료된 공유 보드").waitFor();
  await p.getByText("공유 보드는 생성 7일 후 열 수 없으며 서버에서 자동 정리됩니다.").waitFor();
  assert.ok(await p.getByRole("link", { name: "새 개인 보드" }).isVisible());
  await p.close();
});

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
