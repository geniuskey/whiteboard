// Home: make a new board (name + nickname) and reopen boards from this browser.
import { Clock, FileJson, FileUp, Plus, Trash2, Users, X } from "lucide";
import type { BoardObject } from "../shared/doc";
import { MSG_LIMITS, UNTITLED, shareUrl, type CreateBoardRequest, type CreateBoardResponse } from "../shared/protocol";
import { exportJson, pickJson } from "./files";
import { idb } from "./idb";
import { cleanNickname, forgetBoard, loadRecent, markCreated, markJoined, rememberBoard, saveNickname, savedNickname, type RecentBoard } from "./recent";
import { TURNSTILE_SITE_KEY, loadTurnstile } from "./turnstile";
import { formatRemaining, h, icon, mount, toast } from "./ui";

export const EXPIRY_NOTICE = "보드는 만든 뒤 7일 동안 열 수 있고, 그 뒤 서버에서 자동으로 정리됩니다.";

/** Drawing kept in this browser by the earlier "personal board" version of the app. */
const LEGACY_PERSONAL_KEY = "board:personal";

export function bootHome() {
  let seed: { objects: BoardObject[]; label: string } | null = null;
  let token = "";
  let widgetId: string | null = null;
  let submitWhenReady = false;
  let busy = false;

  const titleIn = h("input", {
    id: "board-title", name: "title", type: "text", maxlength: MSG_LIMITS.maxTitleLen, autocomplete: "off",
    placeholder: "예: 3조 과학 탐구 발표",
  });
  const nickIn = h("input", {
    id: "nickname", name: "nickname", type: "text", maxlength: MSG_LIMITS.maxNameLen, autocomplete: "nickname", required: true,
    placeholder: "조원들에게 보일 이름", value: savedNickname(),
  });
  const seedEl = h("div", { class: "seed", hidden: true });
  const tsHost = h("div", { class: "turnstile" });
  const errEl = h("p", { class: "form-error", role: "alert", hidden: true });
  const submitLabel = h("span", {}, "보드 만들기");
  const submitB = h("button", { class: "btn btn-primary btn-lg", type: "submit" }, icon(Plus, 18), submitLabel);
  const fileB = h("button", { class: "link-btn", type: "button" }, icon(FileUp, 16), h("span", {}, "JSON 백업 파일로 시작하기"));

  const form = h(
    "form",
    { class: "card create-form", novalidate: true, "aria-labelledby": "create-h" },
    h("h2", { id: "create-h" }, "새 보드 만들기"),
    h("label", { class: "field", for: "board-title" }, h("span", {}, "보드 이름 ", h("span", { class: "muted" }, "(선택)")), titleIn),
    h("label", { class: "field", for: "nickname" }, h("span", {}, "내 닉네임"), nickIn),
    seedEl,
    tsHost,
    errEl,
    submitB,
    fileB,
    h("p", { class: "notice" }, icon(Clock, 16), h("span", {}, EXPIRY_NOTICE)),
    h("p", { class: "muted small" }, "링크를 가진 사람은 누구나 들어올 수 있습니다. 개인정보나 민감한 내용은 올리지 마세요."),
  );

  const recentList = h("ul", { class: "recent-list" });
  const recent = h("section", { class: "card recent", "aria-labelledby": "recent-h", hidden: true }, h("h2", { id: "recent-h" }, "최근 보드"), recentList);
  const legacy = h("section", { class: "card legacy", hidden: true });

  const root = h(
    "div",
    { class: "home" },
    h("header", { class: "home-top" }, h("a", { class: "brand", href: "/" }, "화이트보드")),
    h(
      "main",
      { class: "home-main" },
      h(
        "section",
        { class: "hero" },
        h("h1", {}, "조별 과제, 한 보드에서 함께"),
        h("p", { class: "lead" }, "보드를 만들고 링크를 조원들에게 보내세요. 링크를 받은 사람만 닉네임을 정하고 들어와 실시간으로 함께 그리고 씁니다. 회원가입은 필요 없습니다."),
        h(
          "ol",
          { class: "steps" },
          h("li", {}, h("strong", {}, "보드 만들기"), h("span", {}, "보드 이름과 내 닉네임만 정하면 끝")),
          h("li", {}, h("strong", {}, "링크 보내기"), h("span", {}, "단톡방에 초대 링크를 붙여 넣기")),
          h("li", {}, h("strong", {}, "함께 편집"), h("span", {}, "누가 어디를 그리는지 실시간으로 보기")),
        ),
      ),
      h("div", { class: "home-col" }, form, recent, legacy),
    ),
  );
  mount(root);
  if (!nickIn.value) nickIn.focus();
  else titleIn.focus();

  const showErr = (m: string) => {
    errEl.hidden = false;
    errEl.textContent = m;
  };
  const setSeed = (s: typeof seed) => {
    seed = s;
    seedEl.hidden = !s;
    if (!s) return seedEl.replaceChildren();
    const clear = h("button", { class: "icon-btn", type: "button", title: "시작 내용 지우기", "aria-label": "시작 내용 지우기" }, icon(X, 16));
    clear.addEventListener("click", () => setSeed(null));
    seedEl.replaceChildren(icon(FileJson, 16), h("span", {}, `시작 내용: ${s.label} (${s.objects.length}개 객체)`), clear);
  };

  fileB.addEventListener("click", async () => {
    const r = await pickJson();
    if (r === null) return;
    if (r === "invalid") return toast("화이트보드 JSON 파일이 아닙니다.", "error");
    setSeed({ objects: r.objects, label: "JSON 파일" });
    if (r.dropped) toast(`형식이 맞지 않는 객체 ${r.dropped}개는 제외했습니다.`, "info");
  });

  // Bot check: rendered right away so it is usually done before the form is filled in.
  loadTurnstile()
    .then(() => {
      widgetId = window.turnstile!.render(tsHost, {
        sitekey: TURNSTILE_SITE_KEY,
        action: "share",
        language: "ko",
        callback: (t: string) => {
          token = t;
          if (submitWhenReady) {
            submitWhenReady = false;
            form.requestSubmit();
          }
        },
        "expired-callback": () => {
          token = "";
        },
        "error-callback": () => {
          showErr("자동 가입 방지 확인을 불러오지 못했습니다. 잠시 후 새로고침해 보세요.");
        },
      });
    })
    .catch(() => showErr("자동 가입 방지 확인을 불러오지 못했습니다. 광고 차단 확장 프로그램이 막고 있을 수 있습니다."));

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;
    errEl.hidden = true;
    const nickname = cleanNickname(nickIn.value);
    if (!nickname) {
      showErr("닉네임을 입력하세요.");
      nickIn.focus();
      return;
    }
    if (!token) {
      submitWhenReady = true;
      submitLabel.textContent = "확인 중…";
      return;
    }
    busy = true;
    submitB.disabled = true;
    submitLabel.textContent = "만드는 중…";
    const title = titleIn.value.trim().slice(0, MSG_LIMITS.maxTitleLen);
    try {
      const req: CreateBoardRequest = { title, turnstileToken: token };
      if (seed) req.doc = { format: "whiteboard", version: 1, objects: seed.objects };
      const res = await fetch("/api/boards", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(req) });
      const out = (await res.json().catch(() => ({}))) as Partial<CreateBoardResponse> & { message?: string };
      if (!res.ok || !out.boardId || !out.editKey) throw new Error(out.message || "보드를 만들지 못했습니다. 잠시 후 다시 시도하세요.");
      saveNickname(nickname);
      markJoined(out.boardId, nickname);
      markCreated(out.boardId);
      await rememberBoard({ boardId: out.boardId, key: out.editKey, role: "edit", title: out.title ?? title, expiresAt: out.expiresAt!, mine: true });
      location.href = shareUrl(location.origin, out.boardId, out.editKey);
    } catch (err) {
      busy = false;
      submitB.disabled = false;
      submitLabel.textContent = "보드 만들기";
      showErr(err instanceof Error ? err.message : "보드를 만들지 못했습니다.");
      token = "";
      if (widgetId) window.turnstile?.reset(widgetId);
    }
  });

  void renderRecent(recent, recentList);
  void renderLegacy(legacy, (objects) => {
    setSeed({ objects, label: "이전에 이 브라우저에 그린 그림" });
    titleIn.focus();
    form.scrollIntoView({ behavior: "smooth", block: "start" });
  });
}

async function renderRecent(section: HTMLElement, list: HTMLElement) {
  let boards: RecentBoard[];
  try {
    boards = await loadRecent();
  } catch {
    return;
  }
  section.hidden = boards.length === 0;
  list.replaceChildren(
    ...boards.map((b) => {
      const meta = [b.mine ? "내가 만든 보드" : "참여한 보드", b.role === "view" ? "보기 전용" : null, `만료까지 ${formatRemaining(b.expiresAt - Date.now()).replace(/ 남음$/, "")}`]
        .filter(Boolean)
        .join(" · ");
      const rm = h("button", { class: "icon-btn", type: "button", title: "목록에서 지우기", "aria-label": `${b.title || UNTITLED} 목록에서 지우기` }, icon(Trash2, 16));
      const li = h(
        "li",
        {},
        h("a", { class: "recent-link", href: shareUrl(location.origin, b.boardId, b.key) }, icon(Users, 18), h("span", { class: "recent-text" }, h("strong", {}, b.title || UNTITLED), h("span", { class: "muted small" }, meta))),
        rm,
      );
      rm.addEventListener("click", async () => {
        await forgetBoard(b.boardId).catch(() => {});
        li.remove();
        if (!list.children.length) section.hidden = true;
        toast("목록에서 지웠습니다. 링크는 계속 유효합니다.", "info");
      });
      return li;
    }),
  );
}

async function renderLegacy(section: HTMLElement, useAsSeed: (objects: BoardObject[]) => void) {
  let rec: { objects: BoardObject[] } | undefined;
  try {
    rec = await idb.get<{ objects: BoardObject[] }>(LEGACY_PERSONAL_KEY);
  } catch {
    return;
  }
  if (!rec?.objects?.length) return;
  const objects = rec.objects;
  const useB = h("button", { class: "btn", type: "button" }, icon(Plus, 16), h("span", {}, "이 그림으로 새 보드 만들기"));
  const exportB = h("button", { class: "btn", type: "button" }, icon(FileJson, 16), h("span", {}, "JSON으로 내보내기"));
  const delB = h("button", { class: "btn", type: "button" }, icon(Trash2, 16), h("span", {}, "지우기"));
  useB.addEventListener("click", () => useAsSeed(objects));
  exportB.addEventListener("click", () => exportJson(objects));
  delB.addEventListener("click", async () => {
    if (!window.confirm("이 브라우저에 남아 있는 이전 그림을 지웁니다. 계속할까요?")) return;
    await idb.del(LEGACY_PERSONAL_KEY).catch(() => {});
    section.hidden = true;
  });
  section.replaceChildren(
    h("h2", {}, "이 브라우저에 남아 있는 그림"),
    h("p", { class: "muted" }, `이전 버전의 개인 보드에 그린 내용(${objects.length}개 객체)이 있습니다. 새 보드의 시작 내용으로 쓰거나 파일로 보관하세요.`),
    h("div", { class: "row-actions" }, useB, exportB, delB),
  );
  section.hidden = false;
}
