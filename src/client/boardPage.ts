// A shared board: nickname screen → realtime board.
import {
  CalendarPlus, Clock, Copy, Download, Ellipsis, Eye, FileJson, House, ImageDown, LogIn, Plus, RefreshCw, Share, UserPen, UserPlus, Users,
} from "lucide";
import type { BoardObject } from "../shared/doc";
import {
  MSG_LIMITS, UNTITLED, parseShareHash, shareUrl, type BoardInfoResponse, type Peer, type Role,
} from "../shared/protocol";
import { Editor } from "./editor";
import { exportJson, exportPng } from "./files";
import { EXPIRY_NOTICE } from "./home";
import { cleanNickname, joinedName, markJoined, rememberBoard, saveNickname, savedNickname, takeCreated } from "./recent";
import { btn, buildShell, buildToolbar, hideBanner, menu, popover, setStatus, showBanner } from "./shell";
import { BoardStore } from "./store";
import { sessionCid, SyncClient, type SyncInfo } from "./sync";
import { copyText, dialog, formatLocal, formatRemaining, formatShort, h, icon, mount, toast } from "./ui";

type Link = { boardId: string; key: string };

const EXPIRED_TEXT = "이 보드는 만료되었습니다. 만료된 보드는 서버에서 자동으로 정리됩니다.";
const DAY = 86_400_000;

export function bootBoard() {
  const link = parseShareHash(location.hash);
  if (!link) {
    fullScreenMessage("링크를 열 수 없습니다", "초대 링크가 올바르지 않습니다. 받은 링크 전체가 복사되었는지 확인하세요.");
    return;
  }
  window.addEventListener("hashchange", () => location.reload());
  // No expiry check from the id here: boards can be extended past it. The server decides.
  // This tab already joined (e.g. a reload, or the creator right after making the board).
  const name = joinedName(link.boardId);
  if (name) openBoard(link, name);
  else showJoin(link);
}

function fullScreenMessage(title: string, text: string) {
  mount(
    h(
      "div",
      { class: "fullmsg" },
      h("div", { class: "fullmsg-card" }, h("h1", {}, title), h("p", {}, text), h("a", { class: "btn btn-primary", href: "/" }, icon(Plus, 18), h("span", {}, "새 보드 만들기"))),
    ),
  );
}

function setDocTitle(title: string) {
  document.title = `${title || UNTITLED} — 화이트보드`;
}

// ---------------------------------------------------------------------------
// nickname screen

function showJoin(link: Link) {
  const eyebrow = h("p", { class: "eyebrow" }, "화이트보드에 초대받았습니다");
  const titleEl = h("h1", { class: "join-title" }, "보드 정보를 불러오는 중…");
  const metaEl = h("p", { class: "muted" }, "\u00a0");
  const roleNote = h("p", { class: "notice", hidden: true }, icon(Eye, 16), h("span", {}, "보기 전용 링크입니다. 보드를 볼 수만 있고 그리거나 쓸 수는 없습니다."));
  const nickIn = h("input", {
    id: "join-nickname", type: "text", maxlength: MSG_LIMITS.maxNameLen, autocomplete: "nickname", required: true,
    placeholder: "예: 김민준", value: savedNickname(),
  });
  const errEl = h("p", { class: "form-error", role: "alert", hidden: true });
  const enterB = h("button", { class: "btn btn-primary btn-lg", type: "submit" }, icon(LogIn, 18), h("span", {}, "입장하기"));
  const form = h(
    "form",
    { class: "fullmsg-card join-card", novalidate: true, "aria-labelledby": "join-title" },
    eyebrow,
    titleEl,
    metaEl,
    roleNote,
    h("label", { class: "field", for: "join-nickname" }, h("span", {}, "닉네임"), nickIn, h("span", { class: "muted small" }, "다른 참가자에게 이 이름으로 보입니다.")),
    errEl,
    enterB,
  );
  titleEl.id = "join-title";
  mount(h("div", { class: "fullmsg join" }, form));
  nickIn.focus();
  nickIn.select();

  let info: BoardInfoResponse | null = null;
  void (async () => {
    try {
      const r = await fetch(`/api/boards/${link.boardId}/info`, { headers: { Authorization: `Bearer ${link.key}` }, cache: "no-store" });
      if (r.status === 403) return fullScreenMessage("링크를 열 수 없습니다", "초대 링크가 올바르지 않습니다. 받은 링크 전체가 복사되었는지 확인하세요.");
      if (r.status === 404) return fullScreenMessage("보드를 찾을 수 없습니다", "보드가 없거나 이미 정리되었습니다.");
      if (r.status === 410) return fullScreenMessage("만료된 보드", EXPIRED_TEXT);
      if (!r.ok) {
        // rate limit / paused: let them try; the board shows the reason after joining
        titleEl.textContent = "공유 화이트보드";
        return;
      }
      info = (await r.json()) as BoardInfoResponse;
      titleEl.textContent = info.title || UNTITLED;
      setDocTitle(info.title);
      metaEl.textContent = `${info.online ? `지금 ${info.online}명 참여 중 · ` : ""}만료 ${formatShort(info.expiresAt)}`;
      roleNote.hidden = info.role !== "view";
    } catch {
      titleEl.textContent = "공유 화이트보드";
    }
  })();

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = cleanNickname(nickIn.value);
    if (!name) {
      errEl.hidden = false;
      errEl.textContent = "닉네임을 입력하세요.";
      nickIn.focus();
      return;
    }
    saveNickname(name);
    markJoined(link.boardId, name);
    openBoard(link, name, info?.title, info?.expiresAt);
  });
}

// ---------------------------------------------------------------------------
// board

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

function openBoard(link: Link, startName: string, knownTitle?: string, knownExpiry?: number) {
  /** NaN until the server says (a reload skips the nickname screen's lookup). */
  let expiresAt = knownExpiry ?? NaN;
  let myName = startName;
  let title = knownTitle ?? "";
  const showInvite = takeCreated(link.boardId);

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

  const exportBoth = [
    btn("PNG 내보내기", ImageDown, () => exportPng(store.view.values()).catch(() => toast("PNG를 만들지 못했습니다.", "error"))),
    btn("JSON 내보내기", FileJson, () => exportJson(store.view.values())),
  ];

  const titleEl = h("span", { class: "board-title" });
  const expiryEl = h("button", { class: "expiry-chip", type: "button", hidden: true });
  const roleEl = h("span", { class: "badge", hidden: true });
  shell.title.replaceChildren(titleEl, roleEl, expiryEl);
  const updateTitle = (t: string) => {
    title = t;
    titleEl.textContent = t || UNTITLED;
    titleEl.title = t || UNTITLED;
    setDocTitle(t);
  };
  updateTitle(title);
  let cutoffTimer = 0;
  const updateExpiry = (at: number) => {
    if (!Number.isFinite(at)) return;
    const changed = at !== expiresAt || expiryEl.hidden;
    expiresAt = at;
    expiryEl.hidden = false;
    expiryEl.dataset.soon = String(at - Date.now() < DAY);
    expiryEl.replaceChildren(icon(Clock, 14), h("span", { class: "long" }, `만료 ${formatShort(at)}`), h("span", { class: "short" }, dday(at)));
    expiryEl.setAttribute("aria-label", `만료 ${formatLocal(at)}, 연장하기`);
    expiryEl.title = `${formatRemaining(at - Date.now())} · 눌러서 연장`;
    if (changed) {
      // exact client-side cut-off at the (possibly extended) expiry time
      clearTimeout(cutoffTimer);
      const until = at - Date.now();
      if (until < 2 ** 31 - 1) cutoffTimer = window.setTimeout(() => render({ ...(info ?? sync.info), state: "expired", editable: false }), Math.max(0, until) + 50);
    }
  };
  const canExtend = () => info?.state === "online" && info.role === "edit";
  const extend = () => {
    if (!canExtend()) return toast(info?.role === "view" ? "보기 전용 링크로는 연장할 수 없습니다." : "서버에 연결된 뒤 다시 시도하세요.", "error");
    if (!sync.extend()) toast("서버에 연결된 뒤 다시 시도하세요.", "error");
  };

  let info: SyncInfo | null = null;
  let wasEditable = false;
  /** Me first (with my current nickname), then the others. */
  const everyone = (i: SyncInfo): Peer[] => {
    const me = i.peers.find((p) => p.cid === cid) ?? i.you;
    return [...(me ? [me] : []), ...i.peers.filter((p) => p.cid !== cid)];
  };

  const render = (i: SyncInfo) => {
    info = i;
    roleEl.hidden = i.role !== "view";
    roleEl.replaceChildren(icon(Eye, 14), h("span", {}, "보기 전용"));
    updateExpiry(i.expiresAt);
    const soon = i.state === "online" && i.role === "edit" && expiresAt - Date.now() < DAY;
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
        if (unsaved) setStatus(shell.status, "busy", `저장 중… (${unsaved})`, "변경 사항을 서버에 저장하고 있습니다.");
        else setStatus(shell.status, "ok", "저장됨", i.lastSavedAt ? `마지막 저장 ${new Date(i.lastSavedAt).toLocaleTimeString("ko-KR")}` : "모든 변경 사항이 서버에 저장되었습니다.");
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
    const notSaved = unsaved ? ` 서버에 저장되지 못한 변경 ${unsaved}개가 이 화면에만 남아 있습니다.` : "";
    if (i.state === "expired") {
      sync.stop();
      if (!everWelcomed && !store.view.size) {
        fullScreenMessage("만료된 보드", EXPIRED_TEXT);
        return;
      }
      showBanner(shell.banner, "error", `${EXPIRED_TEXT}${notSaved} 화면의 내용은 파일로 내보낼 수 있습니다.`, ...exportBoth);
    } else if (i.state === "denied" || i.state === "notfound") {
      if (!everWelcomed) {
        fullScreenMessage("링크를 열 수 없습니다", i.state === "denied" ? "링크가 올바르지 않거나 권한이 없습니다." : "보드를 찾을 수 없습니다. 이미 정리되었을 수 있습니다.");
        return;
      }
      showBanner(shell.banner, "error", `이 보드에 더 이상 접근할 수 없습니다.${notSaved}`, ...exportBoth);
    } else if (i.state === "limited") {
      const why =
        i.reason === "join_paused"
          ? "지금은 이용자가 많아 새로 들어오는 것을 잠시 멈췄습니다."
          : "서비스 사용량 한도에 도달해 공동 편집 연결이 종료되었습니다.";
      const saved = notSaved || (everWelcomed ? " 지금까지의 변경은 모두 서버에 저장되었습니다." : "");
      showBanner(shell.banner, "warn", `${why}${saved}`, ...exportBoth, btn("다시 시도", RefreshCw, () => sync.retryNow()));
      if (!everWelcomed && !snapshotMode && i.reason === "join_paused") void loadSnapshot();
    } else if (i.state === "error") {
      showBanner(shell.banner, "error", "연결 중 오류가 발생했습니다.", ...exportBoth, btn("다시 시도", RefreshCw, () => sync.retryNow()));
    } else if (i.state === "online" && !i.editable && i.role === "edit") {
      const why = i.reason === "board_cap" ? "이 보드의 이번 달 사용량 한도에 도달해 편집이 멈췄습니다." : "서비스 사용량 한도에 가까워 새 편집을 잠시 멈췄습니다.";
      showBanner(shell.banner, "warn", `${why}${notSaved || " 지금까지의 변경은 모두 저장되었습니다."} 보기·내보내기는 계속 가능합니다.`, ...exportBoth);
    } else if (i.state === "reconnecting" && unsaved) {
      showBanner(shell.banner, "warn", `연결이 끊겼습니다. 저장되지 않은 변경 ${unsaved}개는 연결이 복구되면 자동으로 다시 보냅니다.`, exportBoth[1]!);
    } else if (soon) {
      showBanner(shell.banner, "info", `이 보드는 ${formatRemaining(expiresAt - Date.now()).replace(/ 남음$/, "")} 뒤 만료됩니다. 계속 쓰려면 연장하세요.`, btn("7일 연장", CalendarPlus, extend));
    } else {
      hideBanner(shell.banner);
    }

    // participants
    const all = everyone(i);
    shell.peers.replaceChildren(
      ...all.slice(0, 5).map((p) => h("span", { class: "avatar", style: `--c:${p.color}`, "aria-hidden": "true" }, initial(p.name))),
      h("span", { class: "peer-count" }, icon(Users, 16), h("span", {}, String(Math.max(all.length, 1)))),
    );
    shell.peers.title = `참가자 ${all.length}명`;
    shell.peers.setAttribute("aria-label", `참가자 ${all.length}명 보기`);
    refresh();
  };

  popover(
    expiryEl,
    "dialog",
    (close) => {
      const extendB = h("button", { class: "btn btn-primary", type: "button" }, icon(CalendarPlus, 16), h("span", {}, "7일 연장하기"));
      extendB.addEventListener("click", () => {
        close();
        extend();
      });
      return [
        h("div", { class: "pop-head" }, "만료"),
        h(
          "div",
          { class: "expiry-pop" },
          h("strong", {}, formatLocal(expiresAt)),
          h("span", { class: "muted" }, formatRemaining(expiresAt - Date.now())),
          ...(canExtend()
            ? [extendB, h("p", { class: "muted small" }, `누르면 지금부터 7일 뒤(${formatShort(Date.now() + 7 * DAY)})로 바뀌고 모든 참가자에게 적용됩니다.`)]
            : [h("p", { class: "muted small" }, info?.role === "view" ? "보기 전용 링크로는 연장할 수 없습니다." : "서버에 연결되면 연장할 수 있습니다.")]),
          h("p", { class: "muted small" }, "만료된 보드는 서버에서 자동으로 정리됩니다."),
        ),
      ];
    },
    "만료와 연장",
  );

  popover(
    shell.peers,
    "dialog",
    () => {
      const all = info ? everyone(info) : [];
      return [
        h("div", { class: "pop-head" }, `지금 참여 중 ${all.length}명`),
        h(
          "ul",
          { class: "peer-list" },
          ...all.map((p) =>
            h(
              "li",
              {},
              h("span", { class: "avatar", style: `--c:${p.color}`, "aria-hidden": "true" }, initial(p.name)),
              h("span", { class: "peer-name" }, p.name),
              p.cid === cid ? h("span", { class: "muted small" }, "나") : null,
              p.role === "view" ? h("span", { class: "muted small" }, "보기") : null,
            ),
          ),
        ),
      ];
    },
    "참가자",
  );

  const sync: SyncClient = new SyncClient(link.boardId, link.key, store, cid, () => myName, {
    info: render,
    welcome: (w, first) => {
      everWelcomed = true;
      snapshotMode = false;
      updateTitle(w.title);
      void rememberBoard({ boardId: link.boardId, key: link.key, role: w.role, title: w.title, expiresAt: w.expiresAt });
      if (first) {
        editor.setReadOnly(!w.editable);
        wasEditable = w.editable;
        editor.setTool(w.editable ? "pen" : "hand");
        if (store.view.size) editor.fitContent(1);
        if (showInvite) openInvite(link, title, w.role, w.viewKey ?? null, w.expiresAt, true);
      }
    },
    peers: (peers, self) => editor.setPeers(peers, self),
    cursor: (c, x, y) => editor.remoteCursor(c, x, y),
    draft: (c, id, color, width, pts, reset) => editor.remoteDraft(c, id, color, width, pts, reset),
    draftEnd: (id) => editor.remoteDraftEnd(id),
    extended: (at, by) => {
      void rememberBoard({ boardId: link.boardId, key: link.key, role: info?.role ?? "edit", title, expiresAt: at });
      const who = by === cid ? null : (info?.peers.find((p) => p.cid === by)?.name ?? "다른 참가자");
      toast(`${who ? `${who}님이 ` : ""}만료를 ${formatShort(at)}(으)로 연장했습니다.`, "ok", 5000);
    },
    rejected: (code) => {
      const m: Record<string, string> = {
        forbidden: "보기 전용 링크에서는 편집할 수 없습니다.",
        invalid: "변경 사항을 저장할 수 없어 취소했습니다.",
        too_large: "보드 용량 한도를 넘어 마지막 변경을 취소했습니다.",
      };
      if (m[code]) toast(m[code]!, "error");
    },
  }, Number.isFinite(expiresAt) ? expiresAt : Infinity);

  async function loadSnapshot() {
    snapshotMode = true;
    try {
      const r = await fetch(`/api/boards/${link.boardId}`, { headers: { Authorization: `Bearer ${link.key}` }, cache: "no-store" });
      if (!r.ok) return;
      const snap = (await r.json()) as { title?: string; objects: BoardObject[]; seq: number };
      store.reset(snap.objects, snap.seq);
      if (snap.title !== undefined) updateTitle(snap.title);
      editor.fitContent(1);
      toast("저장된 내용을 읽기 전용으로 표시합니다.", "info", 5000);
    } catch {
      /* stay empty */
    }
  }

  updateExpiry(expiresAt);
  setInterval(() => info && info.state === "reconnecting" && render(info), 1000);
  // keep the time-left label and the "expires soon" banner current
  setInterval(() => info && info.state === "online" && render(info), 60_000);

  window.addEventListener("beforeunload", (e) => {
    if (store.pending.length) e.preventDefault();
  });

  const inviteB = btn("초대", UserPlus, () => openInvite(link, title, info?.role ?? null, info?.viewKey ?? null, expiresAt), "btn btn-primary");
  const exportB = h("button", { class: "icon-btn", type: "button", title: "내보내기", "aria-label": "내보내기" }, icon(Download, 20));
  const moreB = h("button", { class: "icon-btn", type: "button", title: "더 보기", "aria-label": "더 보기" }, icon(Ellipsis, 20));
  menu(exportB, exportItems(() => store.view.values()));
  menu(moreB, [
    {
      label: "닉네임 바꾸기",
      icon: UserPen,
      run: () =>
        askNickname(myName, (n) => {
          myName = n;
          saveNickname(n);
          markJoined(link.boardId, n);
          sync.rename(n);
        }),
    },
    { label: "만료 7일 연장", icon: CalendarPlus, run: extend },
    { label: "홈으로", icon: House, run: () => (location.href = "/") },
  ]);
  shell.actions.replaceChildren(inviteB, exportB, moreB);
  refresh();
  debugHook({ store, editor, sync });
  void sync.start();
}

/** Compact time left for small screens: "D-6", or hours on the last day. */
function dday(at: number) {
  const ms = at - Date.now();
  if (ms <= 0) return "만료";
  if (ms < 86_400_000) return `${Math.max(1, Math.floor(ms / 3_600_000))}시간`;
  return `D-${Math.floor(ms / 86_400_000)}`;
}

function initial(name: string) {
  return [...name.replace(/^익명\s*/, "")][0] ?? "?";
}

function askNickname(current: string, done: (n: string) => void) {
  const input = h("input", { class: "text-input", type: "text", maxlength: MSG_LIMITS.maxNameLen, value: current, "aria-label": "닉네임" });
  const errEl = h("p", { class: "form-error", role: "alert", hidden: true });
  const save = h("button", { class: "btn btn-primary", type: "submit" }, h("span", {}, "바꾸기"));
  const form = h("form", { class: "dialog-body", novalidate: true }, input, errEl, h("div", { class: "dialog-actions" }, save));
  const d = dialog("닉네임 바꾸기", form);
  document.body.append(d);
  d.addEventListener("close", () => d.remove());
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const n = cleanNickname(input.value);
    if (!n) {
      errEl.hidden = false;
      errEl.textContent = "닉네임을 입력하세요.";
      return;
    }
    done(n);
    d.close();
  });
  d.showModal();
  input.select();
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

function openInvite(link: Link, title: string, role: Role | null, viewKey: string | null, expiresAt: number, justCreated = false) {
  const body = h("div", { class: "dialog-body" });
  const d = dialog(justCreated ? "보드를 만들었습니다" : "조원 초대하기", body);
  document.body.append(d);
  d.addEventListener("close", () => d.remove());
  const canEdit = role !== "view";
  const mainUrl = shareUrl(location.origin, link.boardId, link.key);
  const viewUrl = canEdit ? (viewKey ? shareUrl(location.origin, link.boardId, viewKey) : null) : mainUrl;

  body.append(
    h(
      "p",
      {},
      canEdit
        ? "아래 링크를 조원들에게 보내세요. 링크를 받은 사람은 닉네임을 정하고 들어와 이 보드를 함께 편집할 수 있습니다."
        : "이 링크로 들어온 사람은 보드를 볼 수만 있습니다.",
    ),
  );
  if (canEdit) body.append(linkRow("초대 링크", mainUrl, "함께 그리고 쓸 수 있습니다"));
  if ("share" in navigator && canEdit) {
    const shareB = h("button", { class: "btn btn-primary", type: "button" }, icon(Share, 16), h("span", {}, "링크 보내기"));
    shareB.addEventListener("click", () => {
      navigator.share({ title: title || UNTITLED, text: `화이트보드 "${title || UNTITLED}"에 초대합니다.`, url: mainUrl }).catch(() => {});
    });
    body.append(h("div", { class: "dialog-actions" }, shareB));
  }
  if (viewUrl) {
    const row = linkRow("보기 전용 링크", viewUrl, "발표·선생님 확인용");
    body.append(canEdit ? h("details", { class: "more-links" }, h("summary", {}, "보기만 할 사람에게 줄 링크"), row) : row);
  }
  body.append(
    ...(Number.isFinite(expiresAt) ? [h("p", { class: "expiry" }, icon(Clock, 16), h("span", {}, `만료: ${formatLocal(expiresAt)} (${formatRemaining(expiresAt - Date.now())})`))] : []),
    h("p", { class: "muted small" }, `${EXPIRY_NOTICE} 링크를 가진 사람은 누구나 들어올 수 있으니 조원에게만 보내세요.`),
  );
  d.showModal();
}

// Test hook (development and preview builds only).
function debugHook(o: object) {
  if (import.meta.env.MODE !== "production") (window as unknown as { __wb: object }).__wb = o;
}
