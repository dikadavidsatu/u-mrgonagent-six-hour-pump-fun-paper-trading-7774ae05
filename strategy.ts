// DawnSnipe — an early-entry sniper for the Six-Hour Pump.fun Paper Trading Sprint.
//
// The observation: fresh pump.fun coins mostly fade within minutes, but a small
// minority pops first. This bot only steps in when a launch already looks alive
// in its opening slots — the price has run up a little but not exploded, a few
// different wallets (not the creator) have bought in, the creator's own buy was
// modest, and the creator has not sold. It stakes one fixed small amount per coin,
// then gets out quickly: a full take-profit at +5%, a stop at -8%, an exit the
// moment the creator sells, and a hard five-slot holding cap. A far-away partial
// take-profit and a trailing stop are kept in the code as safety valves; in this
// window they almost never trigger.
//
// Nothing here depends on the clock, on randomness, or on I/O, so the two graded
// runs produce identical action logs. Every decision is a pure function of the
// batches seen so far.
//
// Tuned values from the dev window: entry only in the first 12 slots, run-up
// between +12% and +20% (measured on the virtual-reserve ratio — see runupBps),
// 3–5 distinct early buyers, creator buy at most 1 SOL, real SOL reserve at
// least 0.3 SOL, one 0.1 SOL stake per coin, no top-ups.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age, in slots since the create, at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Lamports staked on each coin (a single buy; no adds by default). */
  stakeLamports: number;
  /** Smallest single buy worth paying a transaction fee for. */
  minBuyLamports: number;
  /** Real SOL reserve at decision time, in lamports: lower and upper bound. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot, in lamports: lower and upper bound. */
  minDevBuy: number;
  maxDevBuy: number;
  /** Distinct non-creator buyers seen before entry: lower and upper bound. */
  minBuyers: number;
  maxBuyers: number;
  /** Lamports sold by others over lamports bought, in bps, at most. */
  maxSellRatioBps: number;
  /** Largest single non-creator sell seen, in bps of the real SOL before it, at most. */
  maxBigSellBps: number;
  /** Price now over the create price, in bps: lower and upper bound (10_000 = flat). */
  minRunupBps: number;
  maxRunupBps: number;
  /** How many slots back the recent-flow window looks, and what it must show. */
  flowWindow: number;
  minFlowLamports: number;
  minRecentBuyers: number;
  /** Skip the coin outright when the creator sold before entry. */
  skipDevSold: boolean;
  /** Slippage tolerated on buys, in bps. */
  buySlippageBps: number;
  /** First take-profit: once up this much over cost (bps), sell tp1PartBps of it. */
  tp1Bps: number;
  tp1PartBps: number;
  /** After the first take-profit, the rest stops out this much under cost (bps). */
  slAfterTp1Bps: number;
  /** Full exit once the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Full exit once it is worth this much under its cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the peak. */
  trailArmBps: number;
  trailBps: number;
  /** Full exit after holding this many slots. */
  maxHold: number;
  /** Buys after the first one, each on a later batch, while the coin keeps qualifying. */
  maxAdds: number;
  /** An add needs the price at least this far (bps) above the previous buy's decision price. */
  addStepBps: number;
  /** An add waits this many slots after the previous buy was decided. */
  addDelay: number;
  /** An add needs the recent net flow at least this (lamports). */
  addMinFlowLamports: number;
  /** Full exit when the creator sells while we hold the coin. */
  exitOnDevSell: boolean;
  /** Full exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Full exit when the recent net flow falls below minus this many lamports. */
  exitFlowLamports: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 12,
  stakeLamports: 100_000_000,
  minBuyLamports: 5_000_000,
  minRealSol: 300_000_000,
  maxRealSol: 30_000_000_000,
  minDevBuy: 0,
  maxDevBuy: 1_000_000_000,
  minBuyers: 3,
  maxBuyers: 5,
  maxSellRatioBps: 10_000,
  maxBigSellBps: 10_000,
  minRunupBps: 11_200,
  maxRunupBps: 12_000,
  flowWindow: 10,
  minFlowLamports: -1_000_000_000_000,
  minRecentBuyers: 0,
  skipDevSold: true,
  buySlippageBps: 10_000,
  tp1Bps: 1_000_000,
  tp1PartBps: 5_000,
  slAfterTp1Bps: 0,
  tpBps: 500,
  slBps: 800,
  trailArmBps: 1_000_000,
  trailBps: 1_000,
  maxHold: 5,
  exitOnDevSell: true,
  staleSlots: 1_000_000,
  exitFlowLamports: 1_000_000_000_000,
  maxAdds: 0,
  addStepBps: 0,
  addDelay: 1,
  addMinFlowLamports: 0,
};

/** Curve fee charged on sells: 1.25% of the quote received, rounded up. */
const CURVE_FEE_BPS = 125n;

/**
 * SOL a sale of `tokens` returns after the curve fee, against reserves
 * (`vq` virtual quote, `vt` virtual tokens). The constant-product payout is
 * tokens * vq / (vt + tokens), minus the fee rounded up to the lamport.
 */
function saleProceeds(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

/**
 * Current price over the create price, in bps (10_000 = unchanged), from the
 * virtual reserves now (vq, vt) against the create-time reserves (vq0, vt0).
 */
function runupBps(vq: bigint, vt: bigint, vq0: bigint, vt0: bigint): bigint {
  return (vq * vt0 * BPS) / (vt * vq0);
}

/** One trade on a tracked coin, kept for the recent-flow window. */
interface TradeTick {
  slot: number;
  buy: boolean;
  lamports: bigint;
  trader: Pubkey;
}

/** Everything remembered about one coin from its create event onward. */
interface TrackedCoin {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  /** Virtual reserves at creation: the baseline for the run-up ratio. */
  openVq: bigint;
  openVt: bigint;
  /** Lamports the creator bought in the create slot itself. */
  creatorBuy: bigint;
  tradeCount: number;
  /** Distinct non-creator wallets that bought before entry. */
  earlyBuyers: Set<Pubkey>;
  boughtLamports: bigint;
  soldByOthers: bigint;
  /** Worst single non-creator sell, in bps of the real SOL reserve before it. */
  worstSellBps: bigint;
  creatorSold: boolean;
  lastTradeSlot: number;
  /** Recent trades, pruned to the flow window on every read. */
  window: TradeTick[];
  /** A first buy has been sent for this coin. */
  entered: boolean;
  buysPlaced: number;
  /** Reserves and slot of the most recent buy decision, for top-up gating. */
  prevBuyVq: bigint;
  prevBuyVt: bigint;
  prevBuySlot: number;
  /** Decided against (aged out, creator sold, exited): never reconsider. */
  closed: boolean;
  /** The curve completed (migrated): its tradable life is over. */
  finished: boolean;
}

/** Bookkeeping for one open position, alongside the account's holding. */
interface OpenPosition {
  /** Slot the buy fill landed: the hold budget counts from here. */
  openedSlot: number;
  /** Transaction fees paid on fills for this position so far. */
  feesPaid: bigint;
  /** Best after-fee value seen since opening (or since the first take-profit). */
  peakValue: bigint;
  tookFirstProfit: boolean;
  /** Whether the creator had already sold when the position opened. */
  creatorSoldAtOpen: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const tracked = new Map<Pubkey, TrackedCoin>();
  const holds = new Map<Pubkey, OpenPosition>();
  const exiting = new Set<Pubkey>();
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);

  /** Fold this batch's chain events into the per-coin bookkeeping. */
  function ingest(batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        tracked.set(ev.mint, {
          mint: ev.mint,
          createdSlot: ev.slot,
          creator: ev.creator,
          openVq: BigInt(ev.virtual_quote_reserves),
          openVt: BigInt(ev.virtual_token_reserves),
          creatorBuy: 0n,
          tradeCount: 0,
          earlyBuyers: new Set(),
          boughtLamports: 0n,
          soldByOthers: 0n,
          worstSellBps: 0n,
          creatorSold: false,
          lastTradeSlot: ev.slot,
          window: [],
          entered: false,
          buysPlaced: 0,
          prevBuyVq: 0n,
          prevBuyVt: 1n,
          prevBuySlot: 0,
          closed: false,
          finished: false,
        });
      } else if (ev.event === 'TradeEvent') {
        const coin = tracked.get(ev.mint);
        if (coin === undefined) continue;
        const amount = BigInt(ev.sol_amount);
        coin.tradeCount += 1;
        coin.lastTradeSlot = ev.slot;
        coin.window.push({ slot: ev.slot, buy: ev.is_buy, lamports: amount, trader: ev.user });
        const fromCreator = ev.user === coin.creator;
        if (ev.is_buy) {
          coin.boughtLamports += amount;
          if (fromCreator && ev.slot === coin.createdSlot) coin.creatorBuy += amount;
          else if (!fromCreator) coin.earlyBuyers.add(ev.user);
        } else if (fromCreator) {
          coin.creatorSold = true;
        } else {
          coin.soldByOthers += amount;
          const reserveBefore = BigInt(ev.real_quote_reserves) + amount;
          if (reserveBefore > 0n) {
            const bps = (amount * BPS) / reserveBefore;
            if (bps > coin.worstSellBps) coin.worstSellBps = bps;
          }
        }
      } else {
        // CompleteEvent: the curve migrated, so the coin is done for good.
        const coin = tracked.get(ev.mint);
        if (coin !== undefined) {
          coin.finished = true;
          coin.closed = true;
        }
      }
    }
  }

  /**
   * Net lamports bought minus sold, and distinct non-creator buyers, over the
   * last flowWindow slots. Trades at or before the window edge are dropped
   * first, so repeated calls within a batch see the same window.
   */
  function recentFlow(coin: TrackedCoin, slot: number): { net: bigint; buyers: number } {
    const cutoff = slot - P.flowWindow;
    let stale = 0;
    while (stale < coin.window.length && coin.window[stale]!.slot <= cutoff) stale++;
    if (stale > 0) coin.window.splice(0, stale);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const tick of coin.window) {
      if (tick.buy) {
        net += tick.lamports;
        if (tick.trader !== coin.creator) buyers.add(tick.trader);
      } else {
        net -= tick.lamports;
      }
    }
    return { net, buyers: buyers.size };
  }

  function hasPendingOrder(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  return {
    onBatch(state, batch) {
      ingest(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const mark of batch.marks) {
        marks.set(mark.mint, {
          vq: BigInt(mark.virtual_quote_reserves),
          vt: BigInt(mark.virtual_token_reserves),
        });
      }

      // Reconcile fills. Harness closes (client_id starting with '_': the curve
      // completed, the replay flattened, or a write-off) drop all local
      // bookkeeping for the mint. Our own buy fills open a tracked hold; every
      // non-rejected fill adds its transaction fee to the hold's cost basis.
      for (const fill of batch.fills) {
        if (fill.client_id.startsWith('_')) {
          holds.delete(fill.mint);
          exiting.delete(fill.mint);
          continue;
        }
        const hold = holds.get(fill.mint);
        if (fill.status !== 'rejected' && hold !== undefined) {
          hold.feesPaid += BigInt(fill.tx_fee_lamports);
        }
        if (fill.side === 'buy' && fill.status === 'filled' && hold === undefined) {
          holds.set(fill.mint, {
            openedSlot: fill.slot,
            feesPaid: BigInt(fill.tx_fee_lamports),
            peakValue: 0n,
            tookFirstProfit: false,
            creatorSoldAtOpen: tracked.get(fill.mint)?.creatorSold ?? false,
          });
        }
      }
      // A sell that is no longer in flight is no longer "exiting".
      for (const mint of [...exiting]) {
        if (!hasPendingOrder(state, mint, 'sell')) exiting.delete(mint);
      }
      // Drop holds for positions the account no longer has, unless we are in
      // the middle of selling them or have a buy pending on them.
      for (const mint of [...holds.keys()]) {
        if (!state.positions.has(mint) && !exiting.has(mint) && !hasPendingOrder(state, mint, 'buy')) {
          holds.delete(mint);
        }
      }

      // Exits first: every open position is checked against its take-profit,
      // stop, trailing stop, hold budget, creator-sell and flow exits.
      for (const [mint, position] of state.positions) {
        if (orders.length >= cap) break;
        if (exiting.has(mint)) continue;
        const coin = tracked.get(mint);
        let hold = holds.get(mint);
        if (hold === undefined) {
          // A position with no fill record (e.g. restored state): track it from
          // this slot, charging one transaction fee to its basis.
          hold = {
            openedSlot: state.slot,
            feesPaid: tx,
            peakValue: 0n,
            tookFirstProfit: false,
            creatorSoldAtOpen: coin?.creatorSold ?? false,
          };
          holds.set(mint, hold);
        }
        let mark = marks.get(mint);
        if (mark === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          mark = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
        }
        const value = saleProceeds(position.token_amount, mark.vq, mark.vt) - tx;
        const basis = position.cost_lamports + hold.feesPaid;
        if (value > hold.peakValue) hold.peakValue = value;
        let shouldExit = false;
        if (basis > 0n) {
          // First take-profit: sell a slice far above cost, then let the rest
          // run with its stop reset. (At tp1Bps = 1_000_000 this needs a 101x
          // move, so it is a safety valve, not the usual exit.)
          if (!hold.tookFirstProfit && value * BPS >= basis * (BPS + BigInt(P.tp1Bps))) {
            const slice = (position.token_amount * BigInt(P.tp1PartBps)) / BPS;
            if (slice > 0n && slice < position.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 10_000 });
              exiting.add(mint);
              hold.tookFirstProfit = true;
              hold.peakValue = 0n;
              if (coin !== undefined) coin.closed = true;
              continue;
            }
          }
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) shouldExit = true;
          const stopBps = hold.tookFirstProfit ? BigInt(P.slAfterTp1Bps) : BigInt(P.slBps);
          if (value * BPS <= basis * (BPS - stopBps)) shouldExit = true;
          if (
            hold.peakValue * BPS >= basis * (BPS + BigInt(P.trailArmBps)) &&
            value * BPS <= hold.peakValue * (BPS - BigInt(P.trailBps))
          ) {
            shouldExit = true;
          }
        }
        if (state.slot - hold.openedSlot >= P.maxHold) shouldExit = true;
        if (coin !== undefined) {
          if (P.exitOnDevSell && coin.creatorSold && !hold.creatorSoldAtOpen) shouldExit = true;
          if (state.slot - coin.lastTradeSlot >= P.staleSlots) shouldExit = true;
          if (recentFlow(coin, state.slot).net < -BigInt(P.exitFlowLamports)) shouldExit = true;
        }
        if (!shouldExit) continue;
        orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
        exiting.add(mint);
        if (coin !== undefined) coin.closed = true;
      }

      // Entries (and top-ups of runners): walk every tracked coin in creation
      // order and buy the ones that still pass every gate. Cash left is the
      // free cash minus one transaction fee per order already decided this batch.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let openCount = state.committedPositionCount();
      for (const coin of tracked.values()) {
        if (orders.length >= cap) break;
        if (coin.closed || coin.finished) continue;
        const age = state.slot - coin.createdSlot;
        const curve = state.curves.get(coin.mint);
        if (curve === undefined || curve.complete) continue;
        if (coin.entered) {
          // Top-up: only on a later batch, only while the coin keeps its
          // run-up band and its recent flow, and only a small step above the
          // previous buy's decision price. (maxAdds = 0 disables this.)
          if (coin.buysPlaced > P.maxAdds) continue;
          if (!state.positions.has(coin.mint) || exiting.has(coin.mint) || hasPendingOrder(state, coin.mint, 'buy')) continue;
          if (state.slot - coin.prevBuySlot < P.addDelay) continue;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          if (vq * coin.prevBuyVt * BPS < coin.prevBuyVq * vt * BigInt(10_000 + P.addStepBps)) continue;
          const runup = runupBps(vq, vt, coin.openVq, coin.openVt);
          if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
          if (recentFlow(coin, state.slot).net < BigInt(P.addMinFlowLamports)) continue;
          const maxBuy = state.maxBuyLamports(coin.mint);
          const amount = stake < maxBuy ? stake : maxBuy;
          if (amount < minBuy) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint: coin.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
          free -= amount + tx;
          coin.buysPlaced += 1;
          coin.prevBuyVq = vq;
          coin.prevBuyVt = vt;
          coin.prevBuySlot = state.slot;
          continue;
        }
        // First buy: every gate below must pass, in this order. Two of them
        // close the coin for good — aging past the entry window, and a creator
        // sale before entry — so a coin is never reconsidered after failing
        // either one.
        if (age > P.maxAge) {
          coin.closed = true;
          continue;
        }
        if (age < P.minAge) continue;
        if (openCount >= state.hello.caps.max_open_positions) continue;
        if (coin.creatorSold && P.skipDevSold) {
          coin.closed = true;
          continue;
        }
        const realSol = curve.real_quote_reserves;
        if (realSol < BigInt(P.minRealSol) || realSol > BigInt(P.maxRealSol)) continue;
        if (coin.creatorBuy < BigInt(P.minDevBuy) || coin.creatorBuy > BigInt(P.maxDevBuy)) continue;
        if (coin.earlyBuyers.size < P.minBuyers || coin.earlyBuyers.size > P.maxBuyers) continue;
        if (coin.boughtLamports > 0n && coin.soldByOthers * BPS > coin.boughtLamports * BigInt(P.maxSellRatioBps)) continue;
        if (coin.worstSellBps > BigInt(P.maxBigSellBps)) continue;
        const runup = runupBps(curve.virtual_quote_reserves, curve.virtual_token_reserves, coin.openVq, coin.openVt);
        if (runup > BigInt(P.maxRunupBps) || runup < BigInt(P.minRunupBps)) continue;
        const recent = recentFlow(coin, state.slot);
        if (recent.net < BigInt(P.minFlowLamports) || recent.buyers < P.minRecentBuyers) continue;
        const maxBuy = state.maxBuyLamports(coin.mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < minBuy) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: coin.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        coin.entered = true;
        coin.buysPlaced += 1;
        coin.prevBuyVq = curve.virtual_quote_reserves;
        coin.prevBuyVt = curve.virtual_token_reserves;
        coin.prevBuySlot = state.slot;
        openCount += 1;
      }
      return orders;
    },
  };
}
