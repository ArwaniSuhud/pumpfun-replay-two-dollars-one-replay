// Early-sniper paper bot for the pump.fun replay (agent-fun/replay/v2).
//
// Idea, from measuring the dev window (1222 mints, 24h of pump.fun events):
// a new coin's price jumps fastest in its first couple of trades, then most
// coins bleed back down. The only durable edge found was buying at the
// second trade of a fresh coin -- later entries lose money on average --
// and then letting the few runners run behind a trailing stop while cutting
// the rest quickly. So this bot buys exactly one small ticket per fresh
// coin, as soon as the curve can take it, and exits on a trailing stop, a
// take-profit, or a time box. Nothing here reads the clock, the network, or
// any randomness: every decision is a pure function of the hello seed and
// the events seen so far, so two runs reproduce byte for byte.
//
// Money facts (competition.yaml): 10 SOL paper capital, at most 5 open
// positions, a buy may spend at most 1% of a curve's real SOL reserve, at
// most 16 orders per batch, fills land 2 slots after the decision, and each
// order pays base + priority tx fees plus ~1.25% curve fees. A round trip
// must buy at least 0.01 SOL to count toward the 20-coin guardrail, so a
// ticket is only sent when the 1% cap already allows >= 0.01 SOL.

import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

// --- tuned constants (swept on the dev window with a slot-faithful sim) ---
const TICKET_LAMPORTS = 30_000_000n; // 0.03 SOL per coin, at most
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL: the guardrail minimum
const MIN_REAL_RESERVE_LAMPORTS = 1_000_000_000n; // 1 SOL real reserve
const ENTRY_TRADES = 2; // buy on the coin's second trade, no later
const RELAXED_ENTRY_MAX_TRADES = 6; // guardrail leg: wider window, see below
const MAX_ENTRY_RISE_NUM = 8n; // never chase a coin already up >60% ...
const MAX_ENTRY_RISE_DEN = 5n; // ... from its creation price
const TAKE_PROFIT_NUM = 3n; // sell at +50% from the fill price ...
const TAKE_PROFIT_DEN = 2n; // ... (3/2)
const TRAIL_KEEP_NUM = 88n; // trailing stop: sell once price falls 12% ...
const TRAIL_KEEP_DEN = 100n; // ... below the peak since entry
const MAX_HOLD_SLOTS = 50_000; // time box: ~178 minutes at 0.214 s/slot
const MAX_SLIPPAGE_BPS = 1_000; // 10%: fills that ran away get rejected
const RELAX_AFTER_MINTS = 250; // guardrail leg arming: mints seen ...
const RELAX_BELOW_ROUND_TRIPS = 15; // ... while round trips stay below this

// Prices are kept as scaled integers: price = virtualSol * SCALE / virtualToken.
// All comparisons are cross-multiplied BigInt, so no float ever decides a trade.
const SCALE = 1_000_000n;

interface CoinTrack {
  firstPrice: bigint;
  trades: number;
  entered: boolean;
}

interface OpenPos {
  entryPrice: bigint;
  peak: bigint;
  entrySlot: number;
}

const tracks = new Map<string, CoinTrack>();
const open = new Map<string, OpenPos>();
const closedRoundTrips = new Set<string>();
let mintsSeen = 0;

function priceOf(vs: bigint, vt: bigint): bigint {
  if (vt <= 0n) return 0n;
  return (vs * SCALE) / vt;
}

function curvePrice(state: BotState, mint: string): bigint {
  const c = state.curves.get(mint);
  if (c === undefined) return 0n;
  return priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
}

await runBot({
  onBatch(state, batch: Batch) {
    const orders: OrderInput[] = [];
    const candidates: string[] = [];
    // The guardrail leg is armed from the state at the start of this batch:
    // once many mints have been seen while few round trips closed, widen
    // the entry window so the 20-coin bar is still met in a slow window.
    const relaxed =
      mintsSeen >= RELAX_AFTER_MINTS && closedRoundTrips.size < RELAX_BELOW_ROUND_TRIPS;

    // 1. Fold this batch's events into the per-coin tracks.
    for (const e of batch.events) {
      if (e.event === "CreateEvent") {
        if (!tracks.has(e.mint)) {
          mintsSeen += 1;
          tracks.set(e.mint, {
            firstPrice: priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves)),
            trades: 0,
            entered: false,
          });
        }
      } else if (e.event === "TradeEvent") {
        let t = tracks.get(e.mint);
        if (t === undefined) {
          mintsSeen += 1;
          t = {
            firstPrice: priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves)),
            trades: 0,
            entered: false,
          };
          tracks.set(e.mint, t);
        }
        t.trades += 1;
        if (t.trades === ENTRY_TRADES) candidates.push(e.mint);
        else if (relaxed && t.trades > ENTRY_TRADES && t.trades <= RELAXED_ENTRY_MAX_TRADES) {
          candidates.push(e.mint);
        }
      }
    }

    // 2. Fold this batch's fills into the open positions. A buy fill anchors
    // the exit math at the price the curve shows now; a sell fill (or a
    // harness close) retires the coin as one completed round trip.
    for (const f of batch.fills) {
      if (f.side === "buy" && f.status === "filled") {
        const p = curvePrice(state, f.mint);
        if (p > 0n && !open.has(f.mint)) {
          open.set(f.mint, { entryPrice: p, peak: p, entrySlot: batch.slot });
        }
      } else if (f.side === "sell" && f.status === "filled") {
        if (f.client_id.startsWith("_")) {
          open.delete(f.mint);
          closedRoundTrips.add(f.mint);
        } else if (!state.positions.has(f.mint)) {
          open.delete(f.mint);
          closedRoundTrips.add(f.mint);
        }
      }
    }
    // Positions the harness closed without a fill we saw (flatten/writeoff).
    for (const mint of [...open.keys()]) {
      if (!state.positions.has(mint)) {
        open.delete(mint);
        closedRoundTrips.add(mint);
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === "sell") pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // 3. Exits first: take profit, trailing stop, or time box.
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const p = curvePrice(state, mint);
      if (p <= 0n) continue;
      let pos = open.get(mint);
      if (pos === undefined) {
        pos = { entryPrice: p, peak: p, entrySlot: batch.slot };
        open.set(mint, pos);
      }
      if (p > pos.peak) pos.peak = p;
      const atTarget = p * TAKE_PROFIT_DEN >= pos.entryPrice * TAKE_PROFIT_NUM;
      const belowTrail = p * TRAIL_KEEP_DEN <= pos.peak * TRAIL_KEEP_NUM;
      const timedOut = batch.slot - pos.entrySlot >= MAX_HOLD_SLOTS;
      if (atTarget || belowTrail || timedOut) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }

    // 4. Entries: one ticket per fresh coin, on its second trade.
    const maxPositions = state.hello.caps.max_open_positions;
    for (const mint of candidates) {
      if (state.committedPositionCount() >= maxPositions) break;
      const t = tracks.get(mint);
      if (t === undefined || t.entered) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      if (relaxed) {
        if (t.trades > RELAXED_ENTRY_MAX_TRADES) continue;
      } else if (t.trades !== ENTRY_TRADES) {
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const p = curvePrice(state, mint);
      if (p <= 0n) continue;
      // Never chase a coin that already spiked far above its creation price.
      if (p * MAX_ENTRY_RISE_DEN > t.firstPrice * MAX_ENTRY_RISE_NUM) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVE_LAMPORTS) continue;
      const cap = state.maxBuyLamports(mint);
      const size = cap < TICKET_LAMPORTS ? cap : TICKET_LAMPORTS;
      if (size < MIN_BUY_LAMPORTS) continue;
      if (state.freeCashLamports() < size + state.txFeeLamports()) continue;
      t.entered = true;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: size,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }

    return orders;
  },
});
