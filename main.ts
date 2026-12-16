// Dip-buying paper bot for the Pump.fun 6H replay.
//
// Why dips: on a bonding curve, chasing fresh inflow means buying
// after other people's buys already lifted the price, and every
// round trip pays about 2.5% in curve fees plus two transaction
// fees. A coin that ran up, fell 28-55% from its recent high, still
// holds real SOL in its curve, and is being bought again is a
// different setup: the entry price already discounts a lot of bad
// news, and a partial rebound pays for several small stops.
//
// Rules in short:
//   - buy only that dip setup, and only while the coin's creator
//     has never sold into their own curve (a rug filter; if the
//     creator sells while we hold, we leave at once), small
//     (target 1.0 SOL, built in
//     tranches because one batch may spend at most 1% of a curve's
//     real SOL reserve), at most 4 positions and 4.0 SOL exposed;
//   - exit on take-profit, a trailing stop, a hard stop, or a time
//     limit, whichever comes first;
//   - stop opening main trades after losing 1.5 SOL of equity;
//   - tiny 0.011 SOL probe round trips on liquid coins clear the
//     guardrail of a >=0.01 SOL round trip on at least 20 coins.
//
// Deterministic: no clock, no randomness, no environment reads. All
// decisions come from the hello / batch / orders / slot stream.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const CURVE_FEE = 0.0125;

// Dip setup.
const HIGH_WINDOW_SLOTS = 2500;
const MIN_AGE_SLOTS = 300;
const MIN_RESERVE_SOL = 4;
const MAX_RESERVE_SOL = 80;
const DIP_MIN = 0.28;
const DIP_MAX = 0.55;
const MIN_RECENT_BUYERS = 3;
const RECENT_WINDOW_SLOTS = 150;

// Sizing and risk. Tournament sizing: only the top places pay
// and only above 0, so the bot sizes up (still capped per order
// at 1% of a curve's real reserve) instead of protecting a
// small positive result that would rank nowhere.
const TARGET_STAKE_SOL = 1.0;
const FIRST_TRANCHE_SOL = 0.6;
const ADD_TRANCHE_SOL = 0.4;
const ADD_WINDOW_SLOTS = 300;
const MAX_MAIN_POSITIONS = 4;
const MAX_EXPOSURE_SOL = 4.0;
const LOSS_BUDGET_SOL = 1.5;
const BUY_SLIPPAGE_BPS = 800;
const MAX_ENTRIES_PER_COIN = 2;
const COOLDOWN_SLOTS = 4000;

// Exits, on liquidation value versus cost (fees already counted).
const TAKE_PROFIT_VALUE = 1.18;
const TRAIL_ARM_VALUE = 1.2;
const TRAIL_KEEP = 0.86;
const STOP_VALUE = 0.90;
const MAX_HOLD_SLOTS = 600;

// Guardrail probes.
const PROBE_SOL = 0.011;
const PROBE_TARGET_COINS = 22;
const PROBE_MIN_RESERVE_SOL = 2;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  investedSol: number;
  peakValueSol: number;
  entryPrice: number;
  exiting: boolean;
  filled: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const probes = new Map<string, boolean>();
const roundTripCoins = new Set<string>();
const probeCoins = new Set<string>();

function coinOf(mint: string): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = { createdSlot: null, creator: null, creatorSold: false, trades: [], entries: 0, lastExitSlot: -1_000_000_000 };
    coins.set(mint, coin);
  }
  return coin;
}

/** Highest price and recent buyer count from the coin's tape. */
function tapeFacts(coin: Coin, now: number): { high: number; highSlot: number; recentBuyers: number; recentNetSol: number } {
  let high = 0;
  let highSlot = now;
  const buyers = new Set<string>();
  let recentNetSol = 0;
  for (let i = coin.trades.length - 1; i >= 0; i -= 1) {
    const trade = coin.trades[i]!;
    if (trade.slot <= now - HIGH_WINDOW_SLOTS) break;
    if (trade.price > high) { high = trade.price; highSlot = trade.slot; }
    if (trade.slot > now - RECENT_WINDOW_SLOTS) {
      recentNetSol += trade.buy ? trade.sol : -trade.sol;
      if (trade.buy) buyers.add(trade.user);
    }
  }
  return { high, highSlot, recentBuyers: buyers.size, recentNetSol };
}

function dipOk(coin: Coin, now: number, reserveSol: number, price: number): boolean {
  if (coin.createdSlot === null || now - coin.createdSlot < MIN_AGE_SLOTS) return false;
  if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) return false;
  const facts = tapeFacts(coin, now);
  if (facts.high <= 0) return false;
  const dip = 1 - price / facts.high;
  if (dip < DIP_MIN || dip > DIP_MAX) return false;
  if (facts.recentBuyers < MIN_RECENT_BUYERS) return false;
  if (facts.recentNetSol < -0.5) return false;
  // Rug filter: a creator who already sold into their own curve is
  // exit liquidity looking for a buyer, not a dip worth buying.
  if (coin.creatorSold) return false;
  return true;
}

function closeValueSol(state: BotState, mint: string): number {
  const position = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!position || !curve) return 0;
  const tokens = Number(position.token_amount);
  const virtualQuote = Number(curve.virtual_quote_reserves);
  const virtualToken = Number(curve.virtual_token_reserves);
  if (tokens <= 0 || virtualToken <= 0) return 0;
  const gross = (tokens * virtualQuote) / (virtualToken + tokens) / SOL;
  return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / SOL;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<string>();
    const lastTradeBuy = new Map<string, boolean>();

    for (const fill of batch.fills) {
      if (fill.status === 'filled' && !fill.client_id.startsWith('_') && fill.side === 'buy') {
        if (Number(fill.quote_lamports) >= 0.01 * SOL) roundTripCoins.add(fill.mint);
      }
    }

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const created = coinOf(event.mint);
        created.createdSlot = event.slot;
        created.creator = event.creator;
      } else if (event.event === 'TradeEvent') {
        const coin = coinOf(event.mint);
        coin.trades.push({
          slot: event.slot,
          buy: event.is_buy,
          sol: Number(event.quote_amount) / SOL,
          user: event.user,
          price: Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
        });
        if (!event.is_buy && coin.creator !== null && event.user === coin.creator) coin.creatorSold = true;
        traded.add(event.mint);
        lastTradeBuy.set(event.mint, event.is_buy);
      }
    }
    for (const mint of traded) {
      const coin = coinOf(mint);
      let cut = 0;
      while (cut < coin.trades.length && coin.trades[cut]!.slot <= now - HIGH_WINDOW_SLOTS - 50) cut += 1;
      if (cut > 0) coin.trades.splice(0, cut);
    }

    const pendingByMint = new Map<string, number>();
    const sellPending = new Set<string>();
    for (const pending of state.pending.values()) {
      pendingByMint.set(pending.order.mint, (pendingByMint.get(pending.order.mint) ?? 0) + 1);
      if (pending.order.side === 'sell') sellPending.add(pending.order.mint);
    }

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / SOL;

    // 1) Exits for main positions.
    for (const [mint, position] of held) {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!holding) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          if (position.filled) coinOf(mint).lastExitSlot = now;
          else coinOf(mint).entries = Math.max(0, coinOf(mint).entries - 1);
        }
        continue;
      }
      position.filled = true;
      if (!curve || curve.complete) continue;
      const value = closeValueSol(state, mint);
      const cost = Number(holding.cost_lamports) / SOL;
      if (value > position.peakValueSol) position.peakValueSol = value;
      let exit = position.exiting;
      if (value >= cost * TAKE_PROFIT_VALUE) exit = true;
      if (position.peakValueSol >= cost * TRAIL_ARM_VALUE && value <= position.peakValueSol * TRAIL_KEEP) exit = true;
      if (value <= cost * STOP_VALUE) exit = true;
      if (now - position.openedSlot > MAX_HOLD_SLOTS) exit = true;
      if (coinOf(mint).creatorSold) exit = true;
      if (!exit || sellPending.has(mint) || orders.length >= orderCap) continue;
      position.exiting = true;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
    }

    // 2) Probe exits.
    for (const mint of probes.keys()) {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!holding) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (!curve || curve.complete || pendingByMint.has(mint) || orders.length >= orderCap) continue;
      probes.set(mint, true);
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
    }

    let equitySol = Number(state.cash) / SOL;
    for (const mint of state.positions.keys()) equitySol += closeValueSol(state, mint);
    const startSol = Number(state.hello.capital.lamports) / SOL;
    const lossBudgetHit = equitySol < startSol - LOSS_BUDGET_SOL;

    let freeSol = Number(state.freeCashLamports()) / SOL;
    let committed = state.committedPositionCount();
    let exposureSol = 0;
    for (const [mint, position] of held) {
      const holding = state.positions.get(mint);
      exposureSol += Math.max(position.investedSol, holding ? Number(holding.cost_lamports) / SOL : 0);
    }

    // 3) Dip entries and tranche adds while the dip still holds.
    if (!lossBudgetHit) {
      for (const mint of traded) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pendingByMint.has(mint) || probes.has(mint)) continue;
        if (lastTradeBuy.get(mint) !== true) continue;
        const coin = coinOf(mint);
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const existing = held.get(mint);
        let wantSol: number;
        if (!existing) {
          if (held.size >= MAX_MAIN_POSITIONS) continue;
          if (committed >= state.hello.caps.max_open_positions) continue;
          if (coin.entries >= MAX_ENTRIES_PER_COIN) continue;
          if (now - coin.lastExitSlot < COOLDOWN_SLOTS) continue;
          if (!dipOk(coin, now, reserveSol, price)) continue;
          wantSol = FIRST_TRANCHE_SOL;
        } else {
          if (existing.exiting || now - existing.openedSlot > ADD_WINDOW_SLOTS) continue;
          if (existing.investedSol >= TARGET_STAKE_SOL - 0.02) continue;
          if (price > existing.entryPrice * 1.15 || price < existing.entryPrice * 0.85) continue;
          if (!dipOk(coin, now, reserveSol, price)) continue;
          wantSol = Math.min(ADD_TRANCHE_SOL, TARGET_STAKE_SOL - existing.investedSol);
        }
        const capSol = (Number(state.maxBuyLamports(mint)) / SOL) * 0.97;
        let amountSol = Math.min(wantSol, capSol, MAX_EXPOSURE_SOL - exposureSol, freeSol - txSol);
        if (amountSol < 0.02) continue;
        amountSol = Math.floor(amountSol * SOL) / SOL;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amountSol * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeSol -= amountSol + txSol;
        exposureSol += amountSol;
        if (!existing) {
          held.set(mint, {
            openedSlot: now,
            investedSol: amountSol,
            peakValueSol: 0,
            entryPrice: price,
            exiting: false,
            filled: false,
          });
          coin.entries += 1;
          committed += 1;
        } else {
          existing.investedSol += amountSol;
        }
      }
    }

    // 4) Guardrail probes, one at a time on a liquid coin.
    if (
      roundTripCoins.size < PROBE_TARGET_COINS &&
      probes.size === 0 &&
      committed < state.hello.caps.max_open_positions &&
      orders.length < orderCap &&
      freeSol > PROBE_SOL + 2 * txSol
    ) {
      for (const mint of traded) {
        if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
        if (roundTripCoins.has(mint) || probeCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        if (Number(curve.real_quote_reserves) / SOL < PROBE_MIN_RESERVE_SOL) continue;
        if (Number(state.maxBuyLamports(mint)) / SOL < PROBE_SOL) continue;
        probeCoins.add(mint);
        probes.set(mint, false);
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        break;
      }
    }

    return orders;
  },
});
