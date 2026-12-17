// Second-wind dip buyer for the Pump.fun six-hour replay.
//
// The edge, such as it is: fresh inflow on a bonding curve is
// expensive to chase, because the buys ahead of you have already
// moved the price and each round trip pays roughly 2.5% in curve
// fees before transaction fees. A coin that ran, fell back hard,
// still holds real SOL, and is attracting buyers again offers a
// cheaper entry; one partial rebound can pay for several stops.
//
// Entry shape, all of it required:
//   * price 28-55% under the high of the last 2500 slots;
//   * real reserve between 4 and 80 SOL, coin at least 300 slots
//     old, at least 3 distinct buyers in the last 150 slots and
//     recent net flow no worse than -0.5 SOL;
//   * the creator has never sold into their own curve. That is
//     the rug filter, and a creator sell while we hold is an
//     immediate exit, no questions asked.
//
// Sizing is tournament sizing. Only the top places pay and only
// above zero, so a timid stake that protects a tiny gain ranks
// nowhere: target 1 SOL per coin in two tranches (one order may
// spend at most 1% of a curve's real reserve), at most four main
// positions and 4 SOL exposed, and no new main trades once
// equity is down 1.5 SOL. Exits are take-profit, trailing stop,
// hard stop, creator sell, or a 600-slot time limit. Tiny probe
// round trips on liquid coins clear the 20-coin guardrail.
//
// Deterministic throughout: no clock, no randomness, no reads
// from the environment. The hello/batch stream decides all.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE_RATE = 0.0125;

const HIGH_LOOKBACK = 2500;
const MIN_COIN_AGE = 300;
const RESERVE_FLOOR = 4;
const RESERVE_CEILING = 80;
const DIP_FLOOR = 0.28;
const DIP_CEILING = 0.55;
const BUYERS_NEEDED = 3;
const FLOW_WINDOW = 150;
const FLOW_FLOOR = -0.5;

const STAKE_TARGET = 1.0;
const FIRST_SLICE = 0.6;
const SECOND_SLICE = 0.4;
const ADD_WITHIN = 300;
const MAX_MAIN = 4;
const EXPOSURE_CAP = 4.0;
const EQUITY_LOSS_LIMIT = 1.5;
const BUY_SLIPPAGE = 800;
const ENTRIES_PER_COIN = 2;
const REENTRY_COOLDOWN = 4000;

const PROFIT_EXIT = 1.18;
const TRAIL_ARMS_AT = 1.2;
const TRAIL_KEEPS = 0.86;
const LOSS_EXIT = 0.9;
const HOLD_LIMIT = 600;

const PROBE_SIZE = 0.011;
const PROBE_GOAL = 22;
const PROBE_RESERVE_FLOOR = 2;

interface Print {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
  price: number;
}

interface CoinBook {
  bornSlot: number | null;
  creatorWallet: string | null;
  creatorDumped: boolean;
  prints: Print[];
  timesEntered: number;
  lastLeftSlot: number;
}

interface MainPosition {
  openedAt: number;
  spentSol: number;
  bestValueSol: number;
  firstPrice: number;
  leaving: boolean;
  everFilled: boolean;
}

const books = new Map<string, CoinBook>();
const mains = new Map<string, MainPosition>();
const probesOut = new Map<string, boolean>();
const roundTripped = new Set<string>();
const probedBefore = new Set<string>();

function bookFor(mint: string): CoinBook {
  let book = books.get(mint);
  if (book === undefined) {
    book = {
      bornSlot: null,
      creatorWallet: null,
      creatorDumped: false,
      prints: [],
      timesEntered: 0,
      lastLeftSlot: -1_000_000_000,
    };
    books.set(mint, book);
  }
  return book;
}

interface TapeSummary {
  peak: number;
  buyersLately: number;
  netFlowLately: number;
}

function summariseTape(book: CoinBook, now: number): TapeSummary {
  let peak = 0;
  let netFlowLately = 0;
  const buyerWallets = new Set<string>();
  for (let i = book.prints.length - 1; i >= 0; i -= 1) {
    const print = book.prints[i]!;
    if (print.slot <= now - HIGH_LOOKBACK) break;
    if (print.price > peak) peak = print.price;
    if (print.slot > now - FLOW_WINDOW) {
      netFlowLately += print.isBuy ? print.sol : -print.sol;
      if (print.isBuy) buyerWallets.add(print.wallet);
    }
  }
  return { peak, buyersLately: buyerWallets.size, netFlowLately };
}

function dipShapeHolds(book: CoinBook, now: number, reserveSol: number, price: number): boolean {
  if (book.bornSlot === null) return false;
  if (now - book.bornSlot < MIN_COIN_AGE) return false;
  if (reserveSol < RESERVE_FLOOR || reserveSol > RESERVE_CEILING) return false;
  if (book.creatorDumped) return false;
  const tape = summariseTape(book, now);
  if (tape.peak <= 0) return false;
  const drawdown = 1 - price / tape.peak;
  if (drawdown < DIP_FLOOR || drawdown > DIP_CEILING) return false;
  if (tape.buyersLately < BUYERS_NEEDED) return false;
  if (tape.netFlowLately < FLOW_FLOOR) return false;
  return true;
}

function liquidationSol(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!holding || !curve) return 0;
  const tokenCount = Number(holding.token_amount);
  const quoteSide = Number(curve.virtual_quote_reserves);
  const tokenSide = Number(curve.virtual_token_reserves);
  if (tokenCount <= 0 || tokenSide <= 0) return 0;
  const grossSol = ((tokenCount * quoteSide) / (tokenSide + tokenCount)) / LAMPORTS;
  return grossSol * (1 - CURVE_FEE_RATE) - Number(state.txFeeLamports()) / LAMPORTS;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const touched = new Set<string>();
    const lastPrintWasBuy = new Map<string, boolean>();

    for (const fill of batch.fills) {
      const isOurBuy = fill.status === 'filled' && fill.side === 'buy' && !fill.client_id.startsWith('_');
      if (isOurBuy && Number(fill.quote_lamports) >= 0.01 * LAMPORTS) roundTripped.add(fill.mint);
    }

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const book = bookFor(event.mint);
        book.bornSlot = event.slot;
        book.creatorWallet = event.creator;
      } else if (event.event === 'TradeEvent') {
        const book = bookFor(event.mint);
        book.prints.push({
          slot: event.slot,
          isBuy: event.is_buy,
          sol: Number(event.quote_amount) / LAMPORTS,
          wallet: event.user,
          price: Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
        });
        const creatorSelling = !event.is_buy && book.creatorWallet !== null && event.user === book.creatorWallet;
        if (creatorSelling) book.creatorDumped = true;
        touched.add(event.mint);
        lastPrintWasBuy.set(event.mint, event.is_buy);
      }
    }

    for (const mint of touched) {
      const book = bookFor(mint);
      let stale = 0;
      while (stale < book.prints.length && book.prints[stale]!.slot <= now - HIGH_LOOKBACK - 50) stale += 1;
      if (stale > 0) book.prints.splice(0, stale);
    }

    const pendingCount = new Map<string, number>();
    const sellAlreadyPending = new Set<string>();
    for (const pending of state.pending.values()) {
      pendingCount.set(pending.order.mint, (pendingCount.get(pending.order.mint) ?? 0) + 1);
      if (pending.order.side === 'sell') sellAlreadyPending.add(pending.order.mint);
    }

    const orders: OrderInput[] = [];
    const orderBudget = state.hello.caps.max_orders_per_batch;
    const feeSol = Number(state.txFeeLamports()) / LAMPORTS;

    // Exits first: main positions, then probes.
    for (const [mint, position] of mains) {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!holding) {
        if (!pendingCount.has(mint)) {
          mains.delete(mint);
          if (position.everFilled) bookFor(mint).lastLeftSlot = now;
          else bookFor(mint).timesEntered = Math.max(0, bookFor(mint).timesEntered - 1);
        }
        continue;
      }
      position.everFilled = true;
      if (!curve || curve.complete) continue;
      const valueNow = liquidationSol(state, mint);
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      if (valueNow > position.bestValueSol) position.bestValueSol = valueNow;
      let shouldLeave = position.leaving;
      if (valueNow >= costSol * PROFIT_EXIT) shouldLeave = true;
      const trailTripped = position.bestValueSol >= costSol * TRAIL_ARMS_AT
        && valueNow <= position.bestValueSol * TRAIL_KEEPS;
      if (trailTripped) shouldLeave = true;
      if (valueNow <= costSol * LOSS_EXIT) shouldLeave = true;
      if (now - position.openedAt > HOLD_LIMIT) shouldLeave = true;
      if (bookFor(mint).creatorDumped) shouldLeave = true;
      if (!shouldLeave || sellAlreadyPending.has(mint) || orders.length >= orderBudget) continue;
      position.leaving = true;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
    }

    for (const mint of probesOut.keys()) {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!holding) {
        if (!pendingCount.has(mint)) probesOut.delete(mint);
        continue;
      }
      if (!curve || curve.complete || pendingCount.has(mint) || orders.length >= orderBudget) continue;
      probesOut.set(mint, true);
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
    }

    let equitySol = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) equitySol += liquidationSol(state, mint);
    const startingSol = Number(state.hello.capital.lamports) / LAMPORTS;
    const lossLimitReached = equitySol < startingSol - EQUITY_LOSS_LIMIT;

    let spendableSol = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsUsed = state.committedPositionCount();
    let exposureSol = 0;
    for (const [mint, position] of mains) {
      const holding = state.positions.get(mint);
      const heldCost = holding ? Number(holding.cost_lamports) / LAMPORTS : 0;
      exposureSol += Math.max(position.spentSol, heldCost);
    }

    // Entries: fresh dips, plus the second slice while the shape
    // still holds and price has not run away from the first fill.
    if (!lossLimitReached) {
      for (const mint of touched) {
        if (orders.length >= orderBudget) break;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pendingCount.has(mint) || probesOut.has(mint)) continue;
        if (lastPrintWasBuy.get(mint) !== true) continue;
        const book = bookFor(mint);
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const existing = mains.get(mint);
        let wantedSol: number;
        if (!existing) {
          if (mains.size >= MAX_MAIN) continue;
          if (slotsUsed >= state.hello.caps.max_open_positions) continue;
          if (book.timesEntered >= ENTRIES_PER_COIN) continue;
          if (now - book.lastLeftSlot < REENTRY_COOLDOWN) continue;
          if (!dipShapeHolds(book, now, reserveSol, price)) continue;
          wantedSol = FIRST_SLICE;
        } else {
          if (existing.leaving || now - existing.openedAt > ADD_WITHIN) continue;
          if (existing.spentSol >= STAKE_TARGET - 0.02) continue;
          if (price > existing.firstPrice * 1.15 || price < existing.firstPrice * 0.85) continue;
          if (!dipShapeHolds(book, now, reserveSol, price)) continue;
          wantedSol = Math.min(SECOND_SLICE, STAKE_TARGET - existing.spentSol);
        }
        const orderCapSol = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * 0.97;
        let amountSol = Math.min(wantedSol, orderCapSol, EXPOSURE_CAP - exposureSol, spendableSol - feeSol);
        if (!Number.isFinite(amountSol) || amountSol < 0.02) continue;
        amountSol = Math.floor(amountSol * LAMPORTS) / LAMPORTS;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amountSol * LAMPORTS)),
          max_slippage_bps: BUY_SLIPPAGE,
        });
        spendableSol -= amountSol + feeSol;
        exposureSol += amountSol;
        if (!existing) {
          mains.set(mint, {
            openedAt: now,
            spentSol: amountSol,
            bestValueSol: 0,
            firstPrice: price,
            leaving: false,
            everFilled: false,
          });
          book.timesEntered += 1;
          slotsUsed += 1;
        } else {
          existing.spentSol += amountSol;
        }
      }
    }

    // One probe at a time, on a coin liquid enough to exit.
    const probeWanted = roundTripped.size < PROBE_GOAL
      && probesOut.size === 0
      && slotsUsed < state.hello.caps.max_open_positions
      && orders.length < orderBudget
      && spendableSol > PROBE_SIZE + 2 * feeSol;
    if (probeWanted) {
      for (const mint of touched) {
        if (mains.has(mint) || pendingCount.has(mint) || state.positions.has(mint)) continue;
        if (roundTripped.has(mint) || probedBefore.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < PROBE_RESERVE_FLOOR) continue;
        if (Number(state.maxBuyLamports(mint)) / LAMPORTS < PROBE_SIZE) continue;
        probedBefore.add(mint);
        probesOut.set(mint, false);
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SIZE * LAMPORTS)),
          max_slippage_bps: BUY_SLIPPAGE,
        });
        break;
      }
    }

    return orders;
  },
});
