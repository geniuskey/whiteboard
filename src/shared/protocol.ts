import type { BoardObject, Op } from "./doc";

export const PROTOCOL = "wb1";
/** Prefix of the WebSocket subprotocol entry that carries the link key. */
export const KEY_PROTOCOL_PREFIX = "k.";

export const SHARE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type Role = "edit" | "view";

/**
 * Collaboration level, decided by the budget coordinator.
 *  0 normal · 1 no new shared boards · 2 no new collaboration connections
 *  3 no new edits on open sessions · 4 collaboration off (connections closed)
 */
export type Level = 0 | 1 | 2 | 3 | 4;

export interface Peer {
  cid: string;
  name: string;
  color: string;
  role: Role;
}

// ---- client → server ----
export type ClientMsg =
  | { t: "hello"; cid: string; name: string; lastSeq: number }
  | { t: "op"; op: Op }
  | { t: "draft"; id: string; color: string; width: number; pts: number[]; reset?: boolean }
  | { t: "draftEnd"; id: string }
  | { t: "cur"; x: number; y: number }
  | { t: "name"; name: string }
  /** Editors only: move the expiry to now + TTL (7 days). */
  | { t: "extend" };

// ---- server → client ----
export interface WelcomeMsg {
  t: "welcome";
  role: Role;
  boardId: string;
  title: string;
  createdAt: number;
  expiresAt: number;
  level: Level;
  editable: boolean;
  you: Peer;
  peers: Peer[];
  viewKey?: string;
  /** Lets this participant reconnect while new joins are paused. */
  ticket?: string;
  seq: number;
  /** Full state when the client is too far behind (or new). */
  objects?: BoardObject[];
  /** Missing ops when the client can catch up incrementally. */
  ops?: SeqOp[];
}
export interface SeqOp {
  seq: number;
  by: string;
  op: Op;
}
export type ServerMsg =
  | WelcomeMsg
  | ({ t: "op" } & SeqOp)
  | { t: "ack"; opId: string; seq: number }
  | { t: "nack"; opId: string; code: NackCode; msg?: string }
  | { t: "peers"; peers: Peer[] }
  | { t: "cur"; cid: string; x: number; y: number }
  | { t: "draft"; cid: string; id: string; color: string; width: number; pts: number[]; reset?: boolean }
  | { t: "draftEnd"; cid: string; id: string }
  | { t: "mode"; level: Level; editable: boolean; reason?: string }
  /** The board's expiry changed (someone extended it). `by` is their cid. */
  | { t: "expiry"; expiresAt: number; by: string }
  | { t: "err"; code: string; msg?: string };

export type NackCode = "forbidden" | "invalid" | "too_large" | "limit" | "rate" | "expired";

/** WebSocket close codes used by the server. Codes ≥ 4400 must not auto-retry. */
export const CLOSE = {
  expired: 4410,
  forbidden: 4403,
  notFound: 4404,
  limit: 4429,
  rate: 4430, // retry later with long backoff
  busy: 4503, // board full or rate-limited connect: retry with backoff
  protocol: 4400,
} as const;

// ---- link / board id format ----
// boardId = "1" + first expiresAt(ms, base36, 8 chars) + 22 random base64url chars.
// Boards can be extended, so the time in the id is only the original expiry: the
// board object's stored expiry is what counts. Never reject a link by the id's time.
export const BOARD_ID_RE = /^1[0-9a-z]{8}[A-Za-z0-9_-]{22}$/;
export const KEY_RE = /^[A-Za-z0-9_-]{32}$/;

/** The expiry the board was created with (it may have been extended since). */
export function boardExpiry(boardId: string): number | null {
  if (!BOARD_ID_RE.test(boardId)) return null;
  const n = parseInt(boardId.slice(1, 9), 36);
  return Number.isFinite(n) ? n : null;
}

export function encodeExpiry(ms: number): string {
  return ms.toString(36).padStart(8, "0");
}

/** Share link fragment: "#<boardId>.<key>". The fragment is never sent to the server. */
export function parseShareHash(hash: string): { boardId: string; key: string } | null {
  const h = hash.replace(/^#/, "");
  const [boardId, key, ...rest] = h.split(".");
  if (rest.length || !boardId || !key) return null;
  if (!BOARD_ID_RE.test(boardId) || !KEY_RE.test(key)) return null;
  return { boardId, key };
}

export function shareUrl(origin: string, boardId: string, key: string): string {
  return `${origin}/s/#${boardId}.${key}`;
}

export interface CreateBoardRequest {
  /** Board name, e.g. "3조 과학 탐구". Empty → untitled. */
  title?: string;
  /** Optional starting content (a JSON backup). */
  doc?: unknown;
  turnstileToken: string;
}

export interface CreateBoardResponse {
  boardId: string;
  editKey: string;
  viewKey: string;
  title: string;
  createdAt: number;
  expiresAt: number;
}

/** GET /api/boards/:id/info — shown on the nickname screen before joining. */
export interface BoardInfoResponse {
  title: string;
  role: Role;
  createdAt: number;
  expiresAt: number;
  /** Participants connected right now. */
  online: number;
}

export interface StatusResponse {
  level: Level;
  canCreate: boolean;
  canJoin: boolean;
  message?: string;
}

export const MSG_LIMITS = {
  maxMessageBytes: 256 * 1024,
  maxDraftPts: 400,
  maxNameLen: 24,
  maxTitleLen: 40,
} as const;

/** Plain one-line text (nickname, board title): no control characters, trimmed, length-capped. */
export function cleanText(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  return [...v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()].slice(0, max).join("").trim();
}

export const UNTITLED = "제목 없는 보드";
