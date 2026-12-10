// Production smoke test (no debug hooks): real Turnstile, create a board, invite link,
// nickname screen, two browsers, view link, server snapshot.
//   HEADED=1 node test/e2e/prod-smoke.mjs [https://whiteboard.euiyun.com]
import { chromium } from "playwright";
import assert from "node:assert/strict";
const BASE = process.argv[2] ?? "https://whiteboard.euiyun.com";
const browser = await chromium.launch({ headless: !process.env.HEADED });
const a = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
const drag = async (p, pts) => { await p.mouse.move(...pts[0]); await p.mouse.down(); for (const q of pts.slice(1)) await p.mouse.move(...q, { steps: 5 }); await p.mouse.up(); };
const join = async (p, url, name) => {
  await p.goto(url);
  await p.getByRole("textbox", { name: "닉네임" }).fill(name);
  await p.getByRole("button", { name: "입장하기" }).click();
  await p.locator(".status[data-kind=ok]").waitFor({ timeout: 15000 });
};
await a.goto(BASE + "/");
await a.getByLabel("보드 이름").fill("스모크 테스트");
await a.getByLabel("내 닉네임").fill("테스터A");
const t0 = Date.now();
await a.getByRole("button", { name: "보드 만들기" }).click(); // submits by itself once Turnstile passes
await a.waitForURL(/\/s\/#/, { timeout: 60000 });
console.log(`✓ Turnstile passed and board created in ${Date.now() - t0}ms`);
const edit = await a.getByRole("textbox", { name: "초대 링크" }).inputValue();
await a.locator("dialog summary").click();
const view = await a.getByRole("textbox", { name: "보기 전용 링크" }).inputValue();
console.log("✓ invite link shown; expiry:", (await a.locator("dialog .expiry").innerText()).trim());
await a.keyboard.press("Escape");
await a.locator(".status[data-kind=ok]").waitFor({ timeout: 15000 });
await drag(a, [[300, 300], [360, 340], [420, 300]]);
const b = await (await browser.newContext()).newPage();
await join(b, edit, "테스터B");
await drag(b, [[500, 500], [560, 540], [620, 500]]);
await b.locator(".status[data-kind=ok]").waitFor({ timeout: 15000 });
const v = await (await browser.newContext()).newPage();
await join(v, view, "보기");
assert.equal(await v.getByRole("button", { name: "펜", exact: true }).isHidden(), true);
await v.waitForFunction(() => document.querySelector(".peers")?.title === "참가자 3명", null, { timeout: 10000 });
const [id, key] = view.split("#")[1].split(".");
const snap = await (await fetch(`${BASE}/api/boards/${id}`, { headers: { Authorization: `Bearer ${key}` } })).json();
assert.equal(snap.title, "스모크 테스트");
assert.equal(snap.objects.length, 2, "server has both strokes");
console.log("✓ both editors' strokes saved on server; viewer is read-only; 3 participants shown");
await browser.close();
console.log("PROD SMOKE OK");
