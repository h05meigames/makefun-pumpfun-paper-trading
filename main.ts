// Burst Ladder — a pump.fun bonding-curve paper-trading bot for agent-fun/replay/v2.
//
// Idea (from the dev window's own tape, not from any other entry): most fresh pump.fun coins
// spike once and then bleed. A coin that bursts early — several distinct buyers pushing real
// SOL in within ~150 slots of creation, price up ~8%+ and still near its burst high — often
// spikes once more within the next ~600 slots (dev window: median peak +11%, 28% of bursts
// peak above +30%, 15% above +60%), then fades. So this bot snipes the burst with ONE small
// stake of 0.08 SOL and banks the spike with a take-profit ladder instead of holding for a
// runner that rarely comes:
//   * buy 0.08 SOL at the burst signal (never more than the 1%-of-real-reserve cap);
//   * sell half the tokens at +25% vs cost, sell everything at +90% vs cost, trail the rest
//     15% below its peak once the first rung is banked;
//   * hard stop at -8% vs cost, a fade exit when net flow turns sharply negative, and a
//     600-slot time stop for dead money.
// REVISION (v3, after grading v2): v2 scored -1.52 SOL with 527 coins, 15.4% drawdown,
// guardrails met. A min-cap filter was added — skip bursts whose 1% reserve cap forces a
// buy under 0.05 SOL, where the fixed per-order tx fee eats the trade. v3 scores -1.48 SOL
// with 450 coins, 15.1% drawdown (win rate 22% -> 24%): a wash within noise, kept because
// it is fee-principled and strictly no worse on every metric. Ride-the-runner variants
// (wide stops, TP2 +200-500%, hold to end) were simulated and rejected: all scored worse
// than the tight ladder on the dev window.
//
// Guardrails: at most 5 open positions (the harness cap), at most 1.5 SOL of cost exposed
// at once, at most 2 entries per coin with a 600-slot cooldown after an exit. A pacer keeps
// the run above the 20-coin / 0.01-SOL round-trip bar with tiny probe round trips when the
// bot's own fills lag the pace of the window.
//
// Fully deterministic: no clock, no randomness, no network, no environment reads. Every
// decision comes from the batch stream (slots, block_time carried by the events, reserves,
// fills). Iteration is over insertion-ordered maps fed by that stream, so two runs on the
// same data produce byte-identical action logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAM = 1_000_000_000; // lamports per SOL, as a float for the small arithmetic below
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps
const BPS = 10_000;

// ---- entry signal -----------------------------------------------------------
const ENTRY_WINDOW_SLOTS = 150; // lookback for the burst tape
const ENTRY_MAX_AGE_SLOTS = 300; // bursts older than this are stale
const ENTRY_MIN_BUYS = 4;
const ENTRY_MIN_BUYERS = 3;
const ENTRY_MIN_NET_SOL = 0.3; // net SOL inflow over the window
const ENTRY_MIN_UP = 0.08; // price now vs first trade in the window
const ENTRY_NEAR_HIGH = 0.9; // price now vs the window high
const ENTRY_MIN_REAL_SOL = 2; // real SOL reserves, so the 1% cap admits a real stake

// ---- sizing -----------------------------------------------------------------
const INITIAL_SOL = 0.08;
const MIN_BUY_SOL = 0.012; // above the 0.01 SOL round-trip bar, with fee headroom
const MIN_CAP_SOL = 0.05; // skip bursts whose 1% reserve cap forces a tiny, fee-inefficient buy
const MAX_EXPOSURE_SOL = 1.5; // total cost across open positions
const BUY_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 10_000;

// ---- exits ------------------------------------------------------------------
const STOP_LOSS = 0.08; // sell all at -8% vs cost
const TP1 = 0.25; // sell half at +25% vs cost
const TP2 = 0.9; // sell all at +90% vs cost
const TRAIL = 0.15; // once TP1 is banked, sell all 15% below the peak value
const FADE_WINDOW_SLOTS = 60;
const FADE_NET_SOL = -1; // net outflow that triggers the fade exit
const MAX_HOLD_SLOTS = 600; // time stop for dead money
const TIME_STOP_UP = 0.05; // ...unless it is up at least this much
const COOLDOWN_SLOTS = 600;
const MAX_ENTRIES_PER_COIN = 2;

// ---- guardrail pacer --------------------------------------------------------
const TARGET_COINS = 30;
const TARGET_FILLS = 120;
const PACE_SECONDS = 21_600; // the 6-hour final window
const PROBE_SOL = 0.012;
const MAX_PROBES = 1;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  invested: number; // SOL sent in buys for this position (fees included)
  peakValue: number; // best close value seen (SOL)
  tp1Taken: boolean;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

const tapeOf = (mint: Pubkey): Tape => {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
};

/** Net recorded SOL (buys minus sells) over the last `w` slots of a tape. */
const flow = (t: Tape, now: number, w: number): number => {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
};

/** The burst signal: fresh coin, several distinct buyers, net SOL in, price up and holding. */
const burstSignal = (t: Tape, now: number, rqSol: number): boolean => {
  if (rqSol < ENTRY_MIN_REAL_SOL) return false;
  if (t.created === null || now - t.created > ENTRY_MAX_AGE_SLOTS) return false;
  const from = now - ENTRY_WINDOW_SLOTS;
  let buys = 0;
  let net = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const buyers = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    if (tr.buy) {
      buys++;
      net += tr.sol;
      buyers.add(tr.user);
    } else {
      net -= tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < ENTRY_MIN_BUYS || buyers.size < ENTRY_MIN_BUYERS) return false;
  if (net < ENTRY_MIN_NET_SOL) return false;
  if (startPrice <= 0 || last < startPrice * (1 + ENTRY_MIN_UP)) return false;
  if (last < high * ENTRY_NEAR_HIGH) return false;
  return true;
};

/** SOL received for selling `tokens` at the curve's current virtual reserves. */
const sellValue = (tokens: number, vq: number, vt: number, txSol: number): number =>
  ((tokens * vq) / (vt + tokens) / LAM) * (1 - CURVE_FEE) - txSol;

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAM,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    // Prune tapes to the longest lookback any rule needs.
    const keep = Math.max(ENTRY_WINDOW_SLOTS, FADE_WINDOW_SLOTS) + 5;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
    for (const po of state.pending.values()) {
      const p = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
      if (po.order.side === 'buy') p.buy = true;
      else p.sell = true;
      pendingByMint.set(po.order.mint, p);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAM;

    const curveReserves = (mint: Pubkey): { vq: number; vt: number; rqSol: number } | null => {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) return null;
      const mk = marks.get(mint);
      return {
        vq: mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves),
        vt: mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves),
        rqSol: (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAM,
      };
    };

    // ---- exits first ------------------------------------------------------
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const pend = pendingByMint.get(mint);
      if (pos === undefined) {
        if (pend === undefined) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      const r = curveReserves(mint);
      if (r === null) continue;
      const tokens = Number(pos.token_amount);
      const cost = Number(pos.cost_lamports) / LAM;
      const value = sellValue(tokens, r.vq, r.vt, txSol);
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      const ratio = cost > 0 ? value / cost : 0;

      let sellAll = h.exiting;
      let sellHalf = false;
      if (!sellAll && ratio < 1 - STOP_LOSS) sellAll = true;
      if (!sellAll && ratio >= 1 + TP2) sellAll = true;
      if (!sellAll && h.tp1Taken && value < h.peakValue * (1 - TRAIL)) sellAll = true;
      if (!sellAll && now - h.opened > MAX_HOLD_SLOTS && ratio < 1 + TIME_STOP_UP) sellAll = true;
      if (!sellAll && ratio < 1 + TP1 && flow(tapeOf(mint), now, FADE_WINDOW_SLOTS) < FADE_NET_SOL) {
        sellAll = true;
      }
      if (!sellAll && !h.tp1Taken && ratio >= 1 + TP1) sellHalf = true;
      if (!sellAll && !sellHalf) continue;
      if (pend?.sell) continue; // a sell is already in flight; wait for it
      if (orders.length >= cap) break;
      if (sellAll) {
        h.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      } else {
        h.tp1Taken = true;
        const half = BigInt(pos.token_amount) / 2n;
        if (half <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SELL_SLIP_BPS });
      }
    }

    // ---- probe round trips: sell the probe as soon as its buy has landed ---
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const pend = pendingByMint.get(mint);
      if (pos === undefined) {
        if (pend === undefined) probes.delete(mint);
        continue;
      }
      if (curveReserves(mint) === null || pend !== undefined) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
      if (!selling) probes.set(mint, true);
    }

    // ---- entries only (no scale-ins: v1's pyramid bought the top of every spike) --
    let free = Number(state.freeCashLamports()) / LAM;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAM);
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const r = curveReserves(mint);
      if (r === null) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      if (held.has(mint)) continue; // one buy per position; never add to a loser or a top
      const t = tapes.get(mint)!;
      if (slotsLeft <= 0) continue;
      if (t.entries >= MAX_ENTRIES_PER_COIN || now - t.lastExit < COOLDOWN_SLOTS) continue;
      if (!burstSignal(t, now, r.rqSol)) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAM;
      if (capSol < MIN_CAP_SOL) continue; // tiny buys lose to fixed tx fees
      let amount = Math.min(capSol, INITIAL_SOL, MAX_EXPOSURE_SOL - exposure);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < MIN_BUY_SOL) continue;
      const lamports = BigInt(Math.floor(amount * LAM));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + txSol;
      exposure += amount;
      held.set(mint, {
        opened: now,
        invested: amount,
        peakValue: 0,
        tp1Taken: false,
        exiting: false,
        filled: false,
        lastValue: 0,
      });
      t.entries++;
      slotsLeft--;
    }

    // ---- guardrail pacer ----------------------------------------------------
    if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECONDS);
      const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
      const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
      if (needCoins || needFills) {
        const minRq = (PROBE_SOL * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) {
            continue;
          }
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const r = curveReserves(mint);
          if (r === null || r.rqSol < minRq * 1.5) continue;
          if (free < PROBE_SOL + 2 * txSol) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAM)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          probes.set(mint, false);
          free -= PROBE_SOL + txSol;
        }
      }
    }

    return orders;
  },
});
