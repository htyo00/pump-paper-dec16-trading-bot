// Momentum churn paper bot for the pumpfun-replay/v2 harness.
// Protocol: the harness sends one hello line, then batch lines (each with a
// slot, events, marks, fills and the account), and this bot answers every
// batch with one reply line holding its orders for that seq. Paper only:
// every order is simulated by the harness, nothing touches a real wallet.
//
// Idea, in one paragraph: most fresh pump.fun coins die, so only buy a launch
// that already shows broad, buy-led demand (many distinct buyers, buy volume
// well ahead of sell volume, price already lifting off its creation price but
// not yet extended many times over), keep each ticket small, and leave fast:
// a fixed take-profit, a fixed stop-loss, a trailing exit once a move is
// large, and a time stop so capital keeps churning into fresh coins. The
// guardrail needs round trips of at least 0.01 SOL on at least 20 coins, so
// pacing relaxes the entry filters if the round-trip count falls behind the
// clock, and tightens them again once the guardrail is safely banked.

import { createInterface } from "node:readline";

const LAMPORTS_PER_SOL = 1_000_000_000;

// Ticket sizing: small enough that a string of dead launches cannot dent the
// 10 SOL paper bankroll, large enough to clear the 0.01 SOL round-trip bar.
const BASE_TICKET_SOL = 0.025;
const MIN_TICKET_SOL = 0.013;
const BANKED_TICKET_SOL = 0.013;
// The harness caps an order at 1% of the coin's real SOL reserve; stay under.
const MAX_RESERVE_SHARE = 0.009;

// Exit rules, as fractions of the entry price.
const TAKE_PROFIT = 0.45;
const STOP_LOSS = -0.08;
const TRAIL_ARM = 0.22;
const TRAIL_GIVEBACK = 0.1;
const MAX_HOLD_SLOTS = 500;
const STALE_SLOTS = 120;

// Guardrail pacing: aim to bank more distinct round trips than the minimum,
// then protect the result; relax only when the clock says we are behind.
const GUARDRAIL_TARGET = 26;
const ASSUMED_WINDOW_SLOTS = 54_000;
const LOSS_BRAKE_SOL = -0.3;

type Coin = {
  mint: string;
  bornSlot: number;
  bornKnown: boolean;
  creator: string;
  basePrice: number;
  price: number;
  realReserveSol: number;
  trades: number;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  lastSlot: number;
  lastWasBuy: boolean;
  recentSides: boolean[];
  priceTrail: { slot: number; price: number }[];
  complete: boolean;
};

type Holding = {
  mint: string;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  tokenAmount: string;
  costLamports: number;
};

const coins = new Map<string, Coin>();
const holdings = new Map<string, Holding>();
const pendingBuys = new Map<string, number>();
const pendingSells = new Map<string, number>();
const boughtBig = new Set<string>();
const roundTripped = new Set<string>();
const tradedBefore = new Set<string>();

let maxOpenPositions = 5;
let maxOrdersPerBatch = 16;
let firstSlot = -1;
let orderCounter = 0;
let realizedSol = 0;
let cashLamports = 10 * LAMPORTS_PER_SOL;

function priceOf(virtualQuote: string, virtualToken: string): number {
  const token = Number(virtualToken);
  if (!(token > 0)) return 0;
  return Number(virtualQuote) / token;
}

function freshCoin(mint: string, slot: number): Coin {
  const coin: Coin = {
    mint,
    bornSlot: slot,
    bornKnown: false,
    creator: "",
    basePrice: 0,
    price: 0,
    realReserveSol: 0,
    trades: 0,
    buys: 0,
    sells: 0,
    buySol: 0,
    sellSol: 0,
    buyers: new Set<string>(),
    lastSlot: slot,
    lastWasBuy: false,
    recentSides: [],
    priceTrail: [],
    complete: false,
  };
  coins.set(mint, coin);
  return coin;
}

function notePrice(coin: Coin, slot: number, price: number): void {
  if (!(price > 0)) return;
  coin.price = price;
  if (coin.basePrice <= 0) coin.basePrice = price;
  const trail = coin.priceTrail;
  if (trail.length === 0 || slot - trail[trail.length - 1].slot >= 10) {
    trail.push({ slot, price });
    while (trail.length > 40) trail.shift();
  }
}

function momentumOver(coin: Coin, slot: number, spanSlots: number): number {
  // Price change versus the oldest trail point still inside the span.
  let reference = 0;
  for (const point of coin.priceTrail) {
    if (slot - point.slot <= spanSlots) {
      reference = point.price;
      break;
    }
  }
  if (!(reference > 0) || !(coin.price > 0)) return 0;
  return coin.price / reference - 1;
}

function onCreate(event: any, slot: number): void {
  const coin = coins.get(event.mint) ?? freshCoin(event.mint, slot);
  coin.bornSlot = slot;
  coin.bornKnown = true;
  coin.creator = String(event.creator ?? "");
  coin.basePrice = priceOf(event.virtual_sol_reserves, event.virtual_token_reserves);
  notePrice(coin, slot, coin.basePrice);
  coin.lastSlot = slot;
}

function onTrade(event: any, slot: number): void {
  const coin = coins.get(event.mint) ?? freshCoin(event.mint, slot);
  const sol = Number(event.sol_amount) / LAMPORTS_PER_SOL;
  coin.trades += 1;
  coin.lastSlot = slot;
  coin.lastWasBuy = Boolean(event.is_buy);
  coin.recentSides.push(Boolean(event.is_buy));
  if (coin.recentSides.length > 12) coin.recentSides.shift();
  if (event.is_buy) {
    coin.buys += 1;
    coin.buySol += sol;
    if (coin.buyers.size < 40) coin.buyers.add(String(event.user));
  } else {
    coin.sells += 1;
    coin.sellSol += sol;
  }
  coin.realReserveSol = Number(event.real_sol_reserves) / LAMPORTS_PER_SOL;
  notePrice(coin, slot, priceOf(event.virtual_sol_reserves, event.virtual_token_reserves));
}

function onMark(mark: any, slot: number): void {
  const coin = coins.get(mark.mint);
  if (!coin) return;
  coin.realReserveSol = Number(mark.real_quote_reserves) / LAMPORTS_PER_SOL;
  notePrice(coin, slot, priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves));
}

function onFill(fill: any): void {
  const mint = String(fill.mint);
  if (fill.side === "buy") pendingBuys.delete(mint);
  if (fill.side === "sell") pendingSells.delete(mint);
  if (fill.status !== "filled") return;
  const quoteSol = Number(fill.quote_lamports) / LAMPORTS_PER_SOL;
  const feesSol =
    (Number(fill.fee_lamports) + Number(fill.tx_fee_lamports)) / LAMPORTS_PER_SOL;
  if (fill.side === "buy") {
    realizedSol -= quoteSol + feesSol;
    tradedBefore.add(mint);
    if (quoteSol >= 0.01) boughtBig.add(mint);
    const tokens = Number(fill.token_amount);
    if (tokens > 0 && !holdings.has(mint)) {
      holdings.set(mint, {
        mint,
        entrySlot: Number(fill.slot ?? 0),
        entryPrice: Number(fill.quote_lamports) / tokens,
        peakPrice: Number(fill.quote_lamports) / tokens,
        tokenAmount: String(fill.token_amount),
        costLamports: Number(fill.quote_lamports),
      });
    }
  } else {
    realizedSol += quoteSol - feesSol;
    if (boughtBig.has(mint)) roundTripped.add(mint);
    holdings.delete(mint);
  }
}

function syncAccount(account: any, slot: number): void {
  if (!account) return;
  cashLamports = Number(account.cash_lamports);
  const seen = new Set<string>();
  for (const position of account.positions ?? []) {
    const mint = String(position.mint);
    seen.add(mint);
    const held = holdings.get(mint);
    if (held) {
      held.tokenAmount = String(position.token_amount);
      held.costLamports = Number(position.cost_lamports);
    } else if (!pendingSells.has(mint)) {
      const tokens = Number(position.token_amount);
      const coin = coins.get(mint);
      const entry =
        tokens > 0 ? Number(position.cost_lamports) / tokens : (coin?.price ?? 0);
      holdings.set(mint, {
        mint,
        entrySlot: slot,
        entryPrice: entry,
        peakPrice: Math.max(entry, coin?.price ?? 0),
        tokenAmount: String(position.token_amount),
        costLamports: Number(position.cost_lamports),
      });
    }
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint) && !pendingBuys.has(mint)) holdings.delete(mint);
  }
}

function pacingRelief(slot: number): number {
  // 0 = strict filters, 1 = mildly relaxed, 2 = guardrail rescue mode.
  if (firstSlot < 0) return 0;
  const elapsed = slot - firstSlot;
  const banked = roundTripped.size + holdings.size;
  const expected = (elapsed / ASSUMED_WINDOW_SLOTS) * GUARDRAIL_TARGET;
  if (elapsed > ASSUMED_WINDOW_SLOTS * 0.75 && banked < 20) return 2;
  if (elapsed > ASSUMED_WINDOW_SLOTS * 0.4 && banked < expected * 0.6) return 1;
  return 0;
}

function entryScore(coin: Coin, slot: number, relief: number): number {
  // Returns -1 when the coin fails a hard filter, else a ranking score.
  const age = slot - coin.bornSlot;
  const banked = roundTripped.size >= GUARDRAIL_TARGET;
  if (coin.complete || holdings.has(coin.mint)) return -1;
  if (pendingBuys.has(coin.mint) || pendingSells.has(coin.mint)) return -1;
  if (banked && tradedBefore.has(coin.mint)) return -1;
  if (!banked && roundTripped.has(coin.mint)) return -1;
  if (age < 30 || age > 1_200) return -1;
  if (slot - coin.lastSlot > 40) return -1;
  if (!coin.lastWasBuy) return -1;
  const minTrades = relief === 2 ? 5 : relief === 1 ? 9 : banked ? 22 : 16;
  const minBuyers = relief === 2 ? 3 : relief === 1 ? 6 : banked ? 12 : 10;
  const minBuySol = relief === 2 ? 0.6 : relief === 1 ? 1.8 : banked ? 6 : 4;
  if (coin.trades < minTrades) return -1;
  if (coin.buyers.size < minBuyers) return -1;
  if (coin.buySol < minBuySol) return -1;
  const sellShare = coin.sellSol / Math.max(coin.buySol, 1e-9);
  if (sellShare > (relief === 2 ? 0.65 : relief === 1 ? 0.35 : 0.25)) return -1;
  if (coin.realReserveSol < 4 || coin.realReserveSol > 42) return -1;
  if (!(coin.basePrice > 0) || !(coin.price > 0)) return -1;
  const lift = coin.price / coin.basePrice;
  const minLift = relief === 2 ? 1.03 : relief === 1 ? 1.15 : 1.25;
  const maxLift = banked ? 1.9 : 2.1;
  if (lift < minLift || lift > maxLift) return -1;
  const momentum = momentumOver(coin, slot, 150);
  if (momentum < (relief === 2 ? -0.02 : relief === 1 ? 0.04 : 0.08)) return -1;
  const recentSells = coin.recentSides.filter((side) => !side).length;
  if (coin.recentSides.length >= 8 && recentSells >= 4) return -1;
  return (
    momentum * 4 +
    Math.min(coin.buyers.size, 20) * 0.05 +
    Math.min(coin.buySol, 10) * 0.06 -
    sellShare * 0.8 +
    Math.min(lift - 1, 1) * 0.3
  );
}

function ticketLamports(coin: Coin, relief: number): number {
  const banked = roundTripped.size >= GUARDRAIL_TARGET;
  let ticketSol = banked ? BANKED_TICKET_SOL : BASE_TICKET_SOL;
  if (relief === 2) ticketSol = MIN_TICKET_SOL;
  if (realizedSol < LOSS_BRAKE_SOL) ticketSol = MIN_TICKET_SOL;
  const reserveCapSol = coin.realReserveSol * MAX_RESERVE_SHARE;
  ticketSol = Math.min(ticketSol, reserveCapSol);
  if (ticketSol < MIN_TICKET_SOL) return 0;
  const lamports = Math.floor(ticketSol * LAMPORTS_PER_SOL);
  if (lamports > cashLamports * 0.5) return 0;
  return lamports;
}

function exitReason(held: Holding, coin: Coin | undefined, slot: number): string {
  if (!coin || !(coin.price > 0) || !(held.entryPrice > 0)) return "";
  if (coin.complete) return "complete";
  held.peakPrice = Math.max(held.peakPrice, coin.price);
  const pnl = coin.price / held.entryPrice - 1;
  const peakPnl = held.peakPrice / held.entryPrice - 1;
  if (pnl >= TAKE_PROFIT) return "take-profit";
  if (pnl <= STOP_LOSS) return "stop-loss";
  if (peakPnl >= TRAIL_ARM && coin.price <= held.peakPrice * (1 - TRAIL_GIVEBACK)) {
    return "trailing";
  }
  const recentSells = coin.recentSides.filter((side) => !side).length;
  if (coin.recentSides.length >= 10 && recentSells >= 7 && pnl < 0.05) {
    return "sell-pressure";
  }
  if (slot - held.entrySlot >= MAX_HOLD_SLOTS) return "time-stop";
  if (slot - coin.lastSlot >= STALE_SLOTS) return "stale";
  return "";
}

function pruneCoins(slot: number): void {
  if (coins.size < 4_000) return;
  for (const [mint, coin] of coins) {
    if (holdings.has(mint)) continue;
    if (slot - coin.lastSlot > 3_000) coins.delete(mint);
  }
}

function decide(batch: any): any[] {
  const slot = Number(batch.slot);
  if (firstSlot < 0) firstSlot = slot;
  for (const event of batch.events ?? []) {
    if (event.event === "CreateEvent") onCreate(event, slot);
    else if (event.event === "TradeEvent") onTrade(event, slot);
    else if (event.event === "CompleteEvent") {
      const coin = coins.get(event.mint);
      if (coin) coin.complete = true;
    }
  }
  for (const mark of batch.marks ?? []) onMark(mark, slot);
  for (const fill of batch.fills ?? []) onFill(fill);
  syncAccount(batch.account, slot);
  for (const [mint, since] of pendingBuys) {
    if (slot - since > 25) pendingBuys.delete(mint);
  }
  for (const [mint, since] of pendingSells) {
    if (slot - since > 25) pendingSells.delete(mint);
  }

  const orders: any[] = [];
  // Exits first: freeing a slot matters more than opening a new ticket.
  for (const held of holdings.values()) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pendingSells.has(held.mint)) continue;
    if (!exitReason(held, coins.get(held.mint), slot)) continue;
    orderCounter += 1;
    orders.push({
      side: "sell",
      client_id: `exit-${orderCounter}`,
      mint: held.mint,
      token_amount: held.tokenAmount,
      max_slippage_bps: 2500,
    });
    pendingSells.set(held.mint, slot);
  }

  const relief = pacingRelief(slot);
  const banked = roundTripped.size >= GUARDRAIL_TARGET;
  // Once the guardrail is banked with room to spare, stop opening tickets:
  // extra churn only pays the curve fee again. The loss brake is the same
  // idea earlier, for a session that is already bleeding.
  const lossBrake = banked || (realizedSol < LOSS_BRAKE_SOL && relief === 0);
  const openSlots = maxOpenPositions - holdings.size - pendingBuys.size;
  if (!lossBrake && openSlots > 0 && orders.length < maxOrdersPerBatch) {
    const candidates: { coin: Coin; score: number }[] = [];
    for (const coin of coins.values()) {
      const score = entryScore(coin, slot, relief);
      if (score >= 0) candidates.push({ coin, score });
    }
    candidates.sort(
      (a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1),
    );
    let room = Math.min(openSlots, maxOrdersPerBatch - orders.length);
    for (const { coin } of candidates) {
      if (room <= 0) break;
      const lamports = ticketLamports(coin, relief);
      if (lamports <= 0) continue;
      orderCounter += 1;
      orders.push({
        side: "buy",
        client_id: `entry-${orderCounter}`,
        mint: coin.mint,
        quote_lamports: String(lamports),
        max_slippage_bps: 1800,
      });
      pendingBuys.set(coin.mint, slot);
      room -= 1;
    }
  }
  pruneCoins(slot);
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let message: any;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  if (message.type === "hello") {
    maxOpenPositions = Number(message.caps?.max_open_positions ?? 5);
    maxOrdersPerBatch = Number(message.caps?.max_orders_per_batch ?? 16);
    cashLamports = Number(message.capital?.lamports ?? cashLamports);
    return;
  }
  if (message.type === "batch") {
    const orders = decide(message);
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: message.seq, orders }) + "\n",
    );
    return;
  }
  if (message.type === "done") rl.close();
});
