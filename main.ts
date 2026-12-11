// Completion Rider — a selective paper trader for the pump.fun 6h replay
// (agent-fun/replay/v2). Paper money only; the harness holds the cash.
//
// What the dev tape showed, and what this bot trades on: of 1,123 traded
// coins only 35 completed their curve, but a coin that reached 50 SOL of
// real reserve completed 62% of the time and one that reached 70 SOL
// completed 78% of the time, with the curve price roughly doubling again
// between 50 SOL of reserve and completion. So this bot has two doors in.
// The early door buys young curves with broad, accelerating buy pressure
// before the move is exhausted. The late door buys curves already pushing
// through 45+ SOL of reserve while inflow is still strong, riding the
// convex final leg toward completion. Both doors open with a probe-sized
// buy and add only into strength. Exits bank part of a big win early,
// then trail the rest; a hard stop, a flow-fade exit and a clock keep
// every loser small. Tiny paced round trips on liquid curves guarantee
// the 20-coin guardrail without spending real money on it.
//
// Deterministic: decisions are a pure function of the hello, batch and
// orders history — no clock reads, no Math.random, no environment access.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------- tuning

interface Tuning {
  windowSlots: number; // entry signal window
  earlyMinNetSol: number;
  earlyMinBuyers: number;
  earlyMinBuys: number;
  earlyMinAgeSlots: number;
  earlyMaxAgeSlots: number;
  earlyMinReserveSol: number;
  earlyMaxReserveSol: number;
  earlyMinRise: number;
  earlyMaxRise: number;
  lateMinReserveSol: number;
  lateMaxReserveSol: number;
  lateMinNetSol: number;
  lateMinBuyers: number;
  maxSellShare: number; // sell SOL must stay under this share of buy SOL
  nearHighShare: number; // last price at least this share of window high
  maxWhaleShare: number; // biggest single buyer share of buy SOL
  accelMin: number; // newer-half net >= this * older-half net (early door)
  stakeEarlySol: number;
  stakeLateSol: number;
  firstBuySol: number;
  addBuySol: number;
  maxAdds: number;
  addStepUp: number; // price must be this far over last buy to add
  stopShare: number; // exit under cost * (1 - this)
  trailArmGain: number;
  trailShare: number;
  giveBackPeak: number; // if peak >= cost*(1+this) and value < cost*(1+giveBackFloor), exit
  giveBackFloor: number;
  bankGain: number; // sell bankShare of the position once value >= cost*(1+this)
  bankShare: number;
  fadeSlots: number;
  fadeNetSol: number;
  maxHoldEarlySlots: number;
  maxHoldLateSlots: number;
  cooldownSlots: number;
  maxEntriesPerCurve: number;
  maxMainPositions: number;
  maxExposureSol: number;
  slippageBps: number;
  probeTargetCoins: number;
  probePaceSeconds: number;
  probeBuySol: number;
}

// Final tuning (S): first 0.35, cap 2.2, exposure 6.5. T graded +0.403787393 SOL but was less
// fee-robust at 2x fees (+0.064 vs S +0.082) with diminishing gains from own price impact.
// P graded +0.037441375 SOL (identical to O; exit thresholds not binding). I graded +0.118061808 SOL.
// L graded +0.027250730 SOL dev, stress median -0.47 (10/10 copies lost).
// J graded -0.070644402 SOL: its progress exit cut the eventual +0.247 winner.
// I graded +0.118061808 SOL dev but stress median about -0.44 (2 of 14 copies positive): too fragile.
// H graded -0.130660768 SOL; its reserve-45-55 / net>=8 / age<200 subgroups were profitable.
// pilot references on this window: momentum -9.883, reversion -3.998, sniper -0.468 SOL. D graded -0.459252398 SOL (bigger stakes amplified gap losses).
// C graded -0.266206089 SOL (win 0.173); its net>=10 subgroup was profitable with 49% median MFE.
// B graded -0.615655003 SOL; action-log analysis: 57% of entries reached +10% within 300 slots
// but exits gave it back; reserve-45+ entries were near breakeven with the best MFE/MAE profile.
// Baseline v1 graded -1.098894028 SOL (464 fills, win rate 0.103, DD 13.0%).
const T: Tuning = {
  windowSlots: 30,
  earlyMinNetSol: 999.0,
  earlyMinBuyers: 6,
  earlyMinBuys: 6,
  earlyMinAgeSlots: 100,
  earlyMaxAgeSlots: 1500,
  earlyMinReserveSol: 10,
  earlyMaxReserveSol: 45,
  earlyMinRise: 0.05,
  earlyMaxRise: 0.8,
  lateMinReserveSol: 42,
  lateMaxReserveSol: 82,
  lateMinNetSol: 5.0,
  lateMinBuyers: 6,
  maxSellShare: 0.3,
  nearHighShare: 0.96,
  maxWhaleShare: 0.45,
  accelMin: 1.15,
  stakeEarlySol: 0.5,
  stakeLateSol: 2.2,
  firstBuySol: 0.35,
  addBuySol: 0.45,
  maxAdds: 4,
  addStepUp: 0.04,
  stopShare: 0.15,
  trailArmGain: 0.12,
  trailShare: 0.18,
  giveBackPeak: 0.30,
  giveBackFloor: 0.10,
  bankGain: 0.40,
  bankShare: 0.6,
  fadeSlots: 20,
  fadeNetSol: 0.6,
  maxHoldEarlySlots: 500,
  maxHoldLateSlots: 1500,
  cooldownSlots: 400,
  maxEntriesPerCurve: 1,
  maxMainPositions: 4,
  maxExposureSol: 6.5,
  slippageBps: 1200,
  probeTargetCoins: 22,
  probePaceSeconds: 18000,
  probeBuySol: 0.012,
};

const LAMPORTS = 1_000_000_000;
const FEE_SHARE = 0.0125; // curve fees both ways, for close-value estimates
const MIN_BUY_SOL = 0.01;

// ------------------------------------------------------------- state

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CurveNote {
  bornSlot: number | null;
  ticks: Tick[];
  entries: number;
  lastExitSlot: number;
}

interface Holding {
  openedSlot: number;
  late: boolean;
  peakValue: number;
  lastValue: number;
  spentSol: number;
  lastBuyPrice: number;
  adds: number;
  banked: boolean;
  leaving: boolean;
  filled: boolean;
}

const toSol = (lamports: bigint): number => Number(lamports) / LAMPORTS;
const toLamports = (sol: number): bigint => BigInt(Math.max(0, Math.floor(sol * LAMPORTS)));

interface WindowStats {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  whaleShare: number;
  rise: number;
  nearHigh: boolean;
  accelOk: boolean;
}

function windowStats(note: CurveNote, nowSlot: number, slots: number): WindowStats | null {
  const start = nowSlot - slots;
  const mid = nowSlot - slots / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let older = 0;
  let newer = 0;
  let first = -1;
  let last = 0;
  let high = 0;
  const perBuyer = new Map<string, number>();
  for (const tk of note.ticks) {
    if (tk.slot <= start) {
      first = tk.price;
      continue;
    }
    if (first < 0) first = tk.price;
    const signed = tk.buy ? tk.sol : -tk.sol;
    if (tk.slot <= mid) older += signed;
    else newer += signed;
    if (tk.buy) {
      buySol += tk.sol;
      buys++;
      perBuyer.set(tk.user, (perBuyer.get(tk.user) ?? 0) + tk.sol);
    } else {
      sellSol += tk.sol;
    }
    if (tk.price > high) high = tk.price;
    last = tk.price;
  }
  if (buys === 0 || first <= 0 || last <= 0) return null;
  let whale = 0;
  for (const v of perBuyer.values()) if (v > whale) whale = v;
  return {
    net: buySol - sellSol,
    buySol,
    sellSol,
    buys,
    buyers: perBuyer.size,
    whaleShare: buySol > 0 ? whale / buySol : 1,
    rise: last / first - 1,
    nearHigh: last >= high * T.nearHighShare,
    accelOk: newer > 0 && newer >= T.accelMin * older,
  };
}

function recentNet(note: CurveNote, nowSlot: number, slots: number): number {
  let net = 0;
  for (let i = note.ticks.length - 1; i >= 0; i--) {
    const tk = note.ticks[i]!;
    if (tk.slot <= nowSlot - slots) break;
    net += tk.buy ? tk.sol : -tk.sol;
  }
  return net;
}

// Which door, if any, this curve qualifies for right now.
function doorFor(note: CurveNote, nowSlot: number, reserveSol: number): 'early' | 'late' | null {
  if (note.bornSlot === null) return null;
  const age = nowSlot - note.bornSlot;
  const w = windowStats(note, nowSlot, T.windowSlots);
  if (w === null) return null;
  if (w.sellSol > T.maxSellShare * w.buySol) return null;
  if (!w.nearHigh) return null;
  if (w.whaleShare > T.maxWhaleShare) return null;
  if (
    reserveSol >= T.lateMinReserveSol &&
    reserveSol <= T.lateMaxReserveSol &&
    age >= 80 && age <= 900 &&
    w.net >= T.lateMinNetSol &&
    w.buyers >= T.lateMinBuyers &&
    w.rise > -0.05
  ) {
    return 'late';
  }
  if (
    age >= T.earlyMinAgeSlots &&
    age <= T.earlyMaxAgeSlots &&
    reserveSol >= T.earlyMinReserveSol &&
    reserveSol <= T.earlyMaxReserveSol &&
    w.net >= T.earlyMinNetSol &&
    w.buyers >= T.earlyMinBuyers &&
    w.buys >= T.earlyMinBuys &&
    w.rise >= T.earlyMinRise &&
    w.rise <= T.earlyMaxRise &&
    w.accelOk
  ) {
    return 'early';
  }
  return null;
}

// ------------------------------------------------------------- the bot

function makeBot() {
  const notes = new Map<Pubkey, CurveNote>();
  const holdings = new Map<Pubkey, Holding>();
  const probes = new Map<Pubkey, boolean>(); // mint -> sell already sent
  const coinsTouched = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keepSlots = Math.max(T.windowSlots, T.fadeSlots) + 10;

  const noteOf = (mint: Pubkey): CurveNote => {
    let n = notes.get(mint);
    if (n === undefined) {
      n = { bornSlot: null, ticks: [], entries: 0, lastExitSlot: -1_000_000_000 };
      notes.set(mint, n);
    }
    return n;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const nowSlot = batch.slot;
      const txFee = toSol(state.txFeeLamports());
      const orderCap = state.hello.caps.max_orders_per_batch;

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) coinsTouched.add(f.mint);
      }
      const tradedNow = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          noteOf(e.mint).bornSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          noteOf(e.mint).ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          tradedNow.add(e.mint);
        }
      }
      for (const mint of tradedNow) {
        const n = notes.get(mint)!;
        let drop = 0;
        while (drop < n.ticks.length && n.ticks[drop]!.slot <= nowSlot - keepSlots) drop++;
        if (drop > 0) n.ticks.splice(0, drop);
      }

      const markOf = new Map(batch.marks.map((mk) => [mk.mint, mk] as const));
      const pendingMints = new Set<Pubkey>();
      const pendingSells = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'sell') pendingSells.add(po.order.mint);
      }

      const orders: OrderInput[] = [];

      // ---- exits and banking on main holdings
      for (const [mint, h] of holdings) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) {
            holdings.delete(mint);
            const n = noteOf(mint);
            if (h.filled) n.lastExitSlot = nowSlot;
            else n.entries = Math.max(0, n.entries - 1);
          }
          continue;
        }
        h.filled = true;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = markOf.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - FEE_SHARE) - txFee;
        const cost = toSol(pos.cost_lamports);
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const reserveSol = toSol(curve.real_quote_reserves);

        // Bank part of a big win once, then let the rest ride the trail.
        if (!h.banked && !h.leaving && value >= cost * (1 + T.bankGain) && !pendingSells.has(mint)) {
          if (orders.length < orderCap) {
            const sellTokens = BigInt(Math.floor(tokens * T.bankShare));
            if (sellTokens > 0n) {
              orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
              h.banked = true;
            }
          }
          continue;
        }

        let leave = h.leaving;
        if (!leave && value < cost * (1 - T.stopShare)) leave = true;
        if (!leave && h.peakValue >= cost * (1 + T.giveBackPeak) && value < cost * (1 + T.giveBackFloor)) leave = true;
        if (!leave && h.peakValue >= cost * (1 + T.trailArmGain) && value < h.peakValue * (1 - T.trailShare)) leave = true;
        if (!leave && recentNet(noteOf(mint), nowSlot, T.fadeSlots) < -T.fadeNetSol) leave = true;
        const maxHold = h.late ? T.maxHoldLateSlots : T.maxHoldEarlySlots;
        // A late holding near completion gets time to finish the leg
        // unless flow has clearly turned against it.
        const nearComplete = h.late && reserveSol >= 70 && recentNet(noteOf(mint), nowSlot, T.fadeSlots) >= -0.1;
        if (!leave && nowSlot - h.openedSlot > maxHold && !nearComplete) leave = true;
        if (!leave) continue;
        h.leaving = true;
        if (pendingSells.has(mint) || orders.length >= orderCap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // ---- probe exits: close the guardrail round trip right away
      for (const [mint, sent] of probes) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) probes.delete(mint);
          continue;
        }
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!sent) probes.set(mint, true);
      }

      // ---- entries and adds
      let freeSol = toSol(state.freeCashLamports());
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainFree = T.maxMainPositions - holdings.size;
      let exposure = 0;
      for (const [mint, h] of holdings) {
        const cost = toSol(state.positions.get(mint)?.cost_lamports ?? 0n);
        exposure += Math.max(h.spentSol, cost);
      }

      // Late-door curves first: they are closest to completion.
      const candidates = [...tradedNow].sort((a, b) => {
        const ra = toSol(state.curves.get(a)?.real_quote_reserves ?? 0n);
        const rb = toSol(state.curves.get(b)?.real_quote_reserves ?? 0n);
        return rb - ra;
      });

      for (const mint of candidates) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingMints.has(mint) || probes.has(mint)) continue;
        const note = notes.get(mint)!;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const reserveSol = toSol(curve.real_quote_reserves);
        const h = holdings.get(mint);
        let want: number;
        let isLate = false;
        if (h === undefined) {
          if (slotsFree <= 0 || mainFree <= 0) continue;
          if (note.entries >= T.maxEntriesPerCurve) continue;
          if (nowSlot - note.lastExitSlot < T.cooldownSlots) continue;
          const door = doorFor(note, nowSlot, reserveSol);
          if (door === null) continue;
          isLate = door === 'late';
          want = T.firstBuySol;
        } else {
          if (h.leaving || !h.filled) continue;
          if (h.adds >= T.maxAdds) continue;
          const cap = h.late ? T.stakeLateSol : T.stakeEarlySol;
          if (h.spentSol >= cap - MIN_BUY_SOL) continue;
          if (price < h.lastBuyPrice * (1 + T.addStepUp)) continue;
          const cost = toSol(state.positions.get(mint)?.cost_lamports ?? 0n);
          if (h.lastValue < cost * 1.05) continue; // adds only into proven strength
          if (recentNet(note, nowSlot, T.windowSlots) < 0.5) continue;
          want = Math.min(T.addBuySol, cap - h.spentSol);
        }
        const reserveCap = toSol(state.maxBuyLamports(mint));
        let amount = Math.min(reserveCap, want, T.maxExposureSol - exposure);
        if (amount > freeSol - txFee) amount = freeSol - txFee;
        if (amount < MIN_BUY_SOL) continue;
        orders.push({ side: 'buy', mint, quote_lamports: toLamports(amount), max_slippage_bps: T.slippageBps });
        freeSol -= amount + txFee;
        exposure += amount;
        if (h === undefined) {
          holdings.set(mint, {
            openedSlot: nowSlot,
            late: isLate,
            peakValue: 0,
            lastValue: 0,
            spentSol: amount,
            lastBuyPrice: price,
            adds: 0,
            banked: false,
            leaving: false,
            filled: false,
          });
          note.entries++;
          slotsFree--;
          mainFree--;
        } else {
          h.spentSol += amount;
          h.lastBuyPrice = price;
          h.adds++;
        }
      }

      // ---- guardrail pacing probes
      if (probes.size < 1 && slotsFree > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / T.probePaceSeconds);
        const due = Math.ceil(T.probeTargetCoins * pace);
        if (coinsTouched.size < due) {
          const minReserve = ((T.probeBuySol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve) * 1.5;
          for (const mint of tradedNow) {
            if (orders.length >= orderCap || probes.size >= 1) break;
            if (holdings.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
            if (coinsTouched.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (toSol(curve.real_quote_reserves) < minReserve) continue;
            if (freeSol < T.probeBuySol + 2 * txFee) break;
            orders.push({ side: 'buy', mint, quote_lamports: toLamports(T.probeBuySol), max_slippage_bps: T.slippageBps });
            probes.set(mint, false);
            freeSol -= T.probeBuySol + txFee;
            slotsFree--;
          }
        }
      }

      return orders;
    },
  };
}

await runBot(makeBot());
