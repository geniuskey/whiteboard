import { DurableObject } from "cloudflare:workers";
import type { Level } from "../shared/protocol";
import { settings, type Env } from "./env";

/**
 * Singleton coordinator ("global") for the app's monthly collaboration budget.
 *
 * Cloudflare's own usage dashboards lag, so the app enforces its own ceiling.
 * Every new shared board and every collaboration connection is admitted here.
 * A Durable Object processes one call at a time, so concurrent requests can
 * never be admitted past the configured capacity.
 *
 * Board DOs report message counts in batches (≤ once a minute per active board),
 * never per message.
 */

export type Mode = "on" | "no-create" | "no-join" | "read-only" | "off";
const MODE_LEVEL: Record<Mode, Level> = { on: 0, "no-create": 1, "no-join": 2, "read-only": 3, off: 4 };

export interface BudgetConfig {
  mode: Mode;
  /** Estimated Durable Object requests the whiteboard may use per billing period. */
  monthlyDoRequests: number;
  /** Fractions of the budget at which each restriction starts. */
  createStopAt: number;
  joinStopAt: number;
  editStopAt: number;
  /** Total bytes of live shared boards; above this, no new boards. */
  maxStorageBytes: number;
}

export interface Usage {
  period: string;
  creates: number;
  createRejects: number;
  joins: number;
  rejoins: number;
  joinRejects: number;
  reads: number;
  readRejects: number;
  statusCalls: number;
  reports: number;
  msgs: number;
  bytesIn: number;
  expiredBoards: number;
  /** Estimated Durable Object requests (see estimate()). */
  estDoRequests: number;
  /** Estimated Worker requests on /api and /ws (static assets are free). */
  estWorkerRequests: number;
}

export type AdmitKind = "create" | "join" | "rejoin" | "read" | "status";

function emptyUsage(period: string): Usage {
  return {
    period, creates: 0, createRejects: 0, joins: 0, rejoins: 0, joinRejects: 0, reads: 0, readRejects: 0,
    statusCalls: 0, reports: 0, msgs: 0, bytesIn: 0, expiredBoards: 0, estDoRequests: 0, estWorkerRequests: 0,
  };
}

/** Billing period key (UTC date of the period start). */
export function periodKey(now: number, billingDay: number): string {
  const d = new Date(now);
  let y = d.getUTCFullYear(), m = d.getUTCMonth();
  if (d.getUTCDate() < billingDay) {
    m -= 1;
    if (m < 0) { m = 11; y -= 1; }
  }
  return `${y}-${String(m + 1).padStart(2, "0")}-${String(billingDay).padStart(2, "0")}`;
}

export class BudgetDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private config: BudgetConfig;
  private defaults: BudgetConfig;
  private overrides: Partial<BudgetConfig>;
  private usage: Usage;
  private storageBytes: number;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS usage (period TEXT PRIMARY KEY, data TEXT NOT NULL)`);
    const s = settings(env);
    this.defaults = {
      mode: "on",
      monthlyDoRequests: s.monthlyDoRequests,
      createStopAt: 0.6,
      joinStopAt: 0.8,
      editStopAt: 0.95,
      maxStorageBytes: 1_000_000_000,
    };
    // Only operator overrides are stored, so deploy-time defaults still apply to the rest.
    this.overrides = this.get<Partial<BudgetConfig>>("overrides") ?? {};
    this.config = { ...this.defaults, ...this.overrides };
    this.storageBytes = this.get<number>("storageBytes") ?? 0;
    this.usage = this.loadUsage(periodKey(Date.now(), s.billingDay));
  }

  private get<T>(k: string): T | undefined {
    const row = this.sql.exec<{ v: string }>(`SELECT v FROM kv WHERE k = ?`, k).toArray()[0];
    return row ? (JSON.parse(row.v) as T) : undefined;
  }
  private put(k: string, v: unknown) {
    this.sql.exec(`INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k, JSON.stringify(v));
  }
  private loadUsage(period: string): Usage {
    const row = this.sql.exec<{ data: string }>(`SELECT data FROM usage WHERE period = ?`, period).toArray()[0];
    return row ? { ...emptyUsage(period), ...(JSON.parse(row.data) as Usage) } : emptyUsage(period);
  }
  private saveUsage() {
    this.sql.exec(
      `INSERT INTO usage (period, data) VALUES (?, ?) ON CONFLICT(period) DO UPDATE SET data = excluded.data`,
      this.usage.period,
      JSON.stringify(this.usage),
    );
  }
  private rollPeriod() {
    const key = periodKey(Date.now(), settings(this.env).billingDay);
    if (key !== this.usage.period) this.usage = this.loadUsage(key);
  }

  /** Mode from the deploy-time variable can only make things stricter. */
  private envModeLevel(): Level {
    const m = (this.env.COLLAB_MODE ?? "on") as Mode;
    return MODE_LEVEL[m] ?? 0;
  }

  level(): Level {
    const c = this.config;
    const frac = c.monthlyDoRequests > 0 ? this.usage.estDoRequests / c.monthlyDoRequests : 1;
    let usageLevel: Level = 0;
    if (frac >= 1) usageLevel = 4;
    else if (frac >= c.editStopAt) usageLevel = 3;
    else if (frac >= c.joinStopAt) usageLevel = 2;
    else if (frac >= c.createStopAt) usageLevel = 1;
    if (this.storageBytes >= c.maxStorageBytes && usageLevel < 1) usageLevel = 1;
    return Math.max(usageLevel, MODE_LEVEL[c.mode] ?? 0, this.envModeLevel()) as Level;
  }

  /**
   * Admit one action. Costs are estimated Durable Object requests:
   * this call (1) + the board DO request that follows (1) (+1 for the
   * board's expiry alarm on create).
   */
  admit(kind: AdmitKind, bytes = 0): { ok: boolean; level: Level } {
    this.rollPeriod();
    const u = this.usage;
    const level = this.level();
    u.estWorkerRequests += 1;
    let ok: boolean;
    switch (kind) {
      case "create":
        ok = level < 1;
        if (ok) { u.creates++; u.estDoRequests += 3; this.storageBytes += bytes; this.put("storageBytes", this.storageBytes); }
        else { u.createRejects++; u.estDoRequests += 1; }
        break;
      case "join":
        ok = level < 2;
        // +1 DO request and +1 Worker request for the board info lookup on the nickname screen
        if (ok) { u.joins++; u.estDoRequests += 3; u.estWorkerRequests += 1; } else { u.joinRejects++; u.estDoRequests += 1; }
        break;
      case "rejoin":
        ok = level < 4;
        if (ok) { u.rejoins++; u.estDoRequests += 2; } else { u.joinRejects++; u.estDoRequests += 1; }
        break;
      case "read":
        ok = level < 4;
        if (ok) { u.reads++; u.estDoRequests += 2; } else { u.readRejects++; u.estDoRequests += 1; }
        break;
      case "status":
        ok = true;
        u.statusCalls++;
        u.estDoRequests += 1;
        break;
    }
    this.saveUsage();
    return { ok, level: this.level() };
  }

  /** Batched usage report from a board DO (one per board per minute at most). */
  report(r: { msgs: number; bytes: number; storageDelta: number; expired?: boolean }): { level: Level } {
    this.rollPeriod();
    const u = this.usage;
    u.reports++;
    u.msgs += r.msgs;
    u.bytesIn += r.bytes;
    // the alarm that triggered the report + this call + 20 WebSocket messages per request
    u.estDoRequests += 2 + r.msgs / 20;
    if (r.expired) u.expiredBoards++;
    this.storageBytes = Math.max(0, this.storageBytes + r.storageDelta);
    this.put("storageBytes", this.storageBytes);
    this.saveUsage();
    return { level: this.level() };
  }

  status() {
    this.rollPeriod();
    const level = this.level();
    const c = this.config;
    return {
      level,
      config: c,
      overrides: this.overrides,
      envMode: this.env.COLLAB_MODE ?? "on",
      usage: this.usage,
      usedFraction: c.monthlyDoRequests > 0 ? this.usage.estDoRequests / c.monthlyDoRequests : 1,
      storageBytes: this.storageBytes,
      history: this.sql
        .exec<{ period: string; data: string }>(`SELECT period, data FROM usage ORDER BY period DESC LIMIT 6`)
        .toArray()
        .map((r) => JSON.parse(r.data) as Usage),
    };
  }

  setConfig(patch: Partial<BudgetConfig> & { clear?: boolean }) {
    if (patch.clear) this.overrides = {};
    const next: Partial<BudgetConfig> = { ...this.overrides };
    if (patch.mode !== undefined) {
      if (!(patch.mode in MODE_LEVEL)) throw new Error("invalid mode");
      next.mode = patch.mode;
    }
    for (const k of ["monthlyDoRequests", "maxStorageBytes"] as const) {
      const v = patch[k];
      if (v !== undefined) {
        if (typeof v !== "number" || !(v >= 0)) throw new Error(`invalid ${k}`);
        next[k] = v;
      }
    }
    for (const k of ["createStopAt", "joinStopAt", "editStopAt"] as const) {
      const v = patch[k];
      if (v !== undefined) {
        if (typeof v !== "number" || !(v >= 0 && v <= 1)) throw new Error(`invalid ${k}`);
        next[k] = v;
      }
    }
    this.overrides = next;
    this.config = { ...this.defaults, ...next };
    this.put("overrides", next);
    return this.status();
  }

  /** Reset the current period's counters (for tests / after reconciling with billing). */
  resetUsage() {
    this.usage = emptyUsage(this.usage.period);
    this.saveUsage();
    return this.status();
  }
}
