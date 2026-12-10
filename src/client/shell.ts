// Board page chrome: top bar, banner, toolbar, zoom bar and menus.
import {
  Circle, Eraser, Hand, Maximize, Minus, MousePointer2, Pencil, Plus, Redo2, Slash, Square, Trash2, Type, Undo2,
} from "lucide";
import type { IconNode } from "lucide";
import { COLORS, SIZES, type Editor, type Tool } from "./editor";
import { h, icon, mount } from "./ui";


export interface Shell {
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

export function buildShell(): Shell {
  const title = h("div", { class: "title" });
  const status = h("div", { class: "status", role: "status", "aria-live": "polite" });
  const peers = h("button", { class: "peers", type: "button", "aria-label": "참가자 보기" });
  const actions = h("div", { class: "actions" });
  const banner = h("div", { class: "banner", hidden: true, role: "alert" });
  const stage = h("main", { class: "stage" });
  const toolbar = h("nav", { class: "toolbar", "aria-label": "도구" });
  const zoomLabel = h("button", { class: "zoom-label", type: "button", title: "100%로 보기 (Ctrl+0)" }, "100%");
  const zoom = h("div", { class: "zoombar" });
  const root = h(
    "div",
    { class: "app" },
    h("header", { class: "topbar" }, h("div", { class: "topbar-left" }, h("a", { class: "brand", href: "/", title: "홈" }, "화이트보드"), title), h("div", { class: "topbar-right" }, status, peers, actions)),
    banner,
    stage,
    toolbar,
    zoom,
  );
  mount(root);
  return { root, stage, title, status, peers, actions, banner, toolbar, zoom, zoomLabel };
}

export function setStatus(el: HTMLElement, kind: "ok" | "busy" | "warn" | "error" | "idle", text: string, detail = "") {
  el.dataset.kind = kind;
  el.replaceChildren(h("span", { class: "dot", "aria-hidden": "true" }), h("span", { class: "status-text" }, text));
  el.title = detail || text;
}

export function showBanner(el: HTMLElement, kind: "info" | "warn" | "error", text: string, ...buttons: HTMLElement[]) {
  el.hidden = false;
  el.dataset.kind = kind;
  el.replaceChildren(h("span", { class: "banner-text" }, text), h("span", { class: "banner-actions" }, ...buttons));
}
export function hideBanner(el: HTMLElement) {
  el.hidden = true;
  el.replaceChildren();
}

export function btn(label: string, ico: IconNode | null, onclick: () => void, cls = "btn") {
  // aria-label: on phones the top bar hides the text label
  return h("button", { class: cls, type: "button", "aria-label": label, onclick: onclick as EventListener }, ico ? icon(ico, 18) : null, h("span", {}, label));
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

export function buildToolbar(shell: Shell, editor: Editor) {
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

type MenuItem = { label: string; icon: IconNode; run: () => void; hidden?: boolean } | "sep";

export function menu(anchor: HTMLElement, items: MenuItem[]) {
  popover(anchor, "menu", (close) =>
    items.flatMap((it): HTMLElement[] => {
      if (it === "sep") return [h("div", { class: "menu-sep" })];
      if (it.hidden) return [];
      const b = h("button", { class: "menu-item", type: "button", role: "menuitem" }, icon(it.icon, 18), h("span", {}, it.label));
      b.addEventListener("click", () => {
        close();
        it.run();
      });
      return [b];
    }),
  );
}

/** A popup under `anchor`, rebuilt by `build` every time it opens. */
export function popover(anchor: HTMLElement, role: "menu" | "dialog", build: (close: () => void) => Node[], label?: string) {
  const pop = h("div", { class: "menu", role, "aria-label": label });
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
    pop.replaceChildren(...build(close));
    document.body.append(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.top = `${r.bottom + 6}px`;
    pop.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    anchor.setAttribute("aria-expanded", "true");
    // Opened on "click", after this gesture's pointerdown: safe to listen right away.
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", esc, true);
    (pop.querySelector("button") as HTMLButtonElement | null)?.focus();
  };
  anchor.setAttribute("aria-haspopup", role);
  anchor.setAttribute("aria-expanded", "false");
  anchor.addEventListener("click", open);
}
