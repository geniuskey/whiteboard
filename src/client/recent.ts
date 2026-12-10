// What this browser remembers: the nickname, and the boards it created or joined.
// Nothing here is sent to the server except the nickname (in the WebSocket hello).
import { MSG_LIMITS, cleanText, type Role } from "../shared/protocol";
import { idb } from "./idb";

export interface RecentBoard {
  boardId: string;
  /** The link key this browser opened the board with (edit wins over view). */
  key: string;
  role: Role;
  title: string;
  expiresAt: number;
  lastOpenedAt: number;
  /** Created in this browser. */
  mine?: boolean;
}

const RECENT_KEY = "recent";
const LEGACY_SHARES_KEY = "shares";
const MAX_RECENT = 50;

/**
 * Another member may have extended a board after this browser last saw it, so an
 * entry stays listed (marked "may have expired") for a while after its known expiry.
 */
export const STALE_KEEP_MS = 30 * 86_400_000;

/** Recent boards, most recently opened first. */
export async function loadRecent(): Promise<RecentBoard[]> {
  let list = (await idb.get<RecentBoard[]>(RECENT_KEY)) ?? [];
  // Shares created by the earlier "personal board → share" version.
  const legacy = await idb.get<{ boardId: string; editKey: string; createdAt: number; expiresAt: number }[]>(LEGACY_SHARES_KEY);
  if (legacy) {
    for (const s of legacy) {
      if (!list.some((r) => r.boardId === s.boardId)) {
        list.push({ boardId: s.boardId, key: s.editKey, role: "edit", title: "", expiresAt: s.expiresAt, lastOpenedAt: s.createdAt, mine: true });
      }
    }
    await idb.set(RECENT_KEY, list);
    await idb.del(LEGACY_SHARES_KEY);
  }
  const now = Date.now();
  list = list.filter((r) => r.expiresAt + STALE_KEEP_MS > now);
  return list.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
}

export async function rememberBoard(rec: Omit<RecentBoard, "lastOpenedAt">): Promise<void> {
  try {
    const now = Date.now();
    const list = ((await idb.get<RecentBoard[]>(RECENT_KEY)) ?? []).filter((r) => r.expiresAt + STALE_KEEP_MS > now);
    const prev = list.find((r) => r.boardId === rec.boardId);
    const next: RecentBoard = { ...prev, ...rec, lastOpenedAt: now, mine: rec.mine || prev?.mine };
    // Opening the view link later must not lose the edit link this browser already has.
    if (prev?.role === "edit" && rec.role === "view") {
      next.key = prev.key;
      next.role = "edit";
    }
    if (!next.title && prev?.title) next.title = prev.title;
    const rest = list.filter((r) => r.boardId !== rec.boardId);
    await idb.set(RECENT_KEY, [next, ...rest].slice(0, MAX_RECENT));
  } catch {
    /* the list is a convenience; the link still works */
  }
}

export async function forgetBoard(boardId: string): Promise<void> {
  const list = (await idb.get<RecentBoard[]>(RECENT_KEY)) ?? [];
  await idb.set(RECENT_KEY, list.filter((r) => r.boardId !== boardId));
}

// ---------------------------------------------------------------------------
// nickname

const NAME_KEY = "wb:name";

/** The last nickname typed in this browser ("" if none). */
export function savedNickname(): string {
  try {
    const n = localStorage.getItem(NAME_KEY) ?? "";
    // The earlier version generated "익명 <동물>" automatically; that was never typed by the user.
    return /^익명 \S+$/.test(n) ? "" : cleanNickname(n);
  } catch {
    return "";
  }
}

export function saveNickname(n: string) {
  try {
    localStorage.setItem(NAME_KEY, n);
  } catch {
    /* ignore */
  }
}

export function cleanNickname(v: string): string {
  return cleanText(v, MSG_LIMITS.maxNameLen);
}

// ---------------------------------------------------------------------------
// per-tab session: the nickname this tab joined a board with

function tabKey(boardId: string) {
  return `wb:joined:${boardId}`;
}

/** Nickname this tab already joined the board with (reloads skip the nickname screen). */
export function joinedName(boardId: string): string | null {
  try {
    return sessionStorage.getItem(tabKey(boardId));
  } catch {
    return null;
  }
}

export function markJoined(boardId: string, name: string) {
  try {
    sessionStorage.setItem(tabKey(boardId), name);
  } catch {
    /* ignore */
  }
}

/** The board was just created in this tab: open the invite dialog once. */
export function markCreated(boardId: string) {
  try {
    sessionStorage.setItem(`wb:created:${boardId}`, "1");
  } catch {
    /* ignore */
  }
}
export function takeCreated(boardId: string): boolean {
  try {
    const k = `wb:created:${boardId}`;
    const v = sessionStorage.getItem(k);
    sessionStorage.removeItem(k);
    return v === "1";
  } catch {
    return false;
  }
}
