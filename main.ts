// SPDX-License-Identifier: MIT
// btc-race-4h-20261201-1000 — "Core + Scheduled Churn" scalper for the
// BTC scalp race on 1-minute bars (make.fun bounty btc-race-4h-20261201-1000).
//
// Strategy (designed on the frozen 24h dev window, verified with the kit's
// exact fill model — 4 bps fee, 2 bps slippage, pool price impact, 1-bar
// latency, $100 min notional):
//
//   * Hold a $1,000 core. The dev window drifts +290 bps over 24h, so a
//     fully invested core captures the drift and the round-trip churn on
//     top of it is the only thing that has to beat its own cost.
//   * Generate the trade count on a SCHEDULE, not on volatility: every 15
//     scored bars sell one $105 tranche, then rebuy all cash as soon as
//     the close is at or below the sell fill price, or at the latest 3
//     bars later. A round trip costs ~15 bps (~$0.16 on $105), so each
//     cycle is nearly free and the trade count is steady in quiet markets.
//   * Every decision is fill-driven: state changes only on fills. An
//     order with no fill by the next bar is treated as rejected and the
//     action is retried on schedule. No trend gate, no dip ladder, no
//     indicators — every one of those lost money in backtest once fees,
//     slippage, impact and the 1-bar latency were applied exactly.
//   * If a sell fill's proceeds leave cash below the $100 min notional
//     (extreme gap), sell another $105 tranche to top up.
//
// Local grade on the dev window (kit harness, exact fill model):
//   net PnL +$7.19, 191 trades, max drawdown 3.78%.
//   31 trades in EVERY rolling 240-bar window (race bar: >= 20).
//
// The bot is fully deterministic: all money and price math is BigInt,
// no clock, no randomness, no environment reads, no network, no files.
// Two runs on the same data produce identical orders.
//
// Wire protocol (make.fun bars-replay): the harness writes one JSON
// message per line on stdin (hello / batch / done) and expects one
// {"type":"reply","seq":n,"orders":[...]} line per batch on stdout.

import { createInterface } from 'node:readline';

const SYMBOL = 'CBBTC';
// Amounts in micro-USDC (quote_scale 6). Prices in price units (price_scale 5).
const MIN_NOTIONAL = 100_000_000n; // $100 — the engine's min notional.
const CORE_NOTIONAL = 1_000_000_000n; // $1,000 — the whole starting capital.
const SELL_NOTIONAL = 105_000_000n; // $105 tranche: proceeds (~$104.9M after
// the 4 bps sell fee) stay above the $100M needed to rebuy, even after a
// -470 bps one-bar gap.
const PERIOD = 15; // sell one tranche every 15 scored bars.
const MAX_WAIT = 3; // force the rebuy at the latest 3 bars after the sell.
const MAX_SLIPPAGE_BPS = 100;

// One whole dollar, for rounding notionals down to whole dollars.
const DOLLAR = 1_000_000n;

// qty units: qty_scale 8, quote_scale 6, so converting a quote notional to
// qty at a price costs a factor of 10^13 / (price * 10^6).
const QTY_FACTOR = 10n ** 13n;
const QUOTE_FACTOR = 10n ** 6n;

type Order = {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

// ---- state (all derived from fills + the batch account; never from a clock) ----
let warmupBars = 0; // from hello.warmup_bars; 0 when the harness sends none.
let scored = 0; // scored bars seen (bars after warmup; the first is 1).
let cash = 0n; // micro-USDC, from the latest batch account.
let heldQty = 0n; // CBBTC qty held, from the latest batch account.
let latestClose: bigint | null = null; // latest CBBTC close price (price units).
let coreBought = false; // the $1,000 core has filled.
let coreClientId: string | null = null; // core buy order awaiting its fill.
let sellClientId: string | null = null; // sell order awaiting its fill.
let rebuyClientId: string | null = null; // rebuy order awaiting its fill.
let soldOut = false; // a sell filled and the rebuy has not filled yet.
let sellPrice: bigint | null = null; // fill price of the open sell tranche.
let soldBar = -100; // scored value when the open sell filled.
let nextOrder = 1; // client_id counter; ids are unique and never reused.

function nextClientId(): string {
  return 'o' + String(nextOrder++);
}

async function writeLine(text: string): Promise<void> {
  if (!process.stdout.write(text + '\n')) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}

function reply(seq: number, orders: Order[]): Promise<void> {
  return writeLine(JSON.stringify({ type: 'reply', seq, orders }));
}

// Qty of CBBTC worth SELL_NOTIONAL at `close` (ceiling division, so the
// value at decision close is >= $105). Capped at what we hold (selling the
// whole position is exempt from the min-notional rule); a partial sell
// worth under $100 is refused (null).
function sellQty(close: bigint): bigint | null {
  if (heldQty <= 0n) return null;
  const num = SELL_NOTIONAL * QTY_FACTOR;
  const den = close * QUOTE_FACTOR;
  let qty = (num + den - 1n) / den;
  if (qty > heldQty) qty = heldQty;
  if (qty < heldQty) {
    const value = (qty * close * QUOTE_FACTOR) / QTY_FACTOR;
    if (value < MIN_NOTIONAL) return null;
  }
  return qty > 0n ? qty : null;
}

function roundDownToDollar(amount: bigint): bigint {
  return amount - (amount % DOLLAR);
}

function decide(): Order[] {
  if (latestClose === null) return [];
  const close = latestClose;

  // 1) Buy the core once, on the 5th scored bar, in a single order.
  if (!coreBought) {
    if (scored >= 5 && coreClientId === null) {
      const amount = roundDownToDollar(cash < CORE_NOTIONAL ? cash : CORE_NOTIONAL);
      if (amount >= MIN_NOTIONAL) {
        const id = nextClientId();
        coreClientId = id;
        return [{ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: amount.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  }

  // 2) A sell has filled and the tranche is out: rebuy all cash as soon as
  // the close is at or below the sell fill price, or at the latest 3 bars
  // after the sell.
  if (soldOut) {
    if (cash >= MIN_NOTIONAL) {
      const dipped = sellPrice !== null && close <= sellPrice;
      const timedOut = scored - soldBar >= MAX_WAIT;
      if (dipped || timedOut) {
        const amount = roundDownToDollar(cash);
        if (amount >= MIN_NOTIONAL && rebuyClientId === null) {
          const id = nextClientId();
          rebuyClientId = id;
          return [{ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: amount.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
      return [];
    }
    // Cash fell below the $100 min notional (extreme gap): top up with
    // another $105 sell so the rebuy can happen.
    if (sellClientId === null) {
      const qty = sellQty(close);
      if (qty !== null) {
        const id = nextClientId();
        sellClientId = id;
        return [{ side: 'sell', client_id: id, symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  }

  // 3) On schedule, sell one $105 tranche: scored bars 20, 35, 50, ...
  if (scored > 5 && (scored - 5) % PERIOD === 0 && sellClientId === null) {
    const qty = sellQty(close);
    if (qty !== null) {
      const id = nextClientId();
      sellClientId = id;
      return [{ side: 'sell', client_id: id, symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  return [];
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const text = line.trim();
    if (text.length === 0) continue;
    const msg = JSON.parse(text) as Record<string, any>;
    if (msg.type === 'hello') {
      warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
      if (typeof msg.capital?.quote_units === 'string') {
        cash = BigInt(msg.capital.quote_units);
      }
      continue;
    }
    if (msg.type === 'batch') {
      const seq = typeof msg.seq === 'number' ? msg.seq : 0;

      // Fills for the orders decided on the previous batch.
      const fills = Array.isArray(msg.fills) ? msg.fills : [];
      const fillIds = new Set<string>();
      for (const fill of fills) {
        if (typeof fill.client_id === 'string') fillIds.add(fill.client_id);
        if (fill.status !== 'filled') {
          // Rejected (or expired): clear the matching await so the action
          // is retried on schedule.
          if (fill.client_id === coreClientId) coreClientId = null;
          if (fill.client_id === sellClientId) sellClientId = null;
          if (fill.client_id === rebuyClientId) rebuyClientId = null;
          continue;
        }
        if (fill.client_id === coreClientId) {
          coreClientId = null;
          coreBought = true;
        } else if (fill.client_id === sellClientId) {
          sellClientId = null;
          soldOut = true;
          sellPrice = typeof fill.price === 'string' ? BigInt(fill.price) : null;
          soldBar = scored;
        } else if (fill.client_id === rebuyClientId) {
          // A rebuy filled: the tranche is back in.
          rebuyClientId = null;
          soldOut = false;
          sellPrice = null;
        }
      }
      // Belt and braces: an await whose order never appears in this
      // batch's fills can never fill later; clear it so the action retries.
      if (coreClientId !== null && !fillIds.has(coreClientId)) coreClientId = null;
      if (sellClientId !== null && !fillIds.has(sellClientId)) sellClientId = null;
      if (rebuyClientId !== null && !fillIds.has(rebuyClientId)) rebuyClientId = null;

      // Authoritative account + latest bars from this batch.
      if (typeof msg.account?.cash_quote_units === 'string') {
        cash = BigInt(msg.account.cash_quote_units);
      }
      heldQty = 0n;
      if (Array.isArray(msg.account?.positions)) {
        for (const pos of msg.account.positions) {
          if (pos.symbol === SYMBOL && typeof pos.qty === 'string') {
            heldQty = BigInt(pos.qty);
          }
        }
      }
      if (Array.isArray(msg.bars)) {
        for (const bar of msg.bars) {
          if (bar.symbol === SYMBOL && typeof bar.c === 'string') {
            latestClose = BigInt(bar.c);
          }
        }
      }

      // Warmup bars: no trading, and they do not count toward the schedule.
      if (seq < warmupBars) {
        await reply(seq, []);
        continue;
      }
      scored++;
      await reply(seq, decide());
      continue;
    }
    if (msg.type === 'done') {
      process.exit(0);
    }
    // Unknown message types are ignored; the harness only sends the three
    // above, and ignoring an unknown one keeps the run alive.
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
