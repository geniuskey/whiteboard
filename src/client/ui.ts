import { createElement, X, type IconNode } from "lucide";

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | number | boolean | EventListener | undefined | null>;

/** Tiny DOM builder. Text children become text nodes (never parsed as HTML). */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
    else if (k === "class") el.className = String(v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

/** Replace the page's top-level view (the initial #app placeholder or the previous view). */
export function mount(el: HTMLElement) {
  const cur = document.querySelector("[data-view]") ?? document.getElementById("app");
  el.dataset.view = "";
  if (cur) cur.replaceWith(el);
  else document.body.prepend(el);
}

export function icon(node: IconNode, size = 20): SVGElement {
  return createElement(node, { width: size, height: size, "stroke-width": 1.9, "aria-hidden": "true" });
}

let toastHost: HTMLElement | null = null;
export function toast(msg: string, kind: "info" | "error" | "ok" = "info", ms = 3500) {
  if (!toastHost) {
    toastHost = h("div", { class: "toasts", role: "status", "aria-live": "polite" });
    document.body.appendChild(toastHost);
  }
  const t = h("div", { class: `toast toast-${kind}` }, msg);
  toastHost.appendChild(t);
  setTimeout(() => {
    t.classList.add("out");
    setTimeout(() => t.remove(), 300);
  }, ms);
}

export function formatLocal(ms: number): string {
  return new Intl.DateTimeFormat("ko-KR", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(new Date(ms));
}

/** Exact local time without year/zone (a board is at most 7 days away), e.g. "12월 18일 (금) 오전 1:55". */
export function formatShort(ms: number): string {
  const d = new Date(ms);
  const wd = new Intl.DateTimeFormat("ko-KR", { weekday: "short" }).format(d);
  const t = new Intl.DateTimeFormat("ko-KR", { hour: "numeric", minute: "2-digit" }).format(d);
  return `${d.getMonth() + 1}월 ${d.getDate()}일 (${wd}) ${t}`;
}

export function formatRemaining(ms: number): string {
  if (ms <= 0) return "만료됨";
  const m = Math.floor(ms / 60000);
  const d = Math.floor(m / 1440), hr = Math.floor((m % 1440) / 60), mi = m % 60;
  if (d > 0) return `${d}일 ${hr}시간 남음`;
  if (hr > 0) return `${hr}시간 ${mi}분 남음`;
  return `${Math.max(mi, 1)}분 남음`;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = h("textarea", { readonly: true, style: "position:fixed;opacity:0" });
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }
}

/** A modal <dialog>. Returns the element; call showModal() to open. */
export function dialog(title: string, ...body: Child[]): HTMLDialogElement {
  const close = h("button", { class: "icon-btn dialog-close", type: "button", "aria-label": "닫기", title: "닫기" }, icon(X, 18));
  const d = h("dialog", { class: "dialog", "aria-label": title }, h("div", { class: "dialog-head" }, h("h2", {}, title), close), ...body);
  close.addEventListener("click", () => d.close());
  d.addEventListener("click", (e) => {
    if (e.target === d) d.close();
  });
  return d;
}
