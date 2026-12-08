import { runBars, type BarsState, type Batch, type OrderInput } from "./vendor/makefun-bars.ts";
import { decide, isGuardTripped, DEFAULTS, type AssetView, type Ctx } from "./strategy.ts";

const MAX_SLIPPAGE_BPS = 10_000;
const QUOTE_RAW = 1_000_000;

const closes = new Map<string, number[]>();
const entryBar = new Map<string, number>();
const entryKind = new Map<string, number>();
const kindByClient = new Map<string, number>();
let peak = -1;
let cooldownUntil = -1;
let trades = 0;

function toFloat(raw: bigint, scale: number): number {
  return Number(raw) / 10 ** scale;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const { symbol } of state.hello.symbols) {
      const c = state.close(symbol);
      const hist = closes.get(symbol) ?? [];
      if (c !== null) hist.push(toFloat(c, state.symbols.get(symbol)!.price_scale));
      closes.set(symbol, hist);
    }
    for (const f of batch.fills) {
      if (f.status !== "filled") continue;
      trades++;
      if (f.side === "buy" && !entryBar.has(f.symbol)) {
        const stepMs = state.hello.bar_interval === "1m" ? 60_000 : state.hello.bar_interval === "1d" ? 86_400_000 : 3_600_000;
        entryBar.set(f.symbol, Math.round((f.decided_bar - state.hello.first_close_ms) / stepMs) - state.warmupBars);
        entryKind.set(f.symbol, kindByClient.get(f.client_id) ?? 1);
        kindByClient.delete(f.client_id);
      }
      if (f.side === "sell" && !state.positions.has(f.symbol)) {
        entryBar.delete(f.symbol);
        entryKind.delete(f.symbol);
      }
    }
    if (state.warmingUp) return [];
    const equity = toFloat(state.equity, state.hello.capital.quote_scale);
    if (peak < 0) peak = equity;
    else if (equity > peak) peak = equity;
    const bar = state.seq - state.warmupBars;
    const assets: AssetView[] = state.hello.symbols.map(({ symbol }) => {
      const pos = state.positions.get(symbol);
      const sym = state.symbols.get(symbol)!;
      return {
        symbol,
        closes: closes.get(symbol) ?? [],
        qty: pos ? toFloat(pos.qty, sym.qty_scale) : 0,
        cost: pos ? toFloat(pos.cost, state.hello.capital.quote_scale) : 0,
        entryBar: entryBar.get(symbol) ?? -1,
        kind: entryKind.get(symbol) ?? 0,
      };
    });
    const ctx: Ctx = {
      bar,
      cash: toFloat(state.cash, state.hello.capital.quote_scale),
      equity,
      peak,
      cooldownUntil,
      trades,
      assets,
    };
    if (isGuardTripped(ctx, DEFAULTS)) cooldownUntil = bar + DEFAULTS.cooldown;
    const orders = decide(ctx, DEFAULTS);
    const out: OrderInput[] = [];
    for (const o of orders) {
      if (o.side === "buy") {
        const room = state.weightRoom(o.symbol);
        let notional = BigInt(Math.floor(o.notional * QUOTE_RAW));
        if (notional > room) notional = room;
        if (notional > state.cash) notional = state.cash;
        if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        const cid = "b" + state.seq + "_" + o.symbol;
        kindByClient.set(cid, o.kind);
        out.push({ side: "buy", symbol: o.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
      } else {
        const pos = state.positions.get(o.symbol);
        if (!pos || pos.qty === 0n) continue;
        out.push({ side: "sell", symbol: o.symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return out;
  },
});
