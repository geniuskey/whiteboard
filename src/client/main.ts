import "./styles.css";
import {
  Check, Circle, Clock, Copy, Download, Ellipsis, Eraser, Eye, FileJson, FilePlus, Hand, ImageDown, Link, Maximize, Minus,
  MousePointer2, Pencil, Plus, Redo2, RefreshCw, Share2, Slash, Square, Trash2, Type, Undo2, Upload, UserPen, Users,
} from "lucide";
import type { IconNode } from "lucide";
import type { BoardObject } from "../shared/doc";
import { boardExpiry, parseShareHash, shareUrl, type CreateBoardResponse, type Peer, type StatusResponse } from "../shared/protocol";
import { COLORS, Editor, SIZES, type Camera, type Tool } from "./editor";
import { exportJson, exportPng, pickJson } from "./files";
import { idb } from "./idb";
import { BoardStore } from "./store";
import { sessionCid, SyncClient, type SyncInfo } from "./sync";
import { confirmBox, copyText, dialog, formatLocal, formatRemaining, formatShort, h, icon, toast } from "./ui";

const PERSONAL_KEY = "board:personal";
const SHARES_KEY = "shares";
const NOTICE = "공유 보드는 생성 7일 후 열 수 없으며 서버에서 자동 정리됩니다.";

interface PersonalRecord {
  version: 1;
  objects: BoardObject[];
  cam?: Camera;
  updatedAt: number;
}
interface ShareRecord extends CreateBoardResponse {}

// ---------------------------------------------------------------------------
// names

const ANIMALS = ["수달", "고래", "여우", "판다", "펭귄", "고양이", "부엉이", "다람쥐", "코알라", "돌고래", "해달", "알파카"];
function myName(): string {
  try {
    let n = localStorage.getItem("wb:name");
    if (!n) {
      n = `익명 ${ANIMALS[Math.floor(Math.random() * ANIMALS.length)]}`;
      localStorage.setItem("wb:name", n);
    }
    return n;
  } catch {
    return "익명";
  }
}
function setMyName(n: string) {
  try {
    localStorage.setItem("wb:name", n);
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// shell

interface Shell {
  root: HTMLElement;
  stage: HTMLElement;
  title: HTMLElement;
  status: HTMLElement;
  peers: HTMLElement;
  actions: HTMLElement;
  banner: HTMLElement;
  toolbar: HTMLElement;
  zoom: HTMLElement;
  zoomLabel: HTMLElement;
}

function buildShell(): Shell {
  const title = h("div", { class: "title" });
  const status = h("div", { class: "status", role: "status", "aria-live": "polite" });
  const peers = h("div", { class: "peers", "aria-label": "참가자" });
  const actions = h("div", { class: "actions" });
  const banner = h("div", { class: "banner", hidden: true, role: "alert" });
  const stage = h("main", { class: "stage" });
  const toolbar = h("nav", { class: "toolbar", "aria-label": "도구" });
  const zoomLabel = h("button", { class: "zoom-label", type: "button", title: "100%로 보기 (Ctrl+0)" }, "100%");
  const zoom = h("div", { class: "zoombar" });
  const root = h(
    "div",
    { class: "app" },
    h("header", { class: "topbar" }, h("div", { class: "topbar-left" }, h("a", { class: "brand", href: "/", title: "개인 보드" }, "화이트보드"), title), h("div", { class: "topbar-right" }, status, peers, actions)),
    banner,
    stage,
    toolbar,
    zoom,
  );
  document.getElementById("app")!.replaceWith(root);
  return { root, stage, title, status, peers, actions, banner, toolbar, zoom, zoomLabel };
}

function setStatus(el: HTMLElement, kind: "ok" | "busy" | "warn" | "error" | "idle", text: string, detail = "") {
  el.dataset.kind = kind;
  el.replaceChildren(h("span", { class: "dot", "aria-hidden": "true" }), h("span", { class: "status-text" }, text));
  el.title = detail || text;
}

function showBanner(el: HTMLElement, kind: "info" | "warn" | "error", text: string, ...buttons: HTMLElement[]) {
  el.hidden = false;
  el.dataset.kind = kind;
  el.replaceChildren(h("span", { class: "banner-text" }, text), h("span", { class: "banner-actions" }, ...buttons));
}
function hideBanner(el: HTMLElement) {
  el.hidden = true;
  el.replaceChildren();
}

function btn(label: string, ico: IconNode | null, onclick: () => void, cls = "btn") {
  return h("button", { class: cls, type: "button", onclick: onclick as EventListener }, ico ? icon(ico, 18) : null, h("span", {}, label));
}

const TOOLS: { tool: Tool; label: string; key: string; icon: IconNode; edit: boolean }[] = [
  { tool: "select", label: "선택·이동", key: "V", icon: MousePointer2, edit: false },
  { tool: "hand", label: "화면 이동", key: "H", icon: Hand, edit: false },
  { tool: "pen", label: "펜", key: "P", icon: Pencil, edit: true },
  { tool: "eraser", label: "지우개", key: "E", icon: Eraser, edit: true },
  { tool: "line", label: "선", key: "L", icon: Slash, edit: true },
  { tool: "rect", label: "사각형", key: "R", icon: Square, edit: true },
  { tool: "ellipse", label: "원", key: "O", icon: Circle, edit: true },
  { tool: "text", label: "텍스트", key: "T", icon: Type, edit: true },
];

function buildToolbar(shell: Shell, editor: Editor) {
  const toolBtns = new Map<Tool, HTMLButtonElement>();
  const toolGroup = h("div", { class: "tb-group", role: "toolbar" });
  for (const t of TOOLS) {
    const b = h("button", { class: "tb-btn", type: "button", title: `${t.label} (${t.key})`, "aria-label": t.label, "data-tool": t.tool }, icon(t.icon));
    b.addEventListener("click", () => editor.setTool(t.tool));
    toolBtns.set(t.tool, b);
    toolGroup.append(b);
  }
  const colorBtns: HTMLButtonElement[] = [];
  const sizeBtns: HTMLButtonElement[] = [];
  // Colors and sizes appear inline on wide screens and in a popover on phones.
  const makeStyleGroups = (inPopover: boolean) => {
    const colorGroup = h("div", { class: "tb-group colors" });
    for (const c of COLORS) {
      const b = h("button", { class: "swatch", type: "button", title: "색상", "aria-label": `색상 ${c}`, style: `--c:${c}` });
      b.addEventListener("click", () => {
        editor.setColor(c);
        if (inPopover) stylePop.classList.remove("open");
      });
      b.dataset.color = c;
      colorBtns.push(b);
      colorGroup.append(b);
    }
    const sizeGroup = h("div", { class: "tb-group sizes" });
    SIZES.forEach((s, i) => {
      const b = h("button", { class: "size-btn", type: "button", title: `굵기: ${s.label}`, "aria-label": `굵기 ${s.label}` }, h("span", { class: "size-dot", style: `--s:${4 + i * 4}px` }));
      b.addEventListener("click", () => {
        editor.setSize(i);
        if (inPopover) stylePop.classList.remove("open");
      });
      b.dataset.idx = String(i);
      sizeBtns.push(b);
      sizeGroup.append(b);
    });
    return { colorGroup, sizeGroup };
  };
  const stylePop = h("div", { class: "style-pop", role: "dialog", "aria-label": "색상과 굵기" });
  const { colorGroup, sizeGroup } = makeStyleGroups(false);
  const pop = makeStyleGroups(true);
  stylePop.append(pop.colorGroup, pop.sizeGroup);
  shell.root.append(stylePop);
  const styleDot = h("span", { class: "style-dot" });
  const styleBtn = h("button", { class: "tb-btn style-toggle", type: "button", title: "색상·굵기", "aria-label": "색상과 굵기" }, styleDot);
  styleBtn.addEventListener("click", () => stylePop.classList.toggle("open"));
  document.addEventListener("pointerdown", (e) => {
    if (stylePop.classList.contains("open") && !stylePop.contains(e.target as Node) && !styleBtn.contains(e.target as Node)) stylePop.classList.remove("open");
  }, true);
  const undoB = h("button", { class: "tb-btn", type: "button", title: "실행 취소 (Ctrl+Z)", "aria-label": "실행 취소" }, icon(Undo2));
  undoB.addEventListener("click", () => editor.undo());
  const redoB = h("button", { class: "tb-btn", type: "button", title: "다시 실행 (Ctrl+Shift+Z)", "aria-label": "다시 실행" }, icon(Redo2));
  redoB.addEventListener("click", () => editor.redo());
  const delB = h("button", { class: "tb-btn", type: "button", title: "선택 삭제 (Delete)", "aria-label": "선택 삭제" }, icon(Trash2));
  delB.addEventListener("click", () => editor.deleteSelection());
  const editGroup = h("div", { class: "tb-group" }, undoB, redoB, delB);
  shell.toolbar.replaceChildren(toolGroup, h("div", { class: "tb-sep sep-style" }), colorGroup, h("div", { class: "tb-sep sep-style" }), sizeGroup, h("div", { class: "tb-sep" }), styleBtn, editGroup);

  const zOut = h("button", { class: "icon-btn", type: "button", title: "축소 (Ctrl+-)", "aria-label": "축소" }, icon(Minus, 18));
  const zIn = h("button", { class: "icon-btn", type: "button", title: "확대 (Ctrl++)", "aria-label": "확대" }, icon(Plus, 18));
  const fit = h("button", { class: "icon-btn", type: "button", title: "전체 보기", "aria-label": "전체 보기" }, icon(Maximize, 18));
  zOut.addEventListener("click", () => editor.zoomAt(1 / 1.25));
  zIn.addEventListener("click", () => editor.zoomAt(1.25));
  fit.addEventListener("click", () => editor.fitContent(2));
  shell.zoomLabel.addEventListener("click", () => editor.resetZoom());
  shell.zoom.replaceChildren(zOut, shell.zoomLabel, zIn, fit);

  const refresh = () => {
    const ro = editor.readOnly;
    for (const t of TOOLS) {
      const b = toolBtns.get(t.tool)!;
      b.setAttribute("aria-pressed", String(editor.tool === t.tool));
      b.hidden = ro && t.edit;
    }
    // with a selection, the swatches show (and change) the selection's style
    let selColor: string | null = null;
    let selSize: number | null = null;
    for (const id of editor.selection) {
      const o = editor.store.view.get(id);
      if (!o) continue;
      selColor = selColor === null ? o.color : selColor === o.color ? selColor : "";
      const si = o.type === "text" ? SIZES.findIndex((s) => s.font === o.size) : SIZES.findIndex((s) => s.width === o.width);
      selSize = selSize === null ? si : selSize === si ? selSize : -1;
    }
    const color = selColor ?? editor.color;
    const size = selSize ?? editor.sizeIdx;
    for (const b of colorBtns) b.setAttribute("aria-pressed", String(b.dataset.color === color));
    for (const b of sizeBtns) b.setAttribute("aria-pressed", String(Number(b.dataset.idx) === size));
    styleDot.style.setProperty("--c", color || editor.color);
    styleDot.style.setProperty("--s", `${8 + Math.max(0, size) * 4}px`);
    colorGroup.hidden = ro;
    sizeGroup.hidden = ro;
    editGroup.hidden = ro;
    styleBtn.hidden = ro;
    if (ro) stylePop.classList.remove("open");
    for (const s of shell.toolbar.querySelectorAll<HTMLElement>(".tb-sep")) s.hidden = ro;
    undoB.disabled = !editor.store.canUndo();
    redoB.disabled = !editor.store.canRedo();
    delB.disabled = editor.selection.size === 0;
    shell.zoomLabel.textContent = `${Math.round(editor.cam.z * 100)}%`;
  };
  return refresh;
}

function menu(anchor: HTMLElement, items: ({ label: string; icon: IconNode; run: () => void; hidden?: boolean } | "sep")[]) {
  const pop = h("div", { class: "menu", role: "menu" });
  for (const it of items) {
    if (it === "sep") {
      pop.append(h("div", { class: "menu-sep" }));
      continue;
    }
    if (it.hidden) continue;
    const b = h("button", { class: "menu-item", type: "button", role: "menuitem" }, icon(it.icon, 18), h("span", {}, it.label));
    b.addEventListener("click", () => {
      close();
      it.run();
    });
    pop.append(b);
  }
  const close = () => {
    pop.remove();
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", esc, true);
    anchor.setAttribute("aria-expanded", "false");
  };
  const outside = (e: Event) => {
    if (!pop.contains(e.target as Node) && e.target !== anchor && !anchor.contains(e.target as Node)) close();
  };
  const esc = (e: KeyboardEvent) => {
    if (e.key === "Escape") close();
  };
  const open = () => {
    if (pop.isConnected) return close();
    document.body.append(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.top = `${r.bottom + 6}px`;
    pop.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    anchor.setAttribute("aria-expanded", "true");
    setTimeout(() => {
      document.addEventListener("pointerdown", outside, true);
      document.addEventListener("keydown", esc, true);
    });
    (pop.querySelector("button") as HTMLButtonElement | null)?.focus();
  };
  anchor.setAttribute("aria-haspopup", "menu");
  anchor.addEventListener("click", open);
}

async function loadPersonal(): Promise<PersonalRecord | null> {
  return (await idb.get<PersonalRecord>(PERSONAL_KEY)) ?? null;
}

/** Replace the personal board (after confirmation if it has content). */
async function replacePersonal(objects: BoardObject[], what: string): Promise<boolean> {
  let existing: PersonalRecord | null = null;
  try {
    existing = await loadPersonal();
  } catch {
    toast("브라우저 저장소를 사용할 수 없어 개인 보드로 저장할 수 없습니다. JSON으로 내보내세요.", "error", 6000);
    return false;
  }
  if (existing?.objects.length && !confirmBox(`${what}\n\n현재 개인 보드의 내용(${existing.objects.length}개 객체)이 대체됩니다. 계속할까요?\n필요하면 먼저 개인 보드를 JSON으로 내보내세요.`)) {
    return false;
  }
  try {
    await idb.set(PERSONAL_KEY, { version: 1, objects, updatedAt: Date.now() } satisfies PersonalRecord);
    return true;
  } catch {
    toast("개인 보드 저장에 실패했습니다. JSON으로 내보내세요.", "error", 6000);
    return false;
  }
}

function exportItems(getObjects: () => Iterable<BoardObject>) {
  return [
    {
      label: "PNG 이미지로 내보내기",
      icon: ImageDown,
      run: () => exportPng(getObjects()).catch(() => toast("PNG를 만들지 못했습니다.", "error")),
    },
    { label: "JSON 백업 내보내기", icon: FileJson, run: () => exportJson(getObjects()) },
  ];
}

// ---------------------------------------------------------------------------
// personal board

async function bootPersonal() {
  const shell = buildShell();
  shell.title.replaceChildren(h("span", { class: "badge" }, "개인 보드"));
  const store = new BoardStore(true);
  let storageOk = true;
  let saveTimer = 0;
  let saving = false;
  let dirty = false;
  let cam: Camera | undefined;
  const tabId = Math.random().toString(36).slice(2);
  const channel = "BroadcastChannel" in window ? new BroadcastChannel("wb-personal") : null;

  const save = async () => {
    clearTimeout(saveTimer);
    saveDueAt = 0;
    if (!dirty || !storageOk) return;
    dirty = false;
    saving = true;
    setStatus(shell.status, "busy", "저장 중…");
    try {
      await idb.set(PERSONAL_KEY, { version: 1, objects: [...store.confirmed.values()], cam: editor.cam, updatedAt: Date.now() } satisfies PersonalRecord);
      setStatus(shell.status, "ok", "이 브라우저에 저장됨", "개인 보드는 이 브라우저의 IndexedDB에 자동 저장됩니다.");
      channel?.postMessage({ tab: tabId });
    } catch {
      dirty = true;
      setStatus(shell.status, "error", "저장 실패", "브라우저 저장소에 저장하지 못했습니다. JSON으로 내보내 백업하세요.");
      showBanner(shell.banner, "error", "브라우저 저장소에 저장하지 못했습니다. 저장 공간이 부족하거나 차단되었을 수 있습니다. JSON으로 내보내 백업하세요.", btn("JSON 내보내기", FileJson, () => exportJson(store.view.values())), btn("다시 시도", RefreshCw, () => { hideBanner(shell.banner); dirty = true; void save(); }));
    } finally {
      saving = false;
    }
  };
  let saveDueAt = 0;
  /** Content changes save within 400 ms; camera-only changes may wait longer but never delay a content save. */
  const scheduleSave = (delay = 400, content = true) => {
    dirty = true;
    if (content && storageOk) setStatus(shell.status, "busy", "저장 중…");
    const due = Date.now() + delay;
    if (saveDueAt && saveDueAt <= due) return; // an earlier save is already scheduled
    clearTimeout(saveTimer);
    saveDueAt = due;
    saveTimer = window.setTimeout(() => {
      saveDueAt = 0;
      void save();
    }, delay);
  };

  const editor = new Editor(shell.stage, store, {
    commit: () => scheduleSave(),
    camera: () => {
      if (storageOk) scheduleSave(1500, false);
    },
    change: () => refresh(),
  });
  const refresh = buildToolbar(shell, editor);
  debugHook({ store, editor });

  try {
    const rec = await loadPersonal();
    if (rec) {
      store.reset(rec.objects);
      cam = rec.cam;
    }
    setStatus(shell.status, "ok", "이 브라우저에 저장됨", "개인 보드는 이 브라우저의 IndexedDB에 자동 저장됩니다.");
  } catch {
    storageOk = false;
    setStatus(shell.status, "error", "저장소 사용 불가", "브라우저 저장소를 사용할 수 없습니다.");
    showBanner(shell.banner, "warn", "이 브라우저에서 저장소를 사용할 수 없어 새로고침하면 그림이 사라집니다. (사생활 보호 모드 등) 필요하면 JSON으로 내보내세요.", btn("JSON 내보내기", FileJson, () => exportJson(store.view.values())));
  }
  if (cam) editor.setCamera(cam);
  else editor.setCamera({ x: -shell.stage.clientWidth / 2 + 200, y: -shell.stage.clientHeight / 2 + 150, z: 1 });
  editor.setTool("pen");
  refresh();

  // another tab saved the personal board: reload it if we have no unsaved changes
  channel?.addEventListener("message", async (e) => {
    if ((e.data as { tab?: string })?.tab === tabId || dirty || saving) return;
    try {
      const rec = await loadPersonal();
      if (rec) {
        store.reset(rec.objects);
        store.clearHistory();
      }
    } catch {
      /* ignore */
    }
  });
  const flush = () => {
    if (dirty) void save();
  };
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });
  window.addEventListener("beforeunload", (e) => {
    if (dirty && storageOk) {
      void save();
      e.preventDefault();
    }
  });

  // actions
  const shareB = btn("공유", Share2, () => openCreateShare(store), "btn btn-primary");
  const exportB = h("button", { class: "icon-btn", type: "button", title: "내보내기", "aria-label": "내보내기" }, icon(Download, 20));
  const moreB = h("button", { class: "icon-btn", type: "button", title: "더 보기", "aria-label": "더 보기" }, icon(Ellipsis, 20));
  menu(exportB, [
    ...exportItems(() => store.view.values()),
    "sep",
    {
      label: "JSON 가져오기",
      icon: Upload,
      run: async () => {
        const r = await pickJson();
        if (r === null) return;
        if (r === "invalid") return toast("화이트보드 JSON 파일이 아닙니다.", "error");
        if (store.view.size && !confirmBox(`현재 개인 보드의 내용이 가져온 파일로 대체됩니다. 계속할까요?`)) return;
        store.reset(r.objects);
        store.clearHistory();
        scheduleSave(0);
        editor.fitContent(1);
        toast(r.dropped ? `가져왔습니다. 형식이 맞지 않는 객체 ${r.dropped}개는 제외했습니다.` : "가져왔습니다.", r.dropped ? "info" : "ok");
      },
    },
  ]);
  menu(moreB, [
    {
      label: "새 개인 보드 (모두 지우기)",
      icon: FilePlus,
      run: () => {
        if (store.view.size && !confirmBox("개인 보드의 모든 내용을 지웁니다. 계속할까요?")) return;
        store.reset([]);
        store.clearHistory();
        scheduleSave(0);
      },
    },
    { label: "공유 기록 보기", icon: Link, run: () => openCreateShare(store, true) },
  ]);
  shell.actions.replaceChildren(shareB, exportB, moreB);
}

// ---------------------------------------------------------------------------
// share creation (from the personal board)

const TURNSTILE_SITE_KEY: string = import.meta.env.VITE_TURNSTILE_SITE_KEY || "1x00000000000000000000AA";

declare global {
  interface Window {
    turnstile?: {
      render(el: HTMLElement, opts: Record<string, unknown>): string;
      reset(id?: string): void;
      remove(id?: string): void;
    };
  }
}

let turnstileLoading: Promise<void> | null = null;
function loadTurnstile(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  if (!turnstileLoading) {
    turnstileLoading = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        turnstileLoading = null;
        reject(new Error("turnstile_load_failed"));
      };
      document.head.appendChild(s);
    });
  }
  return turnstileLoading;
}

async function loadShares(): Promise<ShareRecord[]> {
  try {
    const all = (await idb.get<ShareRecord[]>(SHARES_KEY)) ?? [];
    return all.filter((s) => s.expiresAt > Date.now());
  } catch {
    return [];
  }
}

function linkRow(label: string, url: string, hint: string) {
  const input = h("input", { class: "link-input", type: "text", readonly: true, value: url, "aria-label": label });
  input.addEventListener("focus", () => input.select());
  const copyB = h("button", { class: "btn", type: "button" }, icon(Copy, 16), h("span", {}, "복사"));
  copyB.addEventListener("click", async () => {
    const ok = await copyText(url);
    toast(ok ? `${label}를 복사했습니다.` : "복사하지 못했습니다. 직접 선택해 복사하세요.", ok ? "ok" : "error");
  });
  return h("div", { class: "link-row" }, h("div", { class: "link-label" }, h("strong", {}, label), h("span", { class: "muted" }, hint)), h("div", { class: "link-field" }, input, copyB));
}

function shareResult(rec: ShareRecord) {
  const editUrl = shareUrl(location.origin, rec.boardId, rec.editKey);
  const viewUrl = shareUrl(location.origin, rec.boardId, rec.viewKey);
  return h(
    "div",
    { class: "share-result" },
    linkRow("편집 링크", editUrl, "받은 사람이 함께 그릴 수 있습니다"),
    linkRow("보기 링크", viewUrl, "보기·이동·내보내기만 가능합니다"),
    h("p", { class: "expiry" }, icon(Clock, 16), h("span", {}, `만료: ${formatLocal(rec.expiresAt)} (${formatRemaining(rec.expiresAt - Date.now())})`)),
    h("a", { class: "btn btn-primary", href: editUrl }, icon(Users, 18), h("span", {}, "공유 보드 열기")),
  );
}

async function openCreateShare(store: BoardStore, historyOnly = false) {
  const body = h("div", { class: "dialog-body" });
  const d = dialog(historyOnly ? "공유 기록" : "공유 링크 만들기", body);
  document.body.append(d);
  d.addEventListener("close", () => {
    if (widgetId && window.turnstile) window.turnstile.remove(widgetId);
    d.remove();
  });
  let widgetId: string | null = null;
  let token = "";

  const history = async () => {
    const shares = await loadShares();
    if (!shares.length) return historyOnly ? h("p", { class: "muted" }, "이 브라우저에서 만든 유효한 공유 보드가 없습니다.") : null;
    return h(
      "details",
      { class: "history", open: historyOnly },
      h("summary", {}, `이 브라우저에서 만든 공유 보드 ${shares.length}개`),
      h(
        "ul",
        {},
        ...shares
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((s) =>
            h(
              "li",
              {},
              h("a", { href: shareUrl(location.origin, s.boardId, s.editKey) }, `${new Date(s.createdAt).toLocaleString("ko-KR")} 생성`),
              h("span", { class: "muted" }, ` · 만료 ${formatLocal(s.expiresAt)}`),
            ),
          ),
      ),
    );
  };

  if (historyOnly) {
    body.append((await history())!);
    d.showModal();
    return;
  }

  const err = h("p", { class: "form-error", role: "alert", hidden: true });
  const createB = h("button", { class: "btn btn-primary", type: "button", disabled: true }, icon(Share2, 18), h("span", {}, "공유 링크 만들기"));
  const tsHost = h("div", { class: "turnstile" });
  const intro = h(
    "div",
    {},
    h("p", {}, "현재 개인 보드의 복사본으로 공유 보드를 만들고 편집 링크와 보기 링크를 발급합니다. 개인 보드는 이 브라우저에 그대로 남습니다."),
    h("p", { class: "notice" }, icon(Clock, 16), h("span", {}, NOTICE)),
    h("p", { class: "muted small" }, "링크를 가진 사람은 누구나 보드를 열 수 있습니다. 민감한 내용은 공유하지 마세요."),
  );
  body.append(intro, tsHost, err, h("div", { class: "dialog-actions" }, createB));
  const hist = await history();
  if (hist) body.append(hist);
  d.showModal();

  const showErr = (m: string) => {
    err.hidden = false;
    err.textContent = m;
  };

  // Ask the server whether sharing is open before showing the challenge.
  try {
    const st = (await (await fetch("/api/status", { cache: "no-store" })).json()) as StatusResponse;
    if (!st.canCreate) {
      showErr(st.message ?? "지금은 새 공유 보드를 만들 수 없습니다. 개인 보드는 계속 사용할 수 있습니다.");
      return;
    }
  } catch {
    showErr("서버에 연결할 수 없습니다. 네트워크를 확인하세요. 개인 보드는 계속 사용할 수 있습니다.");
    return;
  }

  try {
    await loadTurnstile();
    widgetId = window.turnstile!.render(tsHost, {
      sitekey: TURNSTILE_SITE_KEY,
      action: "share",
      language: "ko",
      callback: (t: string) => {
        token = t;
        createB.disabled = false;
      },
      "expired-callback": () => {
        token = "";
        createB.disabled = true;
      },
      "error-callback": () => {
        showErr("봇 확인을 불러오지 못했습니다. 잠시 후 다시 시도하세요.");
      },
    });
  } catch {
    showErr("봇 확인을 불러오지 못했습니다. 광고 차단 확장 프로그램이 막고 있을 수 있습니다.");
    return;
  }

  createB.addEventListener("click", async () => {
    if (!token) return;
    createB.disabled = true;
    err.hidden = true;
    createB.querySelector("span")!.textContent = "만드는 중…";
    try {
      const objects = [...store.view.values()];
      const res = await fetch("/api/boards", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doc: { format: "whiteboard", version: 1, objects }, turnstileToken: token }),
      });
      const out = (await res.json().catch(() => ({}))) as Partial<CreateBoardResponse> & { message?: string };
      if (!res.ok || !out.boardId) throw new Error(out.message || "공유 보드를 만들지 못했습니다.");
      const rec = out as ShareRecord;
      try {
        const all = (await idb.get<ShareRecord[]>(SHARES_KEY)) ?? [];
        await idb.set(SHARES_KEY, [...all.filter((s) => s.expiresAt > Date.now()), rec].slice(-50));
      } catch {
        /* history is optional */
      }
      body.replaceChildren(
        h("p", {}, "공유 보드를 만들었습니다. 링크를 복사해 전달하세요."),
        h("p", { class: "notice" }, icon(Clock, 16), h("span", {}, NOTICE)),
        shareResult(rec),
      );
    } catch (e) {
      showErr(`${e instanceof Error ? e.message : "공유 보드를 만들지 못했습니다."} 개인 보드는 그대로 있습니다.`);
      token = "";
      createB.querySelector("span")!.textContent = "공유 링크 만들기";
      if (widgetId) window.turnstile?.reset(widgetId);
    }
  });
}

// ---------------------------------------------------------------------------
// shared board

function fullScreenMessage(title: string, text: string) {
  const root = h(
    "div",
    { class: "fullmsg" },
    h("div", { class: "fullmsg-card" }, h("h1", {}, title), h("p", {}, text), h("a", { class: "btn btn-primary", href: "/" }, icon(FilePlus, 18), h("span", {}, "새 개인 보드"))),
  );
  document.getElementById("app")?.replaceWith(root);
  document.querySelector(".app")?.replaceWith(root);
}

const EXPIRED_TEXT = "이 공유 보드는 만료되었습니다. 공유 보드는 생성 7일 후 열 수 없으며 서버에서 자동 정리됩니다.";

function bootShared() {
  const link = parseShareHash(location.hash);
  if (!link) {
    fullScreenMessage("링크를 열 수 없습니다", "공유 링크가 올바르지 않습니다. 받은 링크 전체를 다시 확인하세요.");
    return;
  }
  const expiresAt = boardExpiry(link.boardId)!;
  if (Date.now() >= expiresAt) {
    fullScreenMessage("만료된 공유 보드", EXPIRED_TEXT);
    return;
  }

  const shell = buildShell();
  const store = new BoardStore(false);
  const cid = sessionCid();
  let everWelcomed = false;
  let snapshotMode = false;

  const editor = new Editor(shell.stage, store, {
    commit: (op) => sync.sendOp(op),
    draft: (d) => sync.sendDraft(d.id, d.color, d.width, d.pts, d.reset),
    draftEnd: (id) => sync.sendDraftEnd(id),
    cursor: (x, y) => sync.sendCursor(x, y),
    change: () => refresh(),
  });
  const refresh = buildToolbar(shell, editor);
  editor.setReadOnly(true);
  editor.setTool("hand");
  editor.setCamera({ x: -shell.stage.clientWidth / 2 + 200, y: -shell.stage.clientHeight / 2 + 150, z: 1 });

  const copyToPersonal = async () => {
    const ok = await replacePersonal([...store.view.values()], "이 보드의 현재 화면 내용을 개인 보드로 복사합니다.");
    if (ok) {
      toast("개인 보드로 복사했습니다.", "ok");
      setTimeout(() => (location.href = "/"), 600);
    }
  };

  const expiryEl = h("span", { class: "expiry-chip", title: "" });
  const roleEl = h("span", { class: "badge" }, "공유 보드");
  shell.title.replaceChildren(roleEl, expiryEl);
  const updateExpiry = (at: number) => {
    expiryEl.replaceChildren(icon(Clock, 14), h("span", { class: "long" }, `만료 ${formatShort(at)}`), h("span", { class: "short" }, formatShort(at, true)));
    expiryEl.setAttribute("aria-label", `만료 ${formatLocal(at)}`);
    expiryEl.title = `${NOTICE}\n${formatRemaining(at - Date.now())}`;
  };
  updateExpiry(expiresAt);

  let info: SyncInfo | null = null;
  let wasEditable = false;
  const render = (i: SyncInfo) => {
    info = i;
    const role = i.role ?? null;
    roleEl.replaceChildren(icon(role === "view" ? Eye : Users, 14), h("span", {}, role === "view" ? "보기 전용" : role === "edit" ? "공동 편집" : "공유 보드"));
    updateExpiry(i.expiresAt);
    const editable = i.state === "online" && i.editable;
    if (editable !== wasEditable) {
      editor.setReadOnly(!editable);
      if (editable && editor.tool === "hand") editor.setTool("pen");
      wasEditable = editable;
    }

    // status pill
    const unsaved = i.pending;
    switch (i.state) {
      case "connecting":
        setStatus(shell.status, "busy", "연결 중…");
        break;
      case "online":
        if (unsaved) setStatus(shell.status, "busy", `서버에 저장 중… (${unsaved})`, "변경 사항을 서버에 저장하고 있습니다.");
        else setStatus(shell.status, "ok", "서버에 저장됨", i.lastSavedAt ? `마지막 저장 ${new Date(i.lastSavedAt).toLocaleTimeString("ko-KR")}` : "모든 변경 사항이 서버에 저장되었습니다.");
        break;
      case "reconnecting": {
        const sec = Math.max(0, Math.round((i.retryAt - Date.now()) / 1000));
        setStatus(shell.status, "warn", unsaved ? `연결 복구 중 · 저장 대기 ${unsaved}개` : "연결 복구 중…", sec ? `${sec}초 후 다시 연결합니다.` : "다시 연결하는 중입니다.");
        break;
      }
      case "expired":
        setStatus(shell.status, "error", "만료됨");
        break;
      case "limited":
        setStatus(shell.status, "error", "협업 일시 중지");
        break;
      default:
        setStatus(shell.status, "error", "연결할 수 없음");
    }

    // banner
    const leftovers = unsaved
      ? [btn("개인 보드로 복사", Copy, copyToPersonal), btn("JSON 내보내기", FileJson, () => exportJson(store.view.values()))]
      : [btn("개인 보드로 복사", Copy, copyToPersonal)];
    if (i.state === "expired") {
      sync.stop();
      if (!everWelcomed && !store.view.size) {
        fullScreenMessage("만료된 공유 보드", EXPIRED_TEXT);
        return;
      }
      showBanner(
        shell.banner,
        "error",
        `${EXPIRED_TEXT}${unsaved ? ` 서버에 저장되지 못한 변경 ${unsaved}개가 이 화면에만 남아 있습니다.` : ""} 화면의 내용은 개인 보드로 복사하거나 내보낼 수 있습니다.`,
        ...leftovers,
        h("a", { class: "btn", href: "/" }, icon(FilePlus, 18), h("span", {}, "새 개인 보드")),
      );
    } else if (i.state === "denied" || i.state === "notfound") {
      if (!everWelcomed) {
        fullScreenMessage("링크를 열 수 없습니다", i.state === "denied" ? "링크가 올바르지 않거나 권한이 없습니다." : "공유 보드를 찾을 수 없습니다. 이미 정리되었을 수 있습니다.");
        return;
      }
      showBanner(shell.banner, "error", "이 보드에 더 이상 접근할 수 없습니다.", ...leftovers);
    } else if (i.state === "limited") {
      const why =
        i.reason === "join_paused"
          ? "지금은 이용자가 많아 새로운 공동 편집 참여를 잠시 멈췄습니다."
          : "서비스 사용량 한도에 도달해 공동 편집 연결이 종료되었습니다.";
      const saved = unsaved ? ` 서버에 저장되지 못한 변경 ${unsaved}개가 이 화면에만 남아 있습니다.` : everWelcomed ? " 지금까지의 변경은 모두 서버에 저장되었습니다." : "";
      showBanner(shell.banner, "warn", `${why}${saved} 개인 보드와 내보내기는 계속 사용할 수 있습니다.`, ...leftovers, btn("다시 시도", RefreshCw, () => sync.retryNow()));
      if (!everWelcomed && !snapshotMode && i.reason === "join_paused") void loadSnapshot();
    } else if (i.state === "error") {
      showBanner(shell.banner, "error", "연결 중 오류가 발생했습니다.", ...leftovers, btn("다시 시도", RefreshCw, () => sync.retryNow()));
    } else if (i.state === "online" && !i.editable && i.role === "edit") {
      const why = i.reason === "board_cap" ? "이 보드의 이번 달 사용량 한도에 도달해 편집이 멈췄습니다." : "서비스 사용량 한도에 가까워 새 편집을 잠시 멈췄습니다.";
      showBanner(shell.banner, "warn", `${why}${unsaved ? ` 저장되지 못한 변경 ${unsaved}개가 이 화면에만 남아 있습니다.` : " 지금까지의 변경은 모두 저장되었습니다."} 보기·내보내기는 계속 가능합니다.`, ...leftovers);
    } else if (i.state === "reconnecting" && unsaved) {
      showBanner(shell.banner, "warn", `연결이 끊겼습니다. 저장되지 않은 변경 ${unsaved}개는 연결이 복구되면 자동으로 다시 보냅니다.`, btn("JSON 내보내기", FileJson, () => exportJson(store.view.values())));
    } else {
      hideBanner(shell.banner);
    }

    // participants
    const others = i.peers.filter((p) => p.cid !== cid);
    shell.peers.replaceChildren(
      ...[...(i.you ? [i.you] : []), ...others].slice(0, 6).map((p: Peer) =>
        h("span", { class: "avatar", style: `--c:${p.color}`, title: `${p.name}${p.cid === cid ? " (나)" : ""}${p.role === "view" ? " · 보기" : ""}` }, p.name.replace(/^익명\s*/, "").slice(0, 1) || "?"),
      ),
      ...(i.peers.length > 6 ? [h("span", { class: "avatar more" }, `+${i.peers.length - 6}`)] : []),
    );
    shell.peers.title = `참가자 ${i.peers.length}명`;
    refresh();
  };

  const sync: SyncClient = new SyncClient(link.boardId, link.key, store, cid, myName, {
    info: render,
    welcome: (w, first) => {
      everWelcomed = true;
      snapshotMode = false;
      if (first) {
        editor.setReadOnly(!w.editable);
        wasEditable = w.editable;
        editor.setTool(w.editable ? "pen" : "hand");
        if (store.view.size) editor.fitContent(1);
      }
    },
    peers: (peers, self) => editor.setPeers(peers, self),
    cursor: (c, x, y) => editor.remoteCursor(c, x, y),
    draft: (c, id, color, width, pts, reset) => editor.remoteDraft(c, id, color, width, pts, reset),
    draftEnd: (id) => editor.remoteDraftEnd(id),
    rejected: (code) => {
      const m: Record<string, string> = {
        forbidden: "보기 전용 링크에서는 편집할 수 없습니다.",
        invalid: "변경 사항을 저장할 수 없어 취소했습니다.",
        too_large: "보드 용량 한도를 넘어 마지막 변경을 취소했습니다.",
      };
      if (m[code]) toast(m[code]!, "error");
    },
  }, expiresAt);

  async function loadSnapshot() {
    snapshotMode = true;
    try {
      const r = await fetch(`/api/boards/${link!.boardId}`, { headers: { Authorization: `Bearer ${link!.key}` }, cache: "no-store" });
      if (!r.ok) return;
      const snap = (await r.json()) as { objects: BoardObject[]; seq: number };
      store.reset(snap.objects, snap.seq);
      editor.fitContent(1);
      toast("저장된 내용을 읽기 전용으로 표시합니다.", "info", 5000);
    } catch {
      /* stay empty */
    }
  }

  // exact client-side cut-off at the expiry time
  const untilExpiry = expiresAt - Date.now();
  if (untilExpiry < 2 ** 31 - 1) setTimeout(() => render({ ...(info ?? sync.info), state: "expired", editable: false }), untilExpiry + 50);
  setInterval(() => info && info.state === "reconnecting" && render(info), 1000);

  window.addEventListener("beforeunload", (e) => {
    if (store.pending.length) e.preventDefault();
  });
  window.addEventListener("hashchange", () => location.reload());

  const shareB = btn("공유", Share2, () => openSharedInfo(link.boardId, link.key, info), "btn btn-primary");
  const exportB = h("button", { class: "icon-btn", type: "button", title: "내보내기", "aria-label": "내보내기" }, icon(Download, 20));
  const moreB = h("button", { class: "icon-btn", type: "button", title: "더 보기", "aria-label": "더 보기" }, icon(Ellipsis, 20));
  menu(exportB, [
    ...exportItems(() => store.view.values()),
    "sep",
    {
      label: "JSON 가져오기 (개인 보드로 열기)",
      icon: Upload,
      run: async () => {
        const r = await pickJson();
        if (r === null) return;
        if (r === "invalid") return toast("화이트보드 JSON 파일이 아닙니다.", "error");
        if (await replacePersonal(r.objects, "가져온 파일을 개인 보드로 엽니다.")) location.href = "/";
      },
    },
  ]);
  menu(moreB, [
    { label: "개인 보드로 복사", icon: Copy, run: copyToPersonal },
    {
      label: "내 이름 바꾸기",
      icon: UserPen,
      run: () => {
        const n = window.prompt("다른 참가자에게 보일 이름", myName())?.trim();
        if (n) {
          setMyName(n.slice(0, 24));
          sync.rename(n.slice(0, 24));
        }
      },
    },
    { label: "개인 보드 열기", icon: FilePlus, run: () => (location.href = "/") },
  ]);
  shell.actions.replaceChildren(shareB, exportB, moreB);
  refresh();
  debugHook({ store, editor, sync });
  void sync.start();
}

function openSharedInfo(boardId: string, key: string, info: SyncInfo | null) {
  const body = h("div", { class: "dialog-body" });
  const d = dialog("공유", body);
  document.body.append(d);
  d.addEventListener("close", () => d.remove());
  const expiresAt = info?.expiresAt ?? boardExpiry(boardId)!;
  const rows: HTMLElement[] = [];
  if (info?.role === "edit") {
    rows.push(linkRow("편집 링크", shareUrl(location.origin, boardId, key), "받은 사람이 함께 그릴 수 있습니다"));
    if (info.viewKey) rows.push(linkRow("보기 링크", shareUrl(location.origin, boardId, info.viewKey), "보기·이동·내보내기만 가능합니다"));
  } else {
    rows.push(linkRow("보기 링크", shareUrl(location.origin, boardId, key), "보기·이동·내보내기만 가능합니다"));
  }
  body.append(
    ...rows,
    h("p", { class: "expiry" }, icon(Clock, 16), h("span", {}, `만료: ${formatLocal(expiresAt)} (${formatRemaining(expiresAt - Date.now())})`)),
    h("p", { class: "notice" }, icon(Check, 16), h("span", {}, NOTICE)),
  );
  d.showModal();
}

// Test hook (development and preview builds only).
function debugHook(o: object) {
  if (import.meta.env.MODE !== "production") (window as unknown as { __wb: object }).__wb = o;
}

// ---------------------------------------------------------------------------

if (location.pathname.startsWith("/s/") || location.pathname === "/s") bootShared();
else void bootPersonal();
