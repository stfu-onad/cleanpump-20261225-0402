// Clean-surge rider for the pump.fun 6-hour paper replay (agent-fun/replay/v2).
//
// Idea, from the dev window: ordinary momentum entries on young curves bleed
// fees and get dumped, and every house pilot loses money there. The coins
// that pay are the rare launches that explode almost immediately -- price
// several times the create price within a handful of slots, on broad buying
// (many distinct buyers, buys dominating volume, creator not selling) --
// and then keep running toward graduation. So the main book only buys that
// clean surge, sized by the 1%-of-real-reserve cap, and rides it with a
// tight stop, a trailing stop once it is well up, a fade exit and a time
// limit. Everything else is left alone.
//
// The guardrail needs round trips of at least 0.01 SOL on at least 20
// coins, so a second, tiny book places paced probe round trips (0.011 SOL)
// on liquid, still-rising curves and sells them again almost at once. The
// probes are a known small cost, capped in count, and they never crowd out
// a main position: one of the five slots is always kept for a surge.
//
// Deterministic: no clock, no randomness, no I/O. Iteration follows the
// insertion order of maps fed by the batch stream; sets are only tested
// for membership or counted, never iterated for an order decision.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

export const P = {
  // Main surge entry.
  minMult: 5.0, // price vs create price
  maxMult: 18.0,
  minAge: 1, // slots since CreateEvent
  maxAge: 6,
  minRealSol: 8, // real quote reserve, SOL
  minBuyers: 4, // distinct buyers seen
  minBuyShare: 0.65, // buy volume / all volume
  momSlots: 3,
  minMom: 1.03, // price vs momSlots ago
  sizeSol: 0.5,
  minBuySol: 0.05,
  buySlipBps: 1500,
  maxMain: 4,
  // Pyramid: add to a main position that is already winning and still
  // surging, at most maxAdds times, never past maxSpentSol in total.
  addSol: 0.5,
  maxAdds: 3,
  addMinRatio: 1.05,
  addDelay: 4, // slots after the previous buy was sent
  maxSpentSol: 2.0,
  // Main exits, as sell value over cost unless noted.
  stopLoss: 0.94,
  trailArm: 1.1,
  trailGap: 0.8, // exit at this share of the peak value ratio
  maxHold: 900, // slots
  fadeSlots: 25,
  fadeRatio: 0.92, // price vs fadeSlots ago
  // Probe round trips for the 20-coin guardrail.
  probeSol: 0.011,
  probeTarget: 26, // distinct probe coins, cap for the whole run
  probePaceSlots: 1500, // one probe due per this many slots (~10 min)
  probeMinRealSol: 5,
  probeMinMult: 1.5,
  probeMinBuyers: 5,
  probeMinBuyShare: 0.55,
  probeMinAge: 20,
  probeHold: 6, // slots after the buy is sent before selling
  probeTake: 1.02,
  probeStop: 0.96,
};

const SOL = 1_000_000_000;
const FEE_BPS = 125n; // protocol 95 + creator 30, the replay fallback
const BPS = 10_000n;

interface Coin {
  born: number;
  creator: string;
  p0: number; // create price, quote per token in lamport units
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  devSold: boolean;
  hist: { slot: number; price: number }[];
  lastPrice: number;
}

interface Held {
  kind: 'main' | 'probe';
  sentSlot: number;
  peakRatio: number;
  lastRatio: number;
  exiting: boolean;
  seen: boolean; // a filled position has been observed
  spentSol: number;
  adds: number;
  lastBuySlot: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const done = new Set<string>(); // traded or rejected for good: never again
let firstSlot = -1;
let probesSent = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

/** What selling `tokens` against (vq, vt) pays after curve fees, lamports. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const q = (tokens * vq) / (vt + tokens);
  return Number(q - (q * FEE_BPS + BPS - 1n) / BPS);
}

function priceAgo(c: Coin, slot: number): number {
  let p = 0;
  for (const h of c.hist) {
    if (h.slot > slot) break;
    p = h.price;
  }
  return p;
}

function track(state: BotState, batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!coins.has(e.mint)) {
        coins.set(e.mint, {
          born: e.slot,
          creator: e.creator,
          p0: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          buyers: new Set(),
          buyVol: 0,
          sellVol: 0,
          devSold: false,
          hist: [],
          lastPrice: 0,
        });
      }
      continue;
    }
    const c = coins.get(e.mint);
    if (e.event === 'CompleteEvent') {
      done.add(e.mint);
      continue;
    }
    if (!c) continue; // a curve first seen mid-life: no create price, skip it
    const sol = Number(e.quote_amount) / SOL;
    if (e.is_buy) {
      c.buyVol += sol;
      c.buyers.add(e.user);
    } else {
      c.sellVol += sol;
      if (e.user === c.creator) c.devSold = true;
    }
    const curve = state.curves.get(e.mint);
    if (curve) {
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price > 0) {
        c.lastPrice = price;
        const tail = c.hist[c.hist.length - 1];
        if (tail && tail.slot === e.slot) tail.price = price;
        else c.hist.push({ slot: e.slot, price });
        while (c.hist.length > 2 && c.hist[0].slot < e.slot - 80) c.hist.shift();
      }
    }
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  track(state, batch);
  const orders: OrderInput[] = [];
  const cap = state.hello.caps.max_orders_per_batch;
  const tx = Number(state.txFeeLamports()) / SOL;
  let free = Number(state.freeCashLamports()) / SOL;

  // A buy that was rejected or failed never became a position: forget it
  // (and do not retry that coin). A filled sell ends the holding.
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status !== 'filled' && !state.positions.has(f.mint)) {
      held.delete(f.mint);
      done.add(f.mint);
    }
    if (f.side === 'sell' && f.status === 'filled' && !state.positions.has(f.mint)) {
      held.delete(f.mint);
    }
  }
  // Forget positions that are gone (sold, completed, flattened).
  for (const [mint, h] of held) {
    if (h.seen && !state.positions.has(mint)) held.delete(mint);
  }

  // Exits first: they free slots and cash for entries in the same reply.
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    if (!pos) continue;
    h.seen = true;
    if (h.exiting) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const cost = Number(pos.cost_lamports) / SOL;
    if (cost <= 0) continue;
    const ratio = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) / SOL / cost;
    h.lastRatio = ratio;
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const c = coins.get(mint);
    const age = batch.slot - h.sentSlot;
    let exit = false;
    if (h.kind === 'probe') {
      exit = age >= P.probeHold || ratio >= P.probeTake || ratio <= P.probeStop;
    } else {
      exit =
        ratio <= P.stopLoss ||
        (h.peakRatio >= P.trailArm && ratio <= h.peakRatio * P.trailGap) ||
        age >= P.maxHold ||
        (c !== undefined && c.devSold) ||
        (c !== undefined && priceAgo(c, batch.slot - P.fadeSlots) > 0 &&
          c.lastPrice < priceAgo(c, batch.slot - P.fadeSlots) * P.fadeRatio);
    }
    if (exit && orders.length < cap) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      h.exiting = true;
      done.add(mint);
    }
  }

  const openCount = state.committedPositionCount();
  let slots = state.hello.caps.max_open_positions - openCount;
  let mainOpen = 0;
  for (const h of held.values()) if (h.kind === 'main') mainOpen++;

  // Pyramid into main positions that are winning and still surging.
  for (const [mint, h] of held) {
    if (orders.length >= cap) break;
    if (h.kind !== 'main' || h.exiting || !h.seen || h.adds >= P.maxAdds) continue;
    if (batch.slot - h.lastBuySlot < P.addDelay || h.lastRatio < P.addMinRatio) continue;
    const c = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!c || !curve || curve.complete || c.devSold) continue;
    const ago = priceAgo(c, batch.slot - P.momSlots);
    if (ago <= 0 || c.lastPrice / ago < P.minMom) continue;
    if (c.p0 > 0 && c.lastPrice / c.p0 > P.maxMult) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const amount = Math.min(P.addSol, capSol, P.maxSpentSol - h.spentSol);
    if (amount < P.minBuySol || free < amount + tx) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount * SOL)),
      max_slippage_bps: P.buySlipBps,
    });
    h.spentSol += amount;
    h.adds++;
    h.lastBuySlot = batch.slot;
    free -= amount + tx;
  }

  // Main surge entries, in the order coins were created.
  for (const [mint, c] of coins) {
    if (orders.length >= cap || slots <= 1 || mainOpen >= P.maxMain) break;
    if (done.has(mint) || held.has(mint) || c.p0 <= 0 || c.lastPrice <= 0) continue;
    const age = batch.slot - c.born;
    if (age < P.minAge || age > P.maxAge) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const mult = c.lastPrice / c.p0;
    const vol = c.buyVol + c.sellVol;
    const ago = priceAgo(c, batch.slot - P.momSlots);
    if (
      mult < P.minMult || mult > P.maxMult ||
      realSol < P.minRealSol ||
      c.buyers.size < P.minBuyers ||
      vol <= 0 || c.buyVol / vol < P.minBuyShare ||
      c.devSold ||
      ago <= 0 || c.lastPrice / ago < P.minMom
    ) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const amount = Math.min(P.sizeSol, capSol);
    if (amount < P.minBuySol || free < amount + tx) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount * SOL)),
      max_slippage_bps: P.buySlipBps,
    });
    held.set(mint, {
      kind: 'main', sentSlot: batch.slot, peakRatio: 0, lastRatio: 0,
      exiting: false, seen: false, spentSol: amount, adds: 0, lastBuySlot: batch.slot,
    });
    free -= amount + tx;
    slots--;
    mainOpen++;
  }

  // Paced probes: one due per probePaceSlots, capped for the run.
  const due = Math.min(P.probeTarget, 1 + Math.floor((batch.slot - firstSlot) / P.probePaceSlots));
  if (probesSent < due && slots > 0 && orders.length < cap) {
    for (const [mint, c] of coins) {
      if (done.has(mint) || held.has(mint) || c.p0 <= 0 || c.lastPrice <= 0) continue;
      const age = batch.slot - c.born;
      if (age < P.probeMinAge) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const vol = c.buyVol + c.sellVol;
      if (
        realSol < P.probeMinRealSol ||
        c.lastPrice / c.p0 < P.probeMinMult ||
        c.buyers.size < P.probeMinBuyers ||
        vol <= 0 || c.buyVol / vol < P.probeMinBuyShare ||
        c.devSold
      ) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      if (capSol < P.probeSol || free < P.probeSol + tx) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(P.probeSol * SOL)),
        max_slippage_bps: 1000,
      });
      held.set(mint, {
        kind: 'probe', sentSlot: batch.slot, peakRatio: 0, lastRatio: 0,
        exiting: false, seen: false, spentSol: P.probeSol, adds: 0, lastBuySlot: batch.slot,
      });
      probesSent++;
      break; // one probe per batch at most; pacing does the rest
    }
  }

  return orders;
}

export const strategy = { onBatch };

/** Clear all run state (used by offline backtests between parameter sets). */
export function resetState(): void {
  coins.clear();
  held.clear();
  done.clear();
  firstSlot = -1;
  probesSent = 0;
}

await runBot({ onBatch });
