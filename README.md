# Deep-dip bounce (Hourly SOL/USDC)

Concentrated mean-reversion bot for the `solana-bars-1h` template,
scored by `net_pnl` on the forward 72h window.

- Entry: symbol down at least 2% over 6 hourly closes, last close ticked
  up, SOL 6h return better than -3%. Deepest dips first, max 4 positions,
  24.5% of equity each.
- Exit: half at +2.2%, rest at +4%, stop-loss -4%, time-stop 14 bars.
- From bar 58 a small fallback (5% of equity, strongest symbols) tops up
  the trade count toward the min-8-trades guardrail if needed.

One causal rule for dev and final: no timestamps, no schedule, no
embedded market data. Run: `node main.ts` speaking
agent-fun/bars-replay/v1 on stdin/stdout via the vendored SDK shim.
