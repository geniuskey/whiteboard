import { parseDocFile, randomId } from "../shared/doc";
import {
  BOARD_ID_RE,
  CLOSE,
  KEY_PROTOCOL_PREFIX,
  KEY_RE,
  MSG_LIMITS,
  PROTOCOL,
  boardExpiry,
  cleanText,
  encodeExpiry,
  type BoardInfoResponse,
  type CreateBoardResponse,
  type Level,
  type StatusResponse,
} from "../shared/protocol";
import { checkTicket, issueTicket, linkKey, roleForKey } from "./auth";
import type { BudgetConfig } from "./budget";
import { settings, type Env } from "./env";

export { BoardDO } from "./board";
export { BudgetDO } from "./budget";

// Only /api/* and /ws/* reach this Worker (assets.run_worker_first); every
// other path — the home page, the board page shell, JS, CSS — is served as a static
// asset without running the Worker.

const MAX_CREATE_BODY = 3_000_000;

const baseHeaders = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function json(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...baseHeaders, "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}
function err(status: number, code: string, message?: string) {
  return json({ error: code, message }, status);
}

function budget(env: Env) {
  return env.BUDGET.get(env.BUDGET.idFromName("global"));
}

function clientIp(req: Request): string {
  return req.headers.get("CF-Connecting-IP") ?? "unknown";
}

async function limited(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    const { success } = await rl.limit({ key });
    return !success;
  } catch {
    return false;
  }
}

function originAllowed(req: Request, env: Env): boolean {
  const origin = req.headers.get("Origin");
  if (!origin) return false;
  const self = new URL(req.url).origin;
  if (origin === self) return true;
  const extra = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return extra.includes(origin);
}

/** Reject a WebSocket with a close code the browser can read (HTTP status codes are invisible to it). */
function wsReject(code: number, reason: string): Response {
  const pair = new WebSocketPair();
  pair[1].accept();
  pair[1].close(code, reason);
  return new Response(null, { status: 101, webSocket: pair[0], headers: { "Sec-WebSocket-Protocol": PROTOCOL } });
}

let statusCache: { at: number; level: Level } | null = null;
async function currentLevel(env: Env): Promise<Level> {
  const now = Date.now();
  if (statusCache && now - statusCache.at < 15_000) return statusCache.level;
  const r = await budget(env).admit("status");
  statusCache = { at: now, level: r.level };
  return r.level;
}

function statusBody(level: Level): StatusResponse {
  return {
    level,
    canCreate: level < 1,
    canJoin: level < 2,
    message:
      level >= 4
        ? "공동 편집이 일시 중지되었습니다."
        : level >= 1
          ? "지금은 새 보드를 만들 수 없습니다. 잠시 후 다시 시도하세요."
          : undefined,
  };
}

async function verifyTurnstile(env: Env, token: unknown, ip: string): Promise<boolean> {
  const s = settings(env);
  if (!env.TURNSTILE_SECRET) return !s.turnstileRequired;
  if (typeof token !== "string" || !token || token.length > 2048) return false;
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  form.append("remoteip", ip);
  form.append("idempotency_key", crypto.randomUUID());
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const out = (await r.json()) as { success?: boolean; action?: string };
    return out.success === true && (out.action === undefined || out.action === "" || out.action === "share");
  } catch {
    return false;
  }
}

async function createBoard(req: Request, env: Env): Promise<Response> {
  if (!originAllowed(req, env)) return err(403, "origin");
  const ip = clientIp(req);
  if (await limited(env.CREATE_RL, `create:${ip}`)) return err(429, "rate", "요청이 너무 많습니다. 잠시 후 다시 시도하세요.");
  const len = Number(req.headers.get("Content-Length") ?? "0");
  if (len > MAX_CREATE_BODY) return err(413, "too_large", "보드가 너무 커서 공유할 수 없습니다.");

  let body: { title?: unknown; doc?: unknown; turnstileToken?: unknown };
  try {
    const text = await req.text();
    if (text.length > MAX_CREATE_BODY) return err(413, "too_large", "보드가 너무 커서 공유할 수 없습니다.");
    body = JSON.parse(text);
  } catch {
    return err(400, "bad_json");
  }
  // Starting content is optional (a new board is empty; a JSON backup can seed it).
  const parsed = body.doc === undefined ? { objects: [], dropped: 0 } : parseDocFile(body.doc);
  if (!parsed || parsed.dropped > 0) return err(400, "invalid_doc", "보드 형식이 올바르지 않습니다.");
  const title = cleanText(body.title, MSG_LIMITS.maxTitleLen);
  const s = settings(env);
  const bytes = parsed.objects.reduce((n, o) => n + JSON.stringify(o).length, 0);
  if (bytes > s.boardMaxBytes) return err(413, "too_large", "보드가 너무 커서 공유할 수 없습니다.");

  if (!(await verifyTurnstile(env, body.turnstileToken, ip))) return err(403, "turnstile", "봇 확인에 실패했습니다. 다시 시도하세요.");

  const admit = await budget(env).admit("create", bytes);
  statusCache = { at: Date.now(), level: admit.level };
  if (!admit.ok) return err(503, "limit", statusBody(admit.level).message ?? "지금은 새 보드를 만들 수 없습니다.");

  const createdAt = Date.now();
  const expiresAt = createdAt + s.ttlMs;
  const boardId = "1" + encodeExpiry(expiresAt) + randomId(22);
  const stub = env.BOARD.get(env.BOARD.idFromName(boardId));
  const r = await stub.init({ boardId, title, createdAt, expiresAt, objects: parsed.objects });
  if (!r.ok) return err(500, "init_failed");
  const [editKey, viewKey] = await Promise.all([
    linkKey(env.LINK_SECRET, "edit", boardId),
    linkKey(env.LINK_SECRET, "view", boardId),
  ]);
  const res: CreateBoardResponse = { boardId, editKey, viewKey, title, createdAt, expiresAt };
  return json(res, 201);
}

async function readBoard(req: Request, env: Env, boardId: string): Promise<Response> {
  const ip = clientIp(req);
  if (await limited(env.CONNECT_RL, `conn:${ip}`)) return err(429, "rate");
  const exp = boardExpiry(boardId);
  if (exp === null) return err(404, "not_found");
  if (Date.now() >= exp) return err(410, "expired");
  const key = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!KEY_RE.test(key) || !(await roleForKey(env.LINK_SECRET, boardId, key))) return err(403, "forbidden");
  const admit = await budget(env).admit("read");
  if (!admit.ok) return err(503, "limit", "공동 편집이 일시 중지되었습니다.");
  const snap = await env.BOARD.get(env.BOARD.idFromName(boardId)).snapshot();
  if (!snap.ok) return err(snap.error === "expired" ? 410 : 404, snap.error);
  return json(snap);
}

/**
 * Board title and head count for the nickname screen, so a bad or expired link
 * fails before the student types a name. No board content. Not admitted by the
 * budget (the join that follows is); refused only when collaboration is off.
 */
async function boardInfo(req: Request, env: Env, boardId: string): Promise<Response> {
  const ip = clientIp(req);
  if (await limited(env.CONNECT_RL, `conn:${ip}`)) return err(429, "rate");
  const exp = boardExpiry(boardId);
  if (exp === null) return err(404, "not_found");
  if (Date.now() >= exp) return err(410, "expired");
  const key = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const role = KEY_RE.test(key) ? await roleForKey(env.LINK_SECRET, boardId, key) : null;
  if (!role) return err(403, "forbidden");
  if ((await currentLevel(env)) >= 4) return err(503, "limit", "공동 편집이 일시 중지되었습니다.");
  const r = await env.BOARD.get(env.BOARD.idFromName(boardId)).info();
  if (!r.ok) return err(r.error === "expired" ? 410 : 404, r.error);
  const res: BoardInfoResponse = { title: r.title, role, createdAt: r.createdAt, expiresAt: r.expiresAt, online: r.online };
  return json(res);
}

async function connect(req: Request, env: Env, boardId: string): Promise<Response> {
  if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") return err(426, "upgrade_required");
  const protocols = (req.headers.get("Sec-WebSocket-Protocol") ?? "").split(",").map((p) => p.trim());
  if (!protocols.includes(PROTOCOL)) return err(400, "protocol");
  if (!originAllowed(req, env)) return wsReject(CLOSE.forbidden, "origin");

  const ip = clientIp(req);
  if (await limited(env.CONNECT_RL, `conn:${ip}`)) return wsReject(CLOSE.busy, "rate");

  const exp = boardExpiry(boardId);
  if (exp === null) return wsReject(CLOSE.notFound, "not_found");
  if (Date.now() >= exp) return wsReject(CLOSE.expired, "expired");

  const key = protocols.find((p) => p.startsWith(KEY_PROTOCOL_PREFIX))?.slice(KEY_PROTOCOL_PREFIX.length) ?? "";
  if (!KEY_RE.test(key)) return wsReject(CLOSE.forbidden, "forbidden");
  const role = await roleForKey(env.LINK_SECRET, boardId, key);
  if (!role) return wsReject(CLOSE.forbidden, "forbidden");

  // A participant who was admitted recently may come back while new joins are paused.
  const ticket = protocols.find((p) => p.startsWith("t."))?.slice(2) ?? "";
  const rejoin = ticket ? await checkTicket(env.LINK_SECRET, boardId, ticket) : false;
  const admit = await budget(env).admit(rejoin ? "rejoin" : "join");
  statusCache = { at: Date.now(), level: admit.level };
  if (!admit.ok) return wsReject(CLOSE.limit, admit.level >= 4 ? "collab_off" : "join_paused");

  const headers = new Headers();
  // Forward only what the WebSocket handshake needs; internal X-WB-* headers are set here, never taken from the client.
  for (const h of ["Upgrade", "Connection", "Sec-WebSocket-Key", "Sec-WebSocket-Version", "Sec-WebSocket-Extensions", "Origin", "User-Agent"]) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }
  headers.set("X-WB-Role", role);
  headers.set("X-WB-Level", String(admit.level));
  headers.set("X-WB-Ticket", await issueTicket(env.LINK_SECRET, boardId));
  if (role === "edit") headers.set("X-WB-ViewKey", await linkKey(env.LINK_SECRET, "view", boardId));
  const stub = env.BOARD.get(env.BOARD.idFromName(boardId));
  return stub.fetch(new Request(req.url, { method: "GET", headers }));
}

function adminAuthorized(req: Request, env: Env): boolean {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 16 || token.length !== env.ADMIN_TOKEN.length) return false;
  const enc = new TextEncoder();
  return crypto.subtle.timingSafeEqual(enc.encode(token), enc.encode(env.ADMIN_TOKEN));
}

async function admin(req: Request, env: Env, path: string): Promise<Response> {
  if (!adminAuthorized(req, env)) return err(401, "unauthorized");
  const b = budget(env);
  if (path === "/api/admin/usage" && req.method === "GET") return json(await b.status());
  if (path === "/api/admin/config" && req.method === "POST") {
    let patch: Partial<BudgetConfig> & { clear?: boolean };
    try {
      patch = (await req.json()) as typeof patch;
    } catch {
      return err(400, "bad_json");
    }
    try {
      statusCache = null;
      return json(await b.setConfig(patch));
    } catch (e) {
      return err(400, "invalid", String(e instanceof Error ? e.message : e));
    }
  }
  if (path === "/api/admin/reset-usage" && req.method === "POST") return json(await b.resetUsage());
  const m = path.match(/^\/api\/admin\/boards\/([^/]+)$/);
  if (m && req.method === "GET" && BOARD_ID_RE.test(m[1]!)) {
    return json(await env.BOARD.get(env.BOARD.idFromName(m[1]!)).inspect());
  }
  return err(404, "not_found");
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    if (!env.LINK_SECRET || env.LINK_SECRET.length < 32) return err(500, "misconfigured");
    try {
      if (path === "/api/boards" && req.method === "POST") return await createBoard(req, env);
      if (path === "/api/status" && req.method === "GET") return json(statusBody(await currentLevel(env)));
      let m = path.match(/^\/api\/boards\/([^/]+)$/);
      if (m && req.method === "GET") {
        const id = m[1]!;
        return BOARD_ID_RE.test(id) ? await readBoard(req, env, id) : err(404, "not_found");
      }
      m = path.match(/^\/api\/boards\/([^/]+)\/info$/);
      if (m && req.method === "GET") {
        const id = m[1]!;
        return BOARD_ID_RE.test(id) ? await boardInfo(req, env, id) : err(404, "not_found");
      }
      m = path.match(/^\/ws\/([^/]+)$/);
      if (m) {
        const id = m[1]!;
        if (!BOARD_ID_RE.test(id)) return req.headers.get("Upgrade") ? wsReject(CLOSE.notFound, "not_found") : err(404, "not_found");
        return await connect(req, env, id);
      }
      if (path.startsWith("/api/admin/")) return await admin(req, env, path);
      if (path.startsWith("/api/") || path.startsWith("/ws/")) return err(404, "not_found");
      return env.ASSETS.fetch(req);
    } catch (e) {
      // No request bodies, URLs with keys or board content in logs.
      console.error("unhandled", path.startsWith("/ws/") ? "/ws/*" : path, String(e instanceof Error ? e.message : e).slice(0, 200));
      return err(500, "internal");
    }
  },
} satisfies ExportedHandler<Env>;
