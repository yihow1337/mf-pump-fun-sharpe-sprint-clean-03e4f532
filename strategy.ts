// The strategy: a paced, fee-aware limit scalper for the pump.fun replay.
//
// What the dev window says about this market, and why the bot is shaped the way it is:
//
//   * A round trip costs 247 bps of curve fees (95 + 30 bps each way) plus the base and priority fee
//     on every order sent. Nothing recovers that, so every lamport of notional traded is a lamport
//     at risk of the fee.
//   * Forward returns after a signal are negative in every bucket measured on the dev sample
//     (momentum, buy pressure, holder counts, curve maturity, coin age), at every horizon from 60 to
//     5400 slots, and the drift gets worse the longer a position is held (about -1.4% per 60 slots
//     unconditionally). Shorts are disabled, so there is no edge to lean on: the only sound play is a
//     small, strictly bounded footprint.
//   * A rejected order pays nothing at all - no curve fee, no tx fee. So `max_slippage_bps: 0` is a
//     free limit order: a buy fills only at or below the price the bot decided on, a take-profit sell
//     only at or above it, and a retry next batch costs nothing. Every exit the bot *wants* is taken
//     at a price it has already checked; only stops and timeouts pay slippage.
//   * Ranking is the hourly Sharpe ratio, so the point is an even trickle of small, closed trips
//     rather than one big position: entries are paced per elapsed hour and capped per hour, which
//     also spreads realized PnL across the hourly marks instead of lumping it into one.
//   * The guardrails are binary (a round trip of at least 0.01 SOL on at least 20 distinct coins, max
//     drawdown 50%), so the bot tracks its own counted round trips and relaxes into a catch-up mode
//     when it falls behind the pace it needs to clear 20 coins well before the window ends.

import { buyTokens, sellProceeds, spotPrice, type FeeBps, type Reserves } from './curve.ts';
import type { Batch, ChainEvent, Done, Hello, Order, Strategy } from './protocol.ts';
import { BPS } from './protocol.ts';

// ---------------------------------------------------------------- tuning

/** Smallest buy that makes a round trip count toward the 20-coin guardrail (0.01 SOL), plus margin. */
const MIN_BUY_LAMPORTS = 10_400_000n;
/** Largest buy, whatever the curve could take: the footprint stays a rounding error of the capital. */
const MAX_BUY_LAMPORTS = 150_000_000n;
/** Buy this share (bps) of the curve's real quote reserve; the harness rejects anything over 100. */
const SIZE_BPS = 80n;
/** A curve needs this much real quote reserve before MIN_BUY_LAMPORTS fits under the size cap. */
const MIN_RESERVE_LAMPORTS = (MIN_BUY_LAMPORTS * BPS) / SIZE_BPS;

/** Trailing window (slots) the entry signal is measured over. */
const WINDOW_SLOTS = 150;
/** Distinct wallets that must have traded the coin inside the window. */
const MIN_TRADERS = 4;
/** A mild pullback is the least bad entry on the dev sample: between these, in bps, over the window. */
const DIP_MIN_BPS = 100n;
const DIP_MAX_BPS = 1_500n;

/** Take profit once closing the position clears its cost by this much, net of every fee. */
const TAKE_PROFIT_BPS = 1_200n;
/** Give up once closing it would return this much less than its cost. */
const STOP_LOSS_BPS = 1_200n;
/** Hold no longer than this many slots: the drift is the dominant cost of patience. */
const MAX_HOLD_SLOTS = 400;
/** Slippage allowed on an exit that has to happen (stop, timeout, end of patience). */
const EXIT_SLIPPAGE_BPS = 800;
/** Slippage allowed on a catch-up entry, which has to fill to keep the coin count on pace. */
const CATCHUP_SLIPPAGE_BPS = 150;

/** New positions opened per elapsed hour, and over the whole run. */
const ENTRIES_PER_HOUR = 6;
const MAX_ENTRIES = 34;
/** Counted round trips the guardrail asks for, with headroom over the 20 required. */
const TRIP_TARGET = 24;
/** Round trips the bot wants on the books by hour h: behind this, it switches to catch-up. */
const paceTarget = (hour: number): number => Math.min(TRIP_TARGET, 4 + 4 * hour);

const SECONDS_PER_HOUR = 3600;

// ---------------------------------------------------------------- per-coin state

interface Trade {
  slot: number;
  price: bigint;
  user: string;
}

interface Coin {
  mint: string;
  reserves: Reserves;
  reservesSlot: number;
  createdSlot: number;
  complete: boolean;
  /** Trades inside the trailing window, oldest first. */
  recent: Trade[];
  /** The bot has opened a position on it: one round trip per coin, so the coin count grows fastest. */
  used: boolean;
}

interface Held {
  mint: string;
  tokens: bigint;
  cost: bigint;
  openedSlot: number;
  /** A sell is in flight for it: do not stack another. */
  selling: boolean;
}

export class Scalper implements Strategy {
  private feeBps: FeeBps = { protocol: 95n, creator: 30n };
  private txFee = 105_000n;
  private maxOpen = 5;
  private maxOrders = 16;
  private sizeBps = SIZE_BPS;

  private readonly coins = new Map<string, Coin>();
  private readonly held = new Map<string, Held>();
  /** client_id -> mint of a buy still in flight (it holds an open-position slot). */
  private readonly pendingBuys = new Map<string, string>();
  private readonly pendingSells = new Map<string, string>();

  private firstBlockTime: number | null = null;
  private blockTime: number | null = null;
  private slot = -1;
  private cash = 0n;
  private nextId = 1;

  /** Coins whose buy fills have paid at least the guardrail's floor, and whose trip has closed. */
  private countedTrips = 0;
  private entries = 0;
  private entriesThisHour = 0;
  private hour = 0;
  /** mint -> lamports its buy fills paid, while the position is open. */
  private readonly bought = new Map<string, bigint>();

  onHello(hello: Hello): void {
    this.feeBps = { protocol: BigInt(hello.fees.protocol_bps_fallback), creator: BigInt(hello.fees.creator_bps_fallback) };
    this.txFee = BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
    this.maxOpen = hello.caps.max_open_positions;
    this.maxOrders = hello.caps.max_orders_per_batch;
    // Stay a little under the harness's own per-reply size cap so a buy is never rejected for size.
    const cap = BigInt(hello.caps.max_order_bps_of_real_reserve);
    this.sizeBps = cap < SIZE_BPS ? (cap * 4n) / 5n : SIZE_BPS;
    this.cash = BigInt(hello.capital.lamports);
  }

  onBatch(batch: Batch): Order[] {
    this.slot = batch.slot;
    this.applyFills(batch);
    this.applyAccount(batch);
    this.applyMarks(batch);
    const touched = this.applyEvents(batch.events);
    this.rollHour();
    const orders: Order[] = [];
    this.addExits(orders);
    this.addEntries(orders, touched);
    return orders.length > this.maxOrders ? orders.slice(0, this.maxOrders) : orders;
  }

  onDone(_done: Done): void {
    // Nothing to do: the harness has already flattened whatever was open.
  }

  // ---------------------------------------------------------------- book-keeping

  private applyFills(batch: Batch): void {
    for (const f of batch.fills) {
      this.pendingBuys.delete(f.client_id);
      this.pendingSells.delete(f.client_id);
      if (f.side === 'buy') {
        if (f.status === 'filled') {
          const paid = BigInt(f.quote_lamports);
          this.bought.set(f.mint, (this.bought.get(f.mint) ?? 0n) + paid);
        }
      } else if (f.status === 'filled') {
        // A sell fill (the bot's own, or a harness close) ends the round trip on that coin.
        const paid = this.bought.get(f.mint);
        if (paid !== undefined) {
          if (paid >= 10_000_000n) this.countedTrips++;
          this.bought.delete(f.mint);
        }
      }
    }
  }

  private applyAccount(batch: Batch): void {
    this.cash = BigInt(batch.account.cash_lamports);
    const seen = new Set<string>();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens <= 0n) continue;
      seen.add(p.mint);
      const prior = this.held.get(p.mint);
      if (prior === undefined) {
        this.held.set(p.mint, { mint: p.mint, tokens, cost: BigInt(p.cost_lamports), openedSlot: batch.slot, selling: false });
      } else {
        prior.tokens = tokens;
        prior.cost = BigInt(p.cost_lamports);
      }
    }
    for (const mint of [...this.held.keys()]) if (!seen.has(mint)) this.held.delete(mint);
    for (const h of this.held.values()) h.selling = [...this.pendingSells.values()].includes(h.mint);
  }

  private applyMarks(batch: Batch): void {
    for (const m of batch.marks) {
      const coin = this.coins.get(m.mint);
      if (coin === undefined || m.slot < coin.reservesSlot) continue;
      coin.reserves = {
        vq: BigInt(m.virtual_quote_reserves),
        vt: BigInt(m.virtual_token_reserves),
        rq: BigInt(m.real_quote_reserves),
        rt: BigInt(m.real_token_reserves),
      };
      coin.reservesSlot = m.slot;
    }
  }

  /** Fold this slot's events in; returns the coins that traded, the only entry candidates. */
  private applyEvents(events: ChainEvent[]): Coin[] {
    const touched: Coin[] = [];
    for (const e of events) {
      if (e.event === 'CreateEvent') {
        this.coins.set(e.mint, {
          mint: e.mint,
          reserves: { vq: BigInt(e.virtual_quote_reserves), vt: BigInt(e.virtual_token_reserves), rq: 0n, rt: BigInt(e.real_token_reserves) },
          reservesSlot: e.slot,
          createdSlot: e.slot,
          complete: false,
          recent: [],
          used: false,
        });
      } else if (e.event === 'TradeEvent') {
        const coin = this.coins.get(e.mint);
        if (coin === undefined) continue;
        coin.reserves = {
          vq: BigInt(e.virtual_quote_reserves),
          vt: BigInt(e.virtual_token_reserves),
          rq: BigInt(e.real_quote_reserves),
          rt: BigInt(e.real_token_reserves),
        };
        coin.reservesSlot = e.slot;
        coin.recent.push({ slot: e.slot, price: spotPrice(coin.reserves), user: e.user });
        const cutoff = e.slot - WINDOW_SLOTS;
        let drop = 0;
        while (drop < coin.recent.length - 1 && coin.recent[drop]!.slot < cutoff) drop++;
        if (drop > 0) coin.recent.splice(0, drop);
        if (!touched.includes(coin)) touched.push(coin);
      } else {
        const coin = this.coins.get(e.mint);
        if (coin !== undefined) coin.complete = true;
      }
      if (e.block_time !== null) {
        if (this.firstBlockTime === null) this.firstBlockTime = e.block_time;
        if (this.blockTime === null || e.block_time > this.blockTime) this.blockTime = e.block_time;
      }
    }
    return touched;
  }

  private rollHour(): void {
    if (this.firstBlockTime === null || this.blockTime === null) return;
    const hour = Math.floor((this.blockTime - this.firstBlockTime) / SECONDS_PER_HOUR);
    if (hour > this.hour) {
      this.hour = hour;
      this.entriesThisHour = 0;
    }
  }

  // ---------------------------------------------------------------- exits

  private addExits(orders: Order[]): void {
    for (const h of this.held.values()) {
      if (h.selling) continue;
      const coin = this.coins.get(h.mint);
      if (coin === undefined) continue;
      const proceeds = sellProceeds(h.tokens, coin.reserves, this.feeBps);
      const target = h.cost + (h.cost * TAKE_PROFIT_BPS) / BPS + 2n * this.txFee;
      const floor = h.cost - (h.cost * STOP_LOSS_BPS) / BPS;
      const aged = this.slot - h.openedSlot >= MAX_HOLD_SLOTS;
      if (proceeds >= target) {
        // A free limit order: it fills at or above the price just checked, or not at all.
        orders.push({ side: 'sell', client_id: this.id(), mint: h.mint, token_amount: h.tokens.toString(), max_slippage_bps: 0 });
      } else if (coin.complete) {
        continue; // the harness closes a completed curve itself; an order on it is rejected
      } else if (proceeds <= floor || aged) {
        orders.push({ side: 'sell', client_id: this.id(), mint: h.mint, token_amount: h.tokens.toString(), max_slippage_bps: EXIT_SLIPPAGE_BPS });
      }
      if (orders.length >= this.maxOrders) return;
    }
    for (const o of orders) if (o.side === 'sell') this.pendingSells.set(o.client_id, o.mint);
  }

  // ---------------------------------------------------------------- entries

  private addEntries(orders: Order[], touched: Coin[]): void {
    const open = this.held.size + this.pendingBuys.size;
    let room = this.maxOpen - open;
    if (room <= 0 || this.entries >= MAX_ENTRIES || orders.length >= this.maxOrders) return;
    if (this.entriesThisHour >= ENTRIES_PER_HOUR) return;
    const behind = this.countedTrips + open < paceTarget(this.hour);
    for (const coin of touched) {
      if (room <= 0 || orders.length >= this.maxOrders) break;
      if (coin.used || coin.complete || this.held.has(coin.mint)) continue;
      const size = this.buySize(coin);
      if (size === 0n) continue;
      if (!this.signal(coin, behind)) continue;
      if (this.cash < size + 4n * this.txFee) continue;
      const id = this.id();
      orders.push({
        side: 'buy',
        client_id: id,
        mint: coin.mint,
        quote_lamports: size.toString(),
        max_slippage_bps: behind ? CATCHUP_SLIPPAGE_BPS : 0,
      });
      this.pendingBuys.set(id, coin.mint);
      coin.used = true;
      this.entries++;
      this.entriesThisHour++;
      room--;
      if (this.entriesThisHour >= ENTRIES_PER_HOUR) break;
    }
  }

  /** What to spend on a coin: a share of its real quote reserve, clamped, or 0 when it is too thin. */
  private buySize(coin: Coin): bigint {
    const rq = coin.reserves.rq;
    if (rq < MIN_RESERVE_LAMPORTS) return 0n;
    let size = (rq * this.sizeBps) / BPS;
    if (size > MAX_BUY_LAMPORTS) size = MAX_BUY_LAMPORTS;
    if (size < MIN_BUY_LAMPORTS) return 0n;
    // The fill must come back with tokens, and be worth something to sell again.
    if (buyTokens(size, coin.reserves, this.feeBps) <= 0n) return 0n;
    return size;
  }

  /** The entry signal: an active coin on a mild pullback. Catch-up mode takes any active coin. */
  private signal(coin: Coin, behind: boolean): boolean {
    const n = coin.recent.length;
    if (n < 3) return false;
    const users = new Set<string>();
    for (const t of coin.recent) users.add(t.user);
    if (users.size < (behind ? 2 : MIN_TRADERS)) return false;
    if (behind) return true;
    const first = coin.recent[0]!.price;
    const last = coin.recent[n - 1]!.price;
    if (first <= 0n || last <= 0n) return false;
    const changeBps = ((last - first) * BPS) / first;
    return changeBps <= -DIP_MIN_BPS && changeBps >= -DIP_MAX_BPS;
  }

  private id(): string {
    return `s${this.nextId++}`;
  }
}
