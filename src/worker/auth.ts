import type { Role } from "../shared/protocol";

const enc = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

function hmacKey(secret: string): Promise<CryptoKey> {
  let k = keyCache.get(secret);
  if (!k) {
    k = crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    keyCache.set(secret, k);
  }
  return k;
}

function b64url(buf: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function mac(secret: string, message: string, len = 32): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(message));
  return b64url(sig).slice(0, len);
}

export function linkKey(secret: string, role: Role, boardId: string): Promise<string> {
  return mac(secret, `${role}:${boardId}`);
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const ea = enc.encode(a), eb = enc.encode(b);
  return crypto.subtle.timingSafeEqual(ea, eb);
}

/** Which role (if any) the key grants for this board. */
export async function roleForKey(secret: string, boardId: string, key: string): Promise<Role | null> {
  const [edit, view] = await Promise.all([linkKey(secret, "edit", boardId), linkKey(secret, "view", boardId)]);
  if (safeEqual(key, edit)) return "edit";
  if (safeEqual(key, view)) return "view";
  return null;
}

// Reconnect ticket: lets a participant who was already admitted come back after a
// network drop while new joins are paused. Bound to the board, valid for 3 hours.
const TICKET_TTL_MS = 3 * 3600 * 1000;

export async function issueTicket(secret: string, boardId: string, now = Date.now()): Promise<string> {
  const t = now.toString(36);
  return `${t}.${await mac(secret, `ticket:${boardId}:${t}`, 22)}`;
}

export async function checkTicket(secret: string, boardId: string, ticket: string, now = Date.now()): Promise<boolean> {
  const [t, sig] = ticket.split(".");
  if (!t || !sig || !/^[0-9a-z]{1,12}$/.test(t)) return false;
  const issued = parseInt(t, 36);
  if (!(issued <= now + 60_000 && now - issued < TICKET_TTL_MS)) return false;
  return safeEqual(sig, await mac(secret, `ticket:${boardId}:${t}`, 22));
}
