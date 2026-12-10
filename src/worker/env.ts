import type { BoardDO } from "./board";
import type { BudgetDO } from "./budget";

export interface Env {
  ASSETS: Fetcher;
  BOARD: DurableObjectNamespace<BoardDO>;
  BUDGET: DurableObjectNamespace<BudgetDO>;
  CREATE_RL?: RateLimit;
  CONNECT_RL?: RateLimit;

  // secrets
  LINK_SECRET: string;
  TURNSTILE_SECRET?: string;
  ADMIN_TOKEN?: string;

  // vars (all strings; parsed in settings())
  ENVIRONMENT?: string;
  SHARE_TTL_SECONDS?: string;
  COLLAB_MODE?: string; // on | no-create | no-join | read-only | off
  BUDGET_MONTHLY_DO_REQUESTS?: string;
  BILLING_CYCLE_DAY?: string;
  MAX_CONNECTIONS_PER_BOARD?: string;
  BOARD_MAX_BYTES?: string;
  BOARD_PERIOD_MSG_CAP?: string;
  MSG_RATE_PER_SEC?: string;
  MSG_BURST?: string;
  TURNSTILE_REQUIRED?: string; // "false" only for local dev without a secret
  ALLOWED_ORIGINS?: string; // comma separated extra origins (local dev)
}

function num(v: string | undefined, d: number): number {
  const n = v === undefined ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
}

export function settings(env: Env) {
  return {
    ttlMs: num(env.SHARE_TTL_SECONDS, 7 * 24 * 3600) * 1000,
    maxConnections: num(env.MAX_CONNECTIONS_PER_BOARD, 40),
    boardMaxBytes: num(env.BOARD_MAX_BYTES, 2_000_000),
    boardPeriodMsgCap: num(env.BOARD_PERIOD_MSG_CAP, 200_000),
    msgRate: num(env.MSG_RATE_PER_SEC, 25),
    msgBurst: num(env.MSG_BURST, 60),
    monthlyDoRequests: num(env.BUDGET_MONTHLY_DO_REQUESTS, 300_000),
    billingDay: Math.min(28, Math.max(1, Math.floor(num(env.BILLING_CYCLE_DAY, 1)))),
    turnstileRequired: env.TURNSTILE_REQUIRED !== "false",
  };
}
