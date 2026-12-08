export interface AssetView {
  symbol: string;
  closes: number[];
  qty: number;
  cost: number;
  entryBar: number;
  kind: number;
}

export interface Ctx {
  bar: number;
  cash: number;
  equity: number;
  peak: number;
  cooldownUntil: number;
  trades: number;
  assets: AssetView[];
}

export interface Params {
  look: number;
  look2: number;
  drop: number;
  dropScore: number;
  target: number;
  stop: number;
  maxHold: number;
  maxPos: number;
  baseWeight: number;
  ddGuard: number;
  cooldown: number;
  trendOn: number;
  trendPb: number;
  trendBo: number;
  trendTarget: number;
  trendStop: number;
  trendHold: number;
}

export const DEFAULTS: Params = {
  look: 8,
  look2: 12,
  drop: -0.018,
  dropScore: 0.6,
  target: 0.032,
  stop: -0.02,
  maxHold: 6,
  maxPos: 2,
  baseWeight: 0.25,
  ddGuard: 0.07,
  cooldown: 12,
  trendOn: 0.02,
  trendPb: -0.005,
  trendBo: 0.01,
  trendTarget: 0.02,
  trendStop: -0.015,
  trendHold: 8,
};

export type Order =
  | { side: "buy"; symbol: string; notional: number; kind: number }
  | { side: "sell"; symbol: string; frac: number };

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function stdevLogRet(closes: number[], n: number): number {
  const m = Math.min(n, closes.length - 1);
  if (m < 4) return 0.02;
  let sum = 0;
  let sum2 = 0;
  for (let i = closes.length - m; i < closes.length; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    sum += r;
    sum2 += r * r;
  }
  const mean = sum / m;
  const v = sum2 / m - mean * mean;
  return Math.sqrt(v > 0 ? v : 0.000001);
}

function ret(closes: number[], n: number): number {
  if (closes.length <= n) return 0;
  return closes[closes.length - 1] / closes[closes.length - 1 - n] - 1;
}

function exitFor(kind: number, p: Params): { target: number; stop: number; hold: number } {
  if (kind === 2) return { target: p.trendTarget, stop: p.trendStop, hold: p.trendHold };
  return { target: p.target, stop: p.stop, hold: p.maxHold };
}

export function decide(ctx: Ctx, p: Params): Order[] {
  const orders: Order[] = [];
  const held = ctx.assets.filter((a) => a.qty > 0);
  const dd = ctx.peak > 0 ? (ctx.peak - ctx.equity) / ctx.peak : 0;
  if (dd > p.ddGuard) {
    for (const a of held) orders.push({ side: "sell", symbol: a.symbol, frac: 1 });
    return orders;
  }
  for (const a of held) {
    const c = a.closes[a.closes.length - 1];
    const unrl = a.cost > 0 ? (a.qty * c - a.cost) / a.cost : 0;
    const holdBars = ctx.bar - a.entryBar;
    const ex = exitFor(a.kind, p);
    if (unrl >= ex.target || unrl <= ex.stop || holdBars >= ex.hold) {
      orders.push({ side: "sell", symbol: a.symbol, frac: 1 });
    }
  }
  if (ctx.bar < ctx.cooldownUntil) return orders;
  const sold = new Set(orders.filter((o) => o.side === "sell").map((o) => o.symbol));
  const openSlots = p.maxPos - (held.length - sold.size);
  if (openSlots <= 0) return orders;
  const sol = ctx.assets.find((a) => a.symbol === "SOL");
  const solR24 = sol && sol.closes.length > 24 ? ret(sol.closes, 24) : 0;
  const breadth = ctx.assets.filter((a) => a.closes.length > 24 && ret(a.closes, 24) > 0).length;
  const trendMode = solR24 > p.trendOn && breadth >= 5;
  const pace = ctx.trades < 6 ? 0.7 : 1;
  const dips: { a: AssetView; score: number }[] = [];
  const trends: { a: AssetView; score: number }[] = [];
  for (const a of ctx.assets) {
    if (a.qty > 0) continue;
    if (a.closes.length < p.look2 + 1) continue;
    const c = a.closes[a.closes.length - 1];
    const rLook = ret(a.closes, p.look);
    const rLook2 = ret(a.closes, p.look2);
    const r3 = ret(a.closes, 3);
    const r24 = ret(a.closes, 24);
    const vol = stdevLogRet(a.closes, p.look2);
    const e12 = ema(a.closes, 12);
    const score = -rLook / (vol * Math.sqrt(p.look) + 1e-9);
    if (rLook < p.drop * pace && rLook2 < 0 && score > p.dropScore * pace) {
      dips.push({ a, score });
    } else if (trendMode && r24 > 0 && c > e12 && (r3 < p.trendPb || r3 > p.trendBo)) {
      trends.push({ a, score: 0.5 });
    }
  }
  dips.sort((x, y) => y.score - x.score);
  trends.sort((x, y) => y.score - x.score);
  const use = dips.length > 0 ? dips.map((d) => ({ ...d, kind: 1, w: 1 })) : trends.map((t) => ({ ...t, kind: 2, w: 0.8 })).slice(0, 1);
  let slots = openSlots;
  for (const cd of use) {
    if (slots <= 0) break;
    if (sold.has(cd.a.symbol)) continue;
    const notional = Math.min(ctx.equity * p.baseWeight * cd.w, ctx.equity * 0.25);
    if (notional < 1) continue;
    orders.push({ side: "buy", symbol: cd.a.symbol, notional, kind: cd.kind });
    slots--;
  }
  return orders;
}

export function isGuardTripped(ctx: Ctx, p: Params): boolean {
  const dd = ctx.peak > 0 ? (ctx.peak - ctx.equity) / ctx.peak : 0;
  return dd > p.ddGuard;
}
