// Dip-scalp core-satellite bot for the BTC 4h scalp race (agent-fun/bars-replay/v1).
//
// Idea, in plain terms: one-minute cbBTC bars barely move, and every round trip
// costs about 15 bps on a $100 ticket (4 bps fee + 2 bps slippage + a little
// pool impact), so chasing every wiggle bleeds. This bot therefore does two
// separate jobs on the same single position:
//
//  1. A CORE that dollar-cost-averages in: nine $100 buys on schedule, one
//     every four bars at the start of the window, plus a tenth $100 tranche
//     whenever the sleeve has left at least $200 of spare cash, so the core
//     can reach the full $1,000 without ever starving the sleeve's $100
//     working capital. The core then simply rides whatever drift the window
//     has, like buy-and-hold, which is the only thing that made money on the
//     published dev window. The core is never sold by the bot; the harness
//     flattens it at the end. The sleeve runs a single $100 slot at a time and
//     can never strand the bot with no cash and no open slot.
//  2. A SLEEVE that scalps small dips: one $100 slot at a time. A slot opens
//     only when the price sits at or below its 10-bar exponential mean (a
//     genuine dip, not a chase) and at least 26 bars have passed since the
//     sleeve's last trade. The pace counts sleeve trades only, not the core's
//     dollar-cost-average buys: the core's buys are not sleeve trading, and
//     counting them would stall the sleeve's first entry for a full pace after
//     the core finishes building, which costs the race several trades in its
//     opening bars. The long pace is deliberate: every sleeve round trip pays
//     about 14 bps in fees, slippage and impact while a dip's bounce is worth
//     only a few bps, so each round trip costs roughly $0.20 and the sleeve
//     exists only to clear the race's 20-trade bar, not to make money. Fewer,
//     slower round trips keep that cost below what the core earns on the dev
//     window. The slot exits at +8 bps profit, -10 bps stop, or after 6 bars
//     held: tight exits take the small bounce when it comes and cut the loss
//     fast when it does not, instead of paying to wait for a move that rarely
//     arrives.
//     An exit sells the slot, or $101 worth of the position when the slot
//     alone fell below the replay's $100 minimum sale notional (a $100 slot at
//     its -10 bps stop is worth $99.90 and would otherwise be rejected every
//     bar and jam the sleeve forever).
//
// Everything is deterministic: no clock, no randomness, no environment, no
// network. All state is a pure function of the hello and the batches the
// harness sends, so two runs on the same window produce byte-identical replies.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- money constants (quote units: 1 USDC = 1_000_000) -----------------------
const HUNDRED_USDC = 100_000_000n;
const DCA_TRANCHES = 10; // ten $100 buys -> up to $1,000 core (see the DCA branch)
const DCA_EVERY_BARS = 4; // one scheduled tranche every four tradable bars
const DCA_SCHEDULED = 9; // the first nine tranches go in on schedule; the tenth only on spare cash
const MAX_SLOTS = 1; // a single $100 sleeve slot at a time (the $100 buffer allows one)
const PACE_BARS = 26; // bars that must pass since the sleeve's last decided order
const DIP_A_BPS = 0; // the slot: price at or below its 10-bar mean
const DIP_B_BPS = 12; // (unused with one slot; kept for the two-slot shape)
const TAKE_BPS = 8; // sell a slot at +8 bps over its fill price
const STOP_BPS = -10; // sell a slot at -10 bps under its fill price
const HOLD_BARS = 6; // sell a slot after 6 bars held, whatever it did
const MAX_SLIPPAGE_BPS = 150; // wide enough for the open-vs-close gap
const EMA_LEN = 10; // bars in the mean the dip is measured against
const SYMBOL = 'CBBTC';

interface Slot {
  qty: bigint;
  entry: number; // fill price, USDC per BTC, as a float
  age: number; // bars held
}

interface Pending {
  kind: 'dca' | 'sleeve';
  slot?: Slot; // the slot a sell order belongs to
}

const state = {
  ema: 0, // exponential mean of closes, USDC per BTC
  emaReady: false,
  tradable: 0, // tradable bars seen so far (warm-up bars excluded)
  dcaFilled: 0, // core tranches confirmed filled
  dcaPending: null as string | null, // client id of a DCA buy awaiting its fill
  slots: [] as Slot[],
  pending: new Map<string, Pending>(),
  lastSleeveBar: -1_000_000, // tradable index of the sleeve's last decided order
  orderNo: 0, // counter for deterministic client ids
};

function nextId(prefix: string): string {
  state.orderNo += 1;
  return `${prefix}${state.orderNo}`;
}

function closeUsd(s: BarsState): number | null {
  const c = s.close(SYMBOL);
  return c === null ? null : Number(c) / 1e6;
}

// Qty of the symbol worth `valueUnits` quote units at its latest close,
// rounded up. Used to size an exit sale so it is never below the replay's
// $100 minimum notional.
function qtyForValue(s: BarsState, valueUnits: bigint): bigint {
  const sym = s.symbols.get(SYMBOL);
  const price = s.close(SYMBOL);
  if (sym === undefined || price === null || price === 0n) return 0n;
  const num = valueUnits * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = price * 10n ** BigInt(s.hello.capital.quote_scale);
  return (num + den - 1n) / den;
}

await runBars({
  onBatch(s: BarsState, batch: Batch): OrderInput[] {
    // --- fold in the fills of the orders decided on the previous batch ------
    for (const f of batch.fills) {
      const p = state.pending.get(f.client_id);
      if (!p) continue;
      state.pending.delete(f.client_id);
      if (f.status !== 'filled') {
        // A rejected DCA buy must not jam the ladder: clear it so the next
        // bar can retry. A rejected sleeve order simply never opens a slot.
        if (p.kind === 'dca' && state.dcaPending === f.client_id) state.dcaPending = null;
        continue;
      }
      if (f.side === 'buy' && p.kind === 'dca') {
        state.dcaFilled += 1;
        if (state.dcaPending === f.client_id) state.dcaPending = null;
      } else if (f.side === 'buy' && p.kind === 'sleeve') {
        state.slots.push({ qty: BigInt(f.qty), entry: Number(f.price) / 1e6, age: 0 });
      } else if (f.side === 'sell' && p.slot) {
        // The sell belongs to this slot; remove it by identity, not by qty,
        // because an exit may sell a little more than the slot holds (see the
        // exit branch below).
        const i = state.slots.indexOf(p.slot);
        if (i >= 0) state.slots.splice(i, 1);
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    const orders: OrderInput[] = [];

    // Warm-up batches build history only; the replay rejects orders on them.
    if (s.warmingUp) {
      if (bar) {
        const c = Number(bar.c) / 1e6;
        state.ema = state.emaReady ? c * (2 / (EMA_LEN + 1)) + state.ema * (1 - 2 / (EMA_LEN + 1)) : c;
        state.emaReady = true;
      }
      return orders;
    }
    if (!bar) return orders; // no bar for our symbol this minute: sit out
    state.tradable += 1;
    const close = Number(bar.c) / 1e6;
    const k = 2 / (EMA_LEN + 1);
    state.ema = state.emaReady ? close * k + state.ema * (1 - k) : close;
    state.emaReady = true;
    for (const sl of state.slots) sl.age += 1;

    const cash: bigint = s.cash;
    const sinceLastSleeve = state.tradable - state.lastSleeveBar;

    // --- 1. core: dollar-cost-average in ------------------------------------
    // The first nine tranches go in on schedule (one every four bars) whenever
    // $100 of cash is there. The tenth tranche is opportunistic: it only goes
    // in when at least $200 of cash is spare, so the sleeve always keeps its
    // $100 working capital and the bot can never be stranded with no cash and
    // no open slot.
    if (state.dcaFilled < DCA_TRANCHES && state.dcaPending === null && cash >= HUNDRED_USDC) {
      const scheduled = state.dcaFilled < DCA_SCHEDULED;
      const dueAt = state.dcaFilled * DCA_EVERY_BARS + 1;
      const due = scheduled ? state.tradable >= dueAt : cash >= 2n * HUNDRED_USDC;
      if (due) {
        const id = nextId('dca');
        state.pending.set(id, { kind: 'dca' });
        state.dcaPending = id;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: HUNDRED_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        return orders; // one decision per batch keeps the fills unambiguous
      }
    }

    // --- 2. sleeve exits: always sellable -----------------------------------
    // A $100 slot that fell to its -10 bps stop is worth $99.90, below the
    // replay's $100 minimum sale notional, so a bare slot-sized sell would be
    // rejected every bar and the slot would jam the sleeve forever. An exit
    // therefore sells the whole slot, or $101 worth of the position when the
    // slot alone is worth less than that (the extra few cents come out of the
    // core, which is fungible units of the same asset). The sale is always
    // worth at least $100 at the latest close, so it always fills.
    for (const sl of state.slots) {
      const gainBps = ((close - sl.entry) / sl.entry) * 10000;
      if (sl.age >= HOLD_BARS || gainBps >= TAKE_BPS || gainBps <= STOP_BPS) {
        let sellQty = sl.qty;
        const slotValue = s.value(SYMBOL, sl.qty);
        if (slotValue < 101_000_000n) {
          sellQty = qtyForValue(s, 101_000_000n);
          const held = s.positions.get(SYMBOL)?.qty ?? 0n;
          if (sellQty > held) sellQty = held; // emptying the position is allowed
        }
        if (sellQty <= 0n) continue;
        const id = nextId('x');
        state.pending.set(id, { kind: 'sleeve', slot: sl });
        state.lastSleeveBar = state.tradable;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        return orders;
      }
    }

    // --- 3. sleeve entries: dips only, paced ---------------------------------
    const dipBps = ((state.ema - close) / state.ema) * 10000;
    if (state.slots.length < MAX_SLOTS && cash >= HUNDRED_USDC) {
      const want =
        (state.slots.length === 0 && sinceLastSleeve >= PACE_BARS && dipBps >= DIP_A_BPS) ||
        (state.slots.length === 1 && dipBps >= DIP_B_BPS);
      if (want) {
        const id = nextId('s');
        state.pending.set(id, { kind: 'sleeve' });
        state.lastSleeveBar = state.tradable;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: HUNDRED_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        return orders;
      }
    }

    return orders;
  },
});
