// Second-Wave Rider — a deterministic paper bot for the pump.fun 6h replay.
//
// The launch candle is a trap: bundled snipers and the creator's own wallets
// make the first seconds look like demand, and whoever buys there provides
// their exit. This bot waits for the second wave instead — a curve that is
// a minute or more old, already holds several SOL of real reserve from many
// distinct buyers, and is still being bought much harder than it is sold
// over the last two minutes, with the price rising but not vertical and
// still near its peak. No creator exit, no single wallet carrying the book.
//
// Round-trip fees run about two and a half percent before slippage and the
// size cap is one percent of real reserve, so stakes stay small (the cap
// usually binds first) and churn is the enemy: one entry per coin, a hard
// stop, most of the position sold into the first solid pop, a trailing
// stop on the rest, and a time stop so a stalled coin cannot park one of
// the five position slots while the six-hour window runs out.
//
// The guardrail wants a round trip of at least 0.01 SOL on at least 20
// coins. If filled coins fall behind the pace a six-hour window needs, the
// entry gate relaxes in stages and the stake shrinks with it, so quota
// trades stay cheap insurance instead of becoming a second strategy.
//
// Deterministic: decisions read only the hello/batch/orders stream, ties
// break by mint address, and there is no randomness, wall clock, or network.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------- sizing
const STAKE_BY_TIER = [80_000_000n, 60_000_000n, 35_000_000n]; // 0.08/0.06/0.035 SOL, 1%-of-reserve cap usually binds
const MIN_STAKE = 25_000_000n; // 0.025 SOL, still 2.5x the round-trip minimum
const CASH_FLOOR = 1_000_000_000n; // never commit the last 1 SOL
const MAX_ENTRIES = 32;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 10_000; // an exit that refuses to fill is the costly one

// ------------------------------------------------------------------- exits
const STOP_RATIO = 0.88; // estimated sell value / cost at or below this: out
const TAKE_PROFIT_RATIO = 1.22; // sell most of it into the first solid pop
const TAKE_PROFIT_SHARE = 0.75;
const TRAIL_ARM = 1.12; // trailing stop arms once up 12% on paper
const TRAIL_GIVEBACK = 0.9; // ...and exits after falling to 90% of peak value
const SOFT_TIME_STOP_SEC = 1_200; // 20 min and not working: recycle the slot
const HARD_TIME_STOP_SEC = 2_100; // 35 min: out regardless
const DEAD_TAPE_SEC = 300; // no trades for 5 min while held: out

// ------------------------------------------------------------------- gates
interface Gate {
  minAgeSec: number;
  maxAgeSec: number;
  minTrades: number;
  minBuyers: number; // distinct buyers over the coin's life
  minReserveSol: number;
  maxReserveSol: number;
  minRecentBuySol: number; // buy SOL in the recent window
  minFlowRatio: number; // buy SOL / sell SOL over the recent window
  minRecentBuyers: number;
  minMomentum: number; // price now / price at window start
  maxMomentum: number;
  minPeakRatio: number; // price must still be at least this share of its peak
  maxWhaleShare: number; // largest single recent buy / all recent buy SOL
}

const GATES: Gate[] = [
  {
    minAgeSec: 45, maxAgeSec: 1_500, minTrades: 18, minBuyers: 12,
    minReserveSol: 5, maxReserveSol: 45, minRecentBuySol: 1.2,
    minFlowRatio: 1.8, minRecentBuyers: 6, minMomentum: 1.04,
    maxMomentum: 1.7, minPeakRatio: 0.85, maxWhaleShare: 0.38,
  },
  {
    minAgeSec: 40, maxAgeSec: 2_700, minTrades: 16, minBuyers: 10,
    minReserveSol: 4, maxReserveSol: 70, minRecentBuySol: 0.9,
    minFlowRatio: 1.6, minRecentBuyers: 5, minMomentum: 1.02,
    maxMomentum: 1.9, minPeakRatio: 0.8, maxWhaleShare: 0.45,
  },
  {
    minAgeSec: 30, maxAgeSec: 5_400, minTrades: 12, minBuyers: 8,
    minReserveSol: 3, maxReserveSol: 120, minRecentBuySol: 0.6,
    minFlowRatio: 1.35, minRecentBuyers: 4, minMomentum: 0.99,
    maxMomentum: 2.2, minPeakRatio: 0.72, maxWhaleShare: 0.55,
  },
];

const RECENT_SEC = 120; // flow window for entries
const FLIP_SEC = 60; // flow-flip window for exits
const TAPE_KEEP_SEC = 400;

interface TapeTrade {
  t: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  createdAt: number; // block time of CreateEvent, -1 if first seen trading
  creator: string;
  creatorSold: boolean;
  trades: number;
  buyers: Set<string>;
  tape: TapeTrade[];
  pricePoints: { t: number; p: number }[];
  peakPrice: number;
  lastTradeAt: number;
  entered: boolean;
}

interface Held {
  mint: string;
  enteredAt: number;
  peakRatio: number;
  tookProfit: boolean;
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const filledCoins = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let entriesSent = 0;
let firstSeenAt = -1;
let nowSec = 0;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Estimated SOL received selling `tokens`, curve fees deducted, impact included. */
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  const tk = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (vq * tk) / (vt + tk);
  return (gross * 0.9875) / 1e9; // ~95+30 bps curve fees on the way out
}

function recentStats(coin: Coin, windowSec: number) {
  let buySol = 0;
  let sellSol = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  for (let i = coin.tape.length - 1; i >= 0; i--) {
    const tr = coin.tape[i];
    if (tr.t < nowSec - windowSec) break;
    if (tr.buy) {
      buySol += tr.sol;
      buyers.add(tr.user);
      if (tr.sol > biggestBuy) biggestBuy = tr.sol;
    } else {
      sellSol += tr.sol;
    }
  }
  return { buySol, sellSol, buyers: buyers.size, biggestBuy };
}

function priceAgo(coin: Coin, windowSec: number): number {
  let p = 0;
  for (const pt of coin.pricePoints) {
    if (pt.t <= nowSec - windowSec) p = pt.p;
    else break;
  }
  if (p === 0 && coin.pricePoints.length > 0) p = coin.pricePoints[0].p;
  return p;
}

/** 0 = selective, 1/2 = relaxed because the 20-coin guardrail pace is behind. */
function currentTier(): number {
  if (firstSeenAt < 0) return 0;
  const elapsed = nowSec - firstSeenAt;
  const done = filledCoins.size;
  // Pace for a six-hour window: 24 coins by hour five, roughly linear.
  const expected = (elapsed / 18_000) * 24;
  if (elapsed > 9_000 && done < 10) return 2;
  if (elapsed > 14_400 && done < 16) return 2;
  if (done + 3 < expected) return 1;
  return 0;
}

function passesGate(state: BotState, coin: Coin, gate: Gate): number {
  // Returns a score > 0 when the coin passes, 0 when it does not.
  if (coin.entered || coin.creatorSold) return 0;
  if (coin.createdAt < 0) return 0;
  const age = nowSec - coin.createdAt;
  if (age < gate.minAgeSec || age > gate.maxAgeSec) return 0;
  if (coin.trades < gate.minTrades || coin.buyers.size < gate.minBuyers) return 0;
  const curve = state.curves.get(coin.mint);
  if (!curve || curve.complete) return 0;
  const reserveSol = Number(curve.real_quote_reserves) / 1e9;
  if (reserveSol < gate.minReserveSol || reserveSol > gate.maxReserveSol) return 0;
  const price = priceOf(state, coin.mint);
  if (price <= 0 || coin.peakPrice <= 0) return 0;
  if (price < gate.minPeakRatio * coin.peakPrice) return 0;
  const base = priceAgo(coin, RECENT_SEC);
  if (base <= 0) return 0;
  const momentum = price / base;
  if (momentum < gate.minMomentum || momentum > gate.maxMomentum) return 0;
  const r = recentStats(coin, RECENT_SEC);
  if (r.buySol < gate.minRecentBuySol || r.buyers < gate.minRecentBuyers) return 0;
  if (r.buySol < gate.minFlowRatio * Math.max(r.sellSol, 0.05)) return 0;
  if (r.biggestBuy > gate.maxWhaleShare * r.buySol) return 0;
  return r.buySol * Math.min(momentum, 1.5) * (1 + r.buyers / 20);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const e of batch.events) {
      const t = e.block_time ?? nowSec;
      if (t > nowSec) nowSec = t;
      if (firstSeenAt < 0 && t > 0) firstSeenAt = t;
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = {
          mint: e.mint, createdAt: -1, creator: '', creatorSold: false,
          trades: 0, buyers: new Set(), tape: [], pricePoints: [],
          peakPrice: 0, lastTradeAt: t, entered: false,
        };
        coins.set(e.mint, coin);
      }
      if (e.event === 'CreateEvent') {
        coin.createdAt = t;
        coin.creator = e.creator;
        coin.lastTradeAt = t;
      } else if (e.event === 'TradeEvent') {
        coin.trades += 1;
        coin.lastTradeAt = t;
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        coin.tape.push({ t, buy: e.is_buy, sol, user: e.user });
        if (e.is_buy && coin.buyers.size < 400) coin.buyers.add(e.user);
        if (!e.is_buy && coin.creator && e.user === coin.creator) coin.creatorSold = true;
        const p = priceOf(state, e.mint);
        if (p > 0) {
          if (p > coin.peakPrice) coin.peakPrice = p;
          const last = coin.pricePoints[coin.pricePoints.length - 1];
          if (!last || t - last.t >= 5) coin.pricePoints.push({ t, p });
        }
        touched.add(e.mint);
        // Prune old tape so a long window stays cheap.
        while (coin.tape.length > 0 && coin.tape[0].t < nowSec - TAPE_KEEP_SEC) coin.tape.shift();
        while (coin.pricePoints.length > 1 && coin.pricePoints[0].t < nowSec - TAPE_KEEP_SEC) {
          coin.pricePoints.shift();
        }
      }
    }

    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        if (BigInt(f.quote_lamports) >= 10_000_000n) filledCoins.add(f.mint);
        if (!held.has(f.mint)) {
          held.set(f.mint, {
            mint: f.mint, enteredAt: nowSec, peakRatio: 1,
            tookProfit: false, sellPending: false,
          });
        }
      }
      if (f.side === 'sell') {
        const h = held.get(f.mint);
        if (h) h.sellPending = false;
      }
    }

    const maxOrders = state.hello.caps.max_orders_per_batch;

    // ------------------------------------------------------------- exits
    for (const [mint, h] of [...held]) {
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount === 0n) {
        held.delete(mint);
        continue;
      }
      if (h.sellPending || orders.length >= maxOrders) continue;
      const curve = state.curves.get(mint);
      if (curve?.complete) continue; // the replay closes it at final reserves
      const costSol = Number(pos.cost_lamports) / 1e9;
      if (costSol <= 0) continue;
      const valueSol = sellValueSol(state, mint, pos.token_amount);
      const ratio = valueSol / costSol;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const coin = coins.get(mint);
      const ageHeld = nowSec - h.enteredAt;

      let sellShare = 0;
      if (!h.tookProfit && ratio >= TAKE_PROFIT_RATIO) {
        sellShare = TAKE_PROFIT_SHARE;
        h.tookProfit = true;
      } else if (ratio <= STOP_RATIO) {
        sellShare = 1;
      } else if (h.peakRatio >= TRAIL_ARM && ratio <= TRAIL_GIVEBACK * h.peakRatio) {
        sellShare = 1;
      } else if (coin?.creatorSold) {
        sellShare = 1;
      } else if (ageHeld >= HARD_TIME_STOP_SEC) {
        sellShare = 1;
      } else if (ageHeld >= SOFT_TIME_STOP_SEC && ratio < 1.05) {
        sellShare = 1;
      } else if (coin && nowSec - coin.lastTradeAt >= DEAD_TAPE_SEC && ageHeld >= 120) {
        sellShare = 1;
      } else if (coin && ageHeld >= 60) {
        const flip = recentStats(coin, FLIP_SEC);
        if (flip.sellSol > 0.8 && flip.sellSol > 1.5 * flip.buySol) sellShare = 1;
      }
      if (sellShare > 0) {
        const tokens = sellShare >= 1
          ? pos.token_amount
          : (pos.token_amount * BigInt(Math.round(sellShare * 100))) / 100n;
        if (tokens > 0n) {
          orders.push({
            side: 'sell', mint, token_amount: tokens,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          h.sellPending = true;
        }
      }
    }

    // ------------------------------------------------------------- entries
    const slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slots > 0 && entriesSent < MAX_ENTRIES && orders.length < maxOrders) {
      const tier = currentTier();
      const gate = GATES[tier];
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (held.has(mint)) continue;
        const coin = coins.get(mint);
        if (!coin) continue;
        const score = passesGate(state, coin, gate);
        if (score > 0) candidates.push({ mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let free = state.freeCashLamports() - CASH_FLOOR;
      let room = Math.min(slots, maxOrders - orders.length);
      for (const cand of candidates) {
        if (room <= 0 || entriesSent >= MAX_ENTRIES) break;
        const cap = state.maxBuyLamports(cand.mint);
        const target = STAKE_BY_TIER[tier];
        const amount = cap < target ? cap : target;
        if (amount < MIN_STAKE) continue;
        if (free < amount + state.txFeeLamports()) break;
        orders.push({
          side: 'buy', mint: cand.mint, quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        const coin = coins.get(cand.mint);
        if (coin) coin.entered = true;
        entriesSent += 1;
        free -= amount + state.txFeeLamports();
        room -= 1;
      }
    }

    return orders;
  },
});
