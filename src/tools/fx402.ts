/**
 * Sera FX402 — the x402 `fx` scheme, from the payer's side.
 *
 * Flow for an agent:
 *   1. sera.fx402_inspect { url }          → the seller's `fx` offer (asset, amount, payTo)
 *   2. sera.quote_recipient_amount / sera.get_quote with to=asset, recipient=payTo,
 *      gas_mode "pay_more"                → uuid + route_params; show cost, get consent
 *   3. wallet signs route_params (external mode) — or the server signs (local mode)
 *   4. sera.fx402_pay { url, requirements, uuid, signature } → retries with PAYMENT-SIGNATURE
 *
 * fx402_pay refuses a quote that does not pay `payTo` at least `amount` of `asset`,
 * and only uses route_params this server issued (quote registry).
 * Spec: https://github.com/sera-cx/sera-agents/tree/main/x402/fx
 */
import type { AppContext } from "../config.js";
import { fromRawAmount, getTokensCached } from "../sera/tokens.js";
import { lookupQuote } from "../util/quote_registry.js";

const MAX_BODY_CHARS = 20_000;
const TIMEOUT_MS = 20_000;

export interface Fx402Request {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface FxRequirements {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
  [k: string]: unknown;
}

/** Literal-host check only (no DNS resolution). Blocks the obvious SSRF targets. */
export function isPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local")) return true;
  if (h === "::1" || h === "::" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80:")) return h.includes(":");
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

function checkUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`invalid url: ${raw}`);
  }
  const allowHttp = process.env.SERA_FX402_ALLOW_HTTP === "true";
  if (u.protocol !== "https:" && !(allowHttp && u.protocol === "http:")) {
    throw new Error("fx402: only https:// URLs (set SERA_FX402_ALLOW_HTTP=true for local http testing)");
  }
  if (u.username || u.password) throw new Error("fx402: credentials in URL are not allowed");
  if (!allowHttp && isPrivateHost(u.hostname)) {
    throw new Error("fx402: private, loopback and link-local hosts are not allowed");
  }
  return u;
}

async function send(req: Fx402Request, extraHeaders: Record<string, string> = {}) {
  const u = checkUrl(req.url);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    return await fetch(u, {
      method: (req.method ?? "GET").toUpperCase(),
      headers: { ...(req.headers ?? {}), ...extraHeaders },
      body: req.body,
      redirect: "manual",
      signal: ctl.signal,
    });
  } finally {
    clearTimeout(t);
  }
}

const fromB64 = (s: string) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));
const toB64 = (v: unknown) => Buffer.from(JSON.stringify(v), "utf8").toString("base64");

async function readBody(res: Response) {
  const text = await res.text();
  const truncated = text.length > MAX_BODY_CHARS;
  const body = truncated ? text.slice(0, MAX_BODY_CHARS) : text;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { body: json ?? body, truncated };
}

export async function fx402Inspect(ctx: AppContext, args: Fx402Request) {
  const res = await send(args);
  if (res.status !== 402) {
    return { payment_required: false, status: res.status, ...(await readBody(res)) };
  }
  const header = res.headers.get("payment-required");
  if (!header) return { payment_required: true, fx_offered: false, reason: "no PAYMENT-REQUIRED header (not x402 v2)" };
  let pr: { accepts?: FxRequirements[]; resource?: unknown };
  try {
    pr = fromB64(header);
  } catch {
    throw new Error("fx402: PAYMENT-REQUIRED header is not base64 JSON");
  }
  const fx = (pr.accepts ?? []).filter((a) => a.scheme === "fx");
  let tokens: Array<{ symbol: string; address: string; decimals: number }> = [];
  try {
    tokens = await getTokensCached(ctx.sera);
  } catch {
    /* token list is a convenience only */
  }
  const cfgChain = await ctx.sera.getConfig().then((c) => c.chain_id).catch(() => undefined);
  const offers = fx.map((r) => {
    const t = tokens.find((x) => eq(x.address, r.asset));
    return {
      requirements: r,
      asset_symbol: t?.symbol,
      amount_human: t ? fromRawAmount(String(r.amount), t.decimals) : undefined,
      on_this_server_chain: cfgChain != null ? r.network === `eip155:${cfgChain}` : undefined,
    };
  });
  return {
    payment_required: true,
    fx_offered: fx.length > 0,
    resource: pr.resource,
    fx_offers: offers,
    other_schemes: (pr.accepts ?? []).filter((a) => a.scheme !== "fx").map((a) => `${a.scheme}@${a.network}`),
    next_step:
      fx.length > 0
        ? "Pick an fx_offers entry on this server's chain. Call sera.quote_recipient_amount (to = asset, recipient_amount = amount_human, recipient = payTo) to size the input, then sera.get_quote with that amount, recipient = payTo and gas_mode 'pay_more'. Show the user the cost and get explicit confirmation, have the wallet sign route_params, then call sera.fx402_pay with the same url and that entry's `requirements` (and `resource`)."
        : "Seller does not offer the fx scheme.",
  };
}

const eq = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase();

export function checkBinding(rp: Record<string, any>, r: FxRequirements, chainId: number): string | null {
  if (r.scheme !== "fx") return "requirements.scheme must be 'fx'";
  if (r.network !== `eip155:${chainId}`) return `requirements.network ${r.network} is not this server's chain eip155:${chainId}`;
  if (!eq(rp.recipient, r.payTo)) return "quote recipient is not requirements.payTo";
  if (!eq(rp.outputToken, r.asset)) return "quote outputToken is not requirements.asset";
  let min: bigint;
  let amt: bigint;
  try {
    min = BigInt(rp.minOutputAmount);
    amt = BigInt(r.amount);
  } catch {
    return "non-integer amounts";
  }
  if (min < amt) return `quote minOutputAmount ${min} is below requirements.amount ${amt}`;
  return null;
}

export async function fx402Pay(
  ctx: AppContext,
  args: Fx402Request & {
    requirements: FxRequirements;
    resource?: unknown;
    uuid: string;
    signature?: string;
    permit_signature?: string;
    permit_deadline?: number;
  },
) {
  const dr = ctx.policy.checkDryRun();
  if (!dr.ok) throw new Error(`policy: ${dr.reason}`);
  if (ctx.signer.mode === "readonly") throw new Error("Signer is in 'readonly' mode. Payment disabled.");

  const reg = lookupQuote(args.uuid);
  if (!reg) {
    throw new Error(
      `fx402: uuid ${args.uuid} not in this server's quote registry. Quote with sera.get_quote on this server first.`,
    );
  }
  const rp = reg.route_params;
  const cfg = await ctx.sera.getConfig();
  const bad = checkBinding(rp, args.requirements, cfg.chain_id);
  if (bad) throw new Error(`fx402: refusing to pay — ${bad}`);
  const rc = ctx.policy.checkRecipient(args.requirements.payTo);
  if (!rc.ok) throw new Error(`policy: ${rc.reason}`);

  if (ctx.policy.config.dailyVolumeCapUsd > 0) {
    if (reg.estimated_usd_notional == null) throw new Error("policy: daily volume cap set but USD notional unknown");
    const dv = ctx.policy.checkDailyVolume(reg.estimated_usd_notional);
    if (!dv.ok) throw new Error(`policy: ${dv.reason}`);
  }

  if ((args.permit_signature && args.permit_deadline == null) || (args.permit_deadline != null && !args.permit_signature)) {
    throw new Error("permit_signature and permit_deadline must be provided together");
  }

  let signature = args.signature;
  if (!signature) {
    if (ctx.signer.mode !== "local") {
      throw new Error("No signature provided. Sign route_params (EIP-712 Sera Intent) in your wallet and resubmit.");
    }
    const signed = await ctx.signer.signIntent(rp as any, {
      name: "Sera",
      version: "1",
      chainId: cfg.chain_id,
      verifyingContract: cfg.sera_address,
    });
    signature = signed.signature;
  }

  const intent = {
    taker: rp.taker,
    inputToken: rp.inputToken,
    outputToken: rp.outputToken,
    maxInputAmount: String(rp.maxInputAmount),
    minOutputAmount: String(rp.minOutputAmount),
    recipient: rp.recipient,
    initialDepositAmount: String(rp.initialDepositAmount),
    uuid: String(rp.uuid),
    deadline: Number(rp.deadline),
  };
  const payment = {
    x402Version: 2,
    ...(args.resource !== undefined ? { resource: args.resource } : {}),
    accepted: args.requirements,
    payload: {
      quoteId: args.uuid,
      intent,
      signature,
      ...(args.permit_signature ? { permit: { signature: args.permit_signature, deadline: args.permit_deadline } } : {}),
    },
  };

  const res = await send(args, { "PAYMENT-SIGNATURE": toB64(payment) });
  const pres = res.headers.get("payment-response");
  let settlement: unknown;
  if (pres) {
    try {
      settlement = fromB64(pres);
    } catch {
      settlement = pres;
    }
  }
  if (res.ok && reg.estimated_usd_notional && reg.estimated_usd_notional > 0) {
    ctx.policy.recordExecutedNotional(reg.estimated_usd_notional);
  }
  return { paid: res.ok, status: res.status, settlement, ...(await readBody(res)) };
}
