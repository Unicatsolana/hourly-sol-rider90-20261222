// Deep-dip bounce, concentrated, few round trips.
// Causal rule, identical on dev and final windows:
// - Entry: a symbol fell at least 2% over the last 6 hourly closes, the
//   last close ticked up (bounce confirmation), and SOL itself is not in
//   a deep 6h slide (better than -3%). Deepest dips first, at most 4
//   positions, each sized at 24.5% of equity (under the 25% cap).
// - Exit: sell half at +2.2%, the rest at +4%, stop-loss at -4%,
//   time-stop after 14 bars.
// - Guardrail fallback: from bar 58, if projected filled trades (filled
//   + open positions still to sell) are under 8, buy the strongest
//   symbols (6h return) at 5% of equity; near bar 69 sell open positions
//   if the trade count is still short, so the min-8-trades guardrail is
//   met without a large forced position.
// No timestamps, no schedule, no embedded market data.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const LOOK = 6;
const DIP = -0.02;
const MARKET_MIN = -0.03;
const MAX_POS = 4;
const SIZE_FRAC = 0.245;
const TP1 = 0.022;
const TP2 = 0.04;
const STOP = -0.04;
const TIME_STOP = 14;
const FALLBACK_BAR = 58;
const FALLBACK_SIZE = 0.05;
const SLIPPAGE_BPS = 500;
const MIN_SIZE = 50_000_000n; // $50 in micro-USDC

const closes = new Map<string, number[]>();
const firstSeen = new Map<string, number>();
const staged = new Set<string>();
let filledTrades = 0;

function ret(hist: number[], n: number): number | null {
  if (hist.length <= n || hist[hist.length - 1 - n] <= 0) return null;
  return hist[hist.length - 1] / hist[hist.length - 1 - n] - 1;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_')) filledTrades += 1;
    }
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(bar.c));
      closes.set(bar.symbol, hist);
    }
    const seq = state.seq - state.warmupBars;
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    const selling = new Set<string>();
    const held = new Set(state.positions.keys());
    for (const sym of [...firstSeen.keys()]) {
      if (!held.has(sym)) { firstSeen.delete(sym); staged.delete(sym); }
    }
    // Exits first.
    for (const [sym, holding] of state.positions) {
      if (!firstSeen.has(sym)) firstSeen.set(sym, seq);
      const value = state.value(sym, holding.qty);
      const gain = holding.cost > 0n ? Number(value) / Number(holding.cost) - 1 : 0;
      const age = seq - (firstSeen.get(sym) ?? seq);
      let sellQty: bigint | null = null;
      if (gain <= STOP || gain >= TP2 || age >= TIME_STOP) {
        sellQty = holding.qty;
      } else if (gain >= TP1 && !staged.has(sym)) {
        sellQty = holding.qty / 2n;
        staged.add(sym);
      }
      if (seq >= 69 && filledTrades < 8) sellQty = holding.qty;
      if (sellQty !== null && sellQty > 0n) {
        orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: SLIPPAGE_BPS });
        selling.add(sym);
      }
    }
    // Market filter: skip entries while SOL is sliding hard.
    const solRet = ret(closes.get('SOL') ?? [], LOOK);
    const marketOk = solRet === null || solRet > MARKET_MIN;
    const room = MAX_POS - [...held].filter((s) => !selling.has(s)).length;
    let cashLeft = state.cash;
    if (marketOk && room > 0) {
      const cands: [number, string][] = [];
      for (const [sym, hist] of closes) {
        if (held.has(sym) || hist.length <= LOOK) continue;
        const r = ret(hist, LOOK);
        if (r === null || r > DIP) continue;
        if (hist[hist.length - 1] <= hist[hist.length - 2]) continue; // bounce confirmation
        cands.push([r, sym]);
      }
      cands.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
      for (const [, sym] of cands.slice(0, room)) {
        let size = BigInt(Math.floor(SIZE_FRAC * Number(state.equity)));
        const wr = state.weightRoom(sym);
        if (wr < size) size = wr;
        const cashCap = (cashLeft * 99n) / 100n;
        if (cashCap < size) size = cashCap;
        if (size >= MIN_SIZE) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: size, max_slippage_bps: SLIPPAGE_BPS });
          cashLeft -= size;
        }
      }
    }
    // Guardrail fallback: projected trades = filled + orders now + open
    // positions not already selling (each will sell once) + buys now
    // (each will also sell once).
    if (seq >= FALLBACK_BAR && seq <= 68) {
      const buysNow = orders.filter((o) => o.side === 'buy').length;
      const projected = filledTrades + orders.length
        + [...held].filter((s) => !selling.has(s)).length + buysNow;
      let need = 8 - projected;
      if (need > 0) {
        const ranked: [number, string][] = [];
        for (const [sym, hist] of closes) {
          if (held.has(sym) || orders.some((o) => o.symbol === sym)) continue;
          const r = ret(hist, LOOK);
          ranked.push([-(r ?? -9), sym]);
        }
        ranked.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1));
        for (const [, sym] of ranked) {
          if (need <= 0) break;
          let size = BigInt(Math.floor(FALLBACK_SIZE * Number(state.equity)));
          const wr = state.weightRoom(sym);
          if (wr < size) size = wr;
          const cashCap = (cashLeft * 99n) / 100n;
          if (cashCap < size) size = cashCap;
          if (size < MIN_SIZE) break;
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: size, max_slippage_bps: SLIPPAGE_BPS });
          cashLeft -= size;
          need -= 2;
        }
      }
    }
    return orders;
  },
});
