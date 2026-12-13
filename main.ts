// Pump Sprint 6h: selective broad-flow momentum on pump.fun bonding curves.
// Protocol: agent-fun/replay/v2. The harness sends hello, then one batch per
// slot; this bot answers every batch with exactly one reply line of orders.
// Deterministic: no clock, no environment, no Math.random. All timing comes
// from slot numbers and event timestamps inside the batch stream.
//
// Idea in one line: only buy young curves where many distinct wallets are
// pushing net SOL in and price is rising but not yet parabolic, size by
// conviction under the 1%-of-real-reserve cap, and leave mechanically
// (take-profit, trailing stop, stop-loss, time stop, flow-death exit).
// A pacing ladder relaxes the filters only if the 20-distinct-mint
// guardrail is at risk, and a drawdown brake shrinks size long before the
// 50% drawdown guardrail could ever bind.

import { createInterface } from 'node:readline';

const SOL = 1_000_000_000;
const MIN_BUY = 20_000_000n; // 0.02 SOL, safely above the 0.01 round-trip floor
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;
const WINDOW_SEC = 6 * 3600; // the final replay window

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface PriceTick {
  slot: number;
  price: number;
}

interface MintState {
  createdSlot: number;
  creator: string;
  creatorSoldSlot: number; // last slot the creator sold; -1 = never
  virtualQuote: bigint;
  virtualToken: bigint;
  realQuote: bigint;
  complete: boolean;
  lastSlot: number;
  ticks: TradeTick[];
  prices: PriceTick[];
}

interface Holding {
  tokens: bigint;
  cost: bigint;
}

type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

const mints = new Map<string, MintState>();
const positions = new Map<string, Holding>();
const entrySlot = new Map<string, number>();
const peakPnl = new Map<string, number>();
const pending = new Map<string, { mint: string; side: string; slot: number }>();
const boughtDistinct = new Set<string>();
const banned = new Set<string>(); // exited once: never re-enter, fresh mints are plentiful

let cash = 10n * BigInt(SOL);
let startTs = 0;
let nowTs = 0;
let nowSlot = 0;
let orderSeq = 0;
let peakEquity = 10 * SOL;

function mintState(mint: string, slot: number): MintState {
  let m = mints.get(mint);
  if (!m) {
    m = {
      createdSlot: slot,
      creator: '',
      creatorSoldSlot: -1,
      virtualQuote: 0n,
      virtualToken: 0n,
      realQuote: 0n,
      complete: false,
      lastSlot: slot,
      ticks: [],
      prices: [],
    };
    mints.set(mint, m);
  }
  return m;
}

function priceOf(m: MintState): number {
  if (m.virtualToken === 0n) return 0;
  return Number(m.virtualQuote) / Number(m.virtualToken); // lamports per token unit
}

function prune(m: MintState): void {
  const cutoff = nowSlot - 1400;
  while (m.ticks.length > 0 && m.ticks[0].slot < cutoff) m.ticks.shift();
  while (m.prices.length > 2 && m.prices[0].slot < cutoff) m.prices.shift();
}

interface Flow {
  trades: number;
  buyVol: number;
  sellVol: number;
  uniqueBuyers: number;
  buyRatio: number;
  netInflow: number;
  topBuyerShare: number; // largest single wallet's share of buy volume
}

function flow(m: MintState, slots: number): Flow {
  const cutoff = nowSlot - slots;
  let trades = 0;
  let buyVol = 0;
  let sellVol = 0;
  const perBuyer = new Map<string, number>();
  for (const t of m.ticks) {
    if (t.slot < cutoff) continue;
    trades++;
    if (t.buy) {
      buyVol += t.sol;
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellVol += t.sol;
    }
  }
  let top = 0;
  for (const v of perBuyer.values()) if (v > top) top = v;
  const total = buyVol + sellVol;
  return {
    trades,
    buyVol,
    sellVol,
    uniqueBuyers: perBuyer.size,
    buyRatio: total > 0 ? buyVol / total : 0,
    netInflow: buyVol - sellVol,
    topBuyerShare: buyVol > 0 ? top / buyVol : 1,
  };
}

function priceChange(m: MintState, slots: number): number {
  if (m.prices.length < 2) return 0;
  const now = m.prices[m.prices.length - 1].price;
  let base = m.prices[0].price;
  for (const p of m.prices) {
    if (p.slot >= nowSlot - slots) {
      base = p.price;
      break;
    }
    base = p.price;
  }
  return base > 0 ? now / base - 1 : 0;
}

function equityLamports(): number {
  let eq = Number(cash);
  for (const [mint, h] of positions) {
    const m = mints.get(mint);
    if (m) eq += Number(h.tokens) * priceOf(m) * 0.9875; // net of sell-side fees
  }
  return eq;
}

function freeCash(): bigint {
  let free = cash;
  for (const p of pending.values()) {
    free -= 105_000n; // base + priority fee per in-flight order
    if (p.side === 'buy') free -= 400_000_000n; // conservative reserve per pending buy
  }
  return free;
}

function committedCount(): number {
  const set = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') set.add(p.mint);
  return set.size;
}

function hasPending(mint: string, side: string): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}

// Relaxation ladder: 0 = full selectivity. Only climbs when the distinct-mint
// guardrail (20 round trips) is behind pace for the elapsed window.
function relaxLevel(): number {
  const elapsed = startTs > 0 ? nowTs - startTs : 0;
  const distinct = boughtDistinct.size;
  if (elapsed > 15_000 && distinct < 20) return 3;
  if (elapsed > 9_000 && distinct < 13) return 2;
  if (elapsed > 4_500 && distinct < 7) return 1;
  return 0;
}

interface Candidate {
  mint: string;
  score: number;
  sizeLamports: bigint;
}

function evaluate(mint: string, m: MintState, relax: number, sizeScale: number): Candidate | null {
  if (m.complete || positions.has(mint) || banned.has(mint) || hasPending(mint, 'buy')) return null;
  if (nowSlot - m.lastSlot > 25) return null; // flow must be live right now
  const age = nowSlot - m.createdSlot;
  const reserveSol = Number(m.realQuote) / SOL;
  const f = flow(m, 450);
  const recent = flow(m, 120);
  const mom = priceChange(m, 450);
  const momRecent = priceChange(m, 120);

  const minReserve = [4, 3, 2, 1.2][relax];
  const minBuyers = [8, 6, 5, 3][relax];
  const minRatio = [0.68, 0.63, 0.58, 0.52][relax];
  const minNet = [1.5, 1.0, 0.6, 0.25][relax];
  const maxAge = [1800, 2600, 3600, 5400][relax];

  if (age < 12 || age > maxAge) return null; // skip the first chaotic seconds and stale curves
  if (reserveSol < minReserve || reserveSol > 72) return null; // real depth, not near migration
  if (f.trades < 12 || f.uniqueBuyers < minBuyers) return null; // broad flow, not one wallet
  if (f.buyRatio < minRatio || f.netInflow < minNet) return null;
  if (recent.buyRatio < 0.55 || recent.netInflow <= 0) return null; // still being bought now
  if (f.topBuyerShare > 0.45) return null; // one wallet painting the tape is not broad flow
  if (m.creatorSoldSlot >= 0 && nowSlot - m.creatorSoldSlot < 900) return null; // creator dumping: veto
  if (mom < 0.08 || mom > 1.35) return null; // rising, but not already parabolic
  if (momRecent < -0.03 || momRecent > 0.65) return null; // no falling knife, no vertical chase

  const score =
    f.buyRatio * 2.2 +
    Math.min(f.uniqueBuyers, 30) / 30 +
    Math.min(f.netInflow, 8) / 8 +
    Math.min(mom, 0.8) +
    Math.min(reserveSol, 40) / 80;

  // Size by conviction, hard-capped by the house rule: buys on one mint in
  // one reply may spend at most 1% of its real SOL reserve.
  const cap = (m.realQuote * 95n) / 10_000n;
  // Relaxed-ladder entries are guardrail probes, not conviction trades: keep
  // them small so reaching 20 distinct mints never costs real PnL.
  const convictionSol =
    relax >= 2 ? 0.04 : relax === 1 ? 0.09 + Math.min(score, 4.5) * 0.04 : 0.1 + Math.min(score, 4.5) * 0.075;
  let size = BigInt(Math.floor(convictionSol * SOL * sizeScale));
  if (size > cap) size = cap;
  const cashCap = freeCash() / 3n;
  if (size > cashCap) size = cashCap;
  if (size < MIN_BUY) return null;
  return { mint, score, sizeLamports: size };
}

function decide(): Order[] {
  const orders: Order[] = [];
  const equity = equityLamports();
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  // ---- exits first: mechanical, no hoping ----
  for (const [mint, h] of positions) {
    const m = mints.get(mint);
    if (!m || m.complete || hasPending(mint, 'sell')) continue;
    const value = Number(h.tokens) * priceOf(m) * 0.9875;
    const pnl = h.cost > 0n ? value / Number(h.cost) - 1 : 0;
    const peak = Math.max(peakPnl.get(mint) ?? pnl, pnl);
    peakPnl.set(mint, peak);
    const held = nowSlot - (entrySlot.get(mint) ?? nowSlot);
    const recent = flow(m, 150);
    const flowDead = recent.sellVol > recent.buyVol * 1.6 && recent.sellVol > 0.8;

    let exit = false;
    const elapsedNow = startTs > 0 ? nowTs - startTs : 0;
    if (elapsedNow > WINDOW_SEC - 600) exit = true; // endgame: flatten ourselves, not at any price
    else if (pnl >= 0.42) exit = true; // hard take-profit: bank the sprint move
    else if (peak >= 0.18 && pnl <= peak - 0.12) exit = true; // trailing stop off the peak
    else if (pnl <= -0.16) exit = true; // stop-loss
    else if (flowDead && pnl < 0.1) exit = true; // buyers left; leave with them
    else if (held > 750 && pnl < 0.04) exit = true; // time stop: dead money recycles
    else if (held > 2400) exit = true; // hard time cap

    if (exit && orders.length < MAX_ORDERS) {
      const id = `s${++orderSeq}`;
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: h.tokens.toString(),
        max_slippage_bps: 1000, // exit certainty beats a slightly better fill
      });
      pending.set(id, { mint, side: 'sell', slot: nowSlot });
    }
  }

  // ---- entries ----
  const elapsed = startTs > 0 ? nowTs - startTs : 0;
  const quotaShort = boughtDistinct.size < 20;
  const tooLate = elapsed > WINDOW_SEC - 900 && !quotaShort;
  if (!tooLate && committedCount() < MAX_POSITIONS) {
    // Drawdown brake: shrink early, probe-only deep, never near the 50% rail.
    let sizeScale = 1;
    if (drawdown > 0.1) sizeScale = 0.55;
    if (drawdown > 0.2) sizeScale = 0.3;
    if (drawdown > 0.32 && !quotaShort) sizeScale = 0;

    if (sizeScale > 0) {
      const relax = relaxLevel();
      const candidates: Candidate[] = [];
      for (const [mint, m] of mints) {
        const c = evaluate(mint, m, relax, sizeScale);
        if (c) candidates.push(c);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let opened = 0;
      for (const c of candidates) {
        if (opened >= 2 || committedCount() >= MAX_POSITIONS || orders.length >= MAX_ORDERS) break;
        if (c.sizeLamports > freeCash()) continue;
        const id = `b${++orderSeq}`;
        orders.push({
          side: 'buy',
          client_id: id,
          mint: c.mint,
          quote_lamports: c.sizeLamports.toString(),
          max_slippage_bps: 600,
        });
        pending.set(id, { mint: c.mint, side: 'buy', slot: nowSlot });
        opened++;
      }
    }
  }
  return orders;
}

function applyBatch(batch: any): void {
  nowSlot = batch.slot;
  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    if (f.status === 'filled' && f.side === 'buy') boughtDistinct.add(f.mint);
    if (f.status === 'filled' && f.side === 'sell') banned.add(f.mint);
  }
  cash = BigInt(batch.account.cash_lamports);
  const seen = new Set<string>();
  for (const p of batch.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    seen.add(p.mint);
    if (!positions.has(p.mint)) {
      entrySlot.set(p.mint, nowSlot);
      peakPnl.set(p.mint, -1);
    }
    positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
  }
  for (const mint of [...positions.keys()]) {
    if (!seen.has(mint)) {
      positions.delete(mint);
      entrySlot.delete(mint);
      peakPnl.delete(mint);
      banned.add(mint);
    }
  }
  for (const mark of batch.marks ?? []) {
    const m = mintState(mark.mint, mark.slot);
    m.virtualQuote = BigInt(mark.virtual_quote_reserves);
    m.virtualToken = BigInt(mark.virtual_token_reserves);
    m.realQuote = BigInt(mark.real_quote_reserves);
  }
  for (const e of batch.events ?? []) {
    const ts = Number(e.timestamp ?? 0);
    if (ts > 0) {
      if (startTs === 0) startTs = ts;
      if (ts > nowTs) nowTs = ts;
    }
    if (e.event === 'CreateEvent') {
      const m = mintState(e.mint, e.slot);
      m.createdSlot = e.slot;
      m.creator = String(e.creator ?? e.user ?? '');
      m.virtualQuote = BigInt(e.virtual_quote_reserves);
      m.virtualToken = BigInt(e.virtual_token_reserves);
      m.realQuote = 0n;
      m.lastSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const m = mintState(e.mint, e.slot);
      m.virtualQuote = BigInt(e.virtual_quote_reserves);
      m.virtualToken = BigInt(e.virtual_token_reserves);
      m.realQuote = BigInt(e.real_quote_reserves);
      m.lastSlot = e.slot;
      if (!e.is_buy && m.creator && String(e.user) === m.creator) m.creatorSoldSlot = e.slot;
      m.ticks.push({
        slot: e.slot,
        buy: Boolean(e.is_buy),
        sol: Number(BigInt(e.quote_amount ?? e.sol_amount)) / SOL,
        user: String(e.user),
      });
      const p = priceOf(m);
      if (p > 0) m.prices.push({ slot: e.slot, price: p });
      prune(m);
    } else if (e.event === 'CompleteEvent') {
      mintState(e.mint, e.slot).complete = true;
    }
  }
  // Expire stale pending orders so a lost fill never blocks a mint forever.
  for (const [id, p] of pending) if (nowSlot - p.slot > 60) pending.delete(id);
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    cash = BigInt(msg.capital.lamports);
    peakEquity = Number(cash);
  } else if (msg.type === 'batch') {
    applyBatch(msg);
    const orders = decide();
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
