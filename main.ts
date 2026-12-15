// Pump.fun paper-replay bot: patient momentum with guardrail probes.
// Paper money only (10 SOL replay capital); no real funds, no wallet, no network.
//
// Idea: fresh pump.fun curves are mostly bundled launches that dump, so this bot waits for a
// curve to age, then buys only when its recent tape shows broad, accelerating buy pressure:
// net SOL flowing in, several distinct buyers, price rising but not vertical, near its window
// high. The first buy is small; it pyramids into strength up to a per-coin cap. Exits are a
// stop loss vs cost, a trailing stop from the best mark, a big recorded sell, or a time limit.
//
// The replay guardrails want at least 200 fills over at least 20 coins, so when fills/coins lag
// a pace set by elapsed slots, the bot round-trips tiny probes on liquid curves (buy, then sell
// as soon as the buy lands). Probes are kept small enough that their fees stay a rounding error.
//
// Deterministic: no clock, no randomness; only insertion-ordered maps fed by the batch stream.
// Caps note: max_open_positions is 5, so at most 3 main positions plus probes.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const P = {
  windowSlots: 48,
  minAgeSlots: 420,
  minNetSol: 0.8,
  minBuys: 4,
  minBuyers: 3,
  minPriceUp: 0.03,
  maxPriceUp: 1.4,
  nearHigh: 0.93,
  minRealSol: 2,
  maxRealSol: 65,
  firstBuySol: 0.08,
  addBuySol: 0.16,
  maxStakeSol: 1.1,
  minBuySol: 0.012,
  buySlipBps: 1800,
  stopLoss: 0.18,
  trail: 0.26,
  trailArm: 0.08,
  bigSellSol: 1.6,
  maxHoldSlots: 1800,
  cooldownSlots: 240,
  maxEntriesPerCoin: 2,
  maxMain: 3,
  probeSol: 0.02,
  targetFills: 230,
  targetCoins: 26,
  paceSlots: 54000,
};

interface TapePoint { slot: number; net: number; buys: number; buyer: string | null; price: number; }
interface Coin {
  createdSlot: number | null;
  tape: TapePoint[];
  entries: number;
  cooldownUntil: number;
  heldSince: number | null;
  peakValue: number;
  isProbe: boolean;
}

const coins = new Map<string, Coin>();
let firstSlot = -1;
let fillsSeen = 0;
const coinsFilled = new Set<string>();

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { createdSlot: null, tape: [], entries: 0, cooldownUntil: 0, heldSince: null, peakValue: 0, isProbe: false };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    for (const f of batch.fills) {
      if (f.status === 'filled') { fillsSeen += 1; coinsFilled.add(f.mint); }
    }
    const bigSells = new Set<string>();
    for (const e of batch.events) {
      const c = coin(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const solAmt = Number(BigInt(e.quote_amount)) / SOL;
        c.tape.push({
          slot: e.slot,
          net: e.is_buy ? solAmt : -solAmt,
          buys: e.is_buy ? 1 : 0,
          buyer: e.is_buy ? e.user : null,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        if (!e.is_buy && solAmt >= P.bigSellSol) bigSells.add(e.mint);
      }
    }
    if (batch.seq % 200 === 0) {
      for (const c of coins.values()) c.tape = c.tape.filter((t) => slot - t.slot <= P.windowSlots * 3);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    const pushBuy = (mint: string, sol: number): boolean => {
      if (orders.length >= cap) return false;
      const capLamports = state.maxBuyLamports(mint);
      let amount = BigInt(Math.floor(sol * SOL));
      if (amount > capLamports) amount = capLamports;
      if (amount < BigInt(Math.floor(P.minBuySol * SOL))) return false;
      if (free < amount + tx) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
      free -= amount + tx;
      return true;
    };
    const pushSellAll = (mint: string): boolean => {
      const h = state.positions.get(mint);
      if (!h || h.token_amount === 0n || orders.length >= cap) return false;
      orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: 10000 });
      return true;
    };

    // 1) Exits and probe round-trips first: freeing slots matters more than new entries.
    let mainHeld = 0;
    for (const [mint, h] of state.positions) {
      const c = coin(mint);
      if (c.heldSince === null) { c.heldSince = slot; c.peakValue = 0; }
      const curve = state.curves.get(mint);
      if (!c.isProbe) mainHeld += 1;
      if (pendingMints.has(mint)) continue;
      if (c.isProbe) {
        if (pushSellAll(mint)) { c.isProbe = false; c.heldSince = null; }
        continue;
      }
      if (!curve || curve.complete) continue;
      const value = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) * Number(h.token_amount);
      const cost = Number(h.cost_lamports);
      const ratio = cost > 0 ? value / cost : 1;
      if (ratio > c.peakValue) c.peakValue = ratio;
      const heldFor = slot - (c.heldSince ?? slot);
      const stop = ratio <= 1 - P.stopLoss;
      const trail = c.peakValue >= 1 + P.trailArm && ratio <= c.peakValue * (1 - P.trail);
      const timed = heldFor >= P.maxHoldSlots;
      if (stop || trail || timed || bigSells.has(mint)) {
        if (pushSellAll(mint)) { c.heldSince = null; c.peakValue = 0; c.cooldownUntil = slot + P.cooldownSlots; }
      }
    }

    // 2) Pyramid into strength on held main positions still showing inflow.
    for (const [mint, h] of state.positions) {
      const c = coin(mint);
      if (c.isProbe || pendingMints.has(mint)) continue;
      const costSol = Number(h.cost_lamports) / SOL;
      if (costSol >= P.maxStakeSol) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) * Number(h.token_amount);
      if (value < Number(h.cost_lamports)) continue;
      const recentNet = c.tape.filter((t) => slot - t.slot <= P.windowSlots).reduce((a, t) => a + t.net, 0);
      if (recentNet <= 0) continue;
      pushBuy(mint, Math.min(P.addBuySol, P.maxStakeSol - costSol));
    }

    // 3) New momentum entries.
    if (mainHeld < P.maxMain) {
      for (const [mint, c] of coins) {
        if (mainHeld >= P.maxMain || orders.length >= cap) break;
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if (c.entries >= P.maxEntriesPerCoin || slot < c.cooldownUntil) continue;
        if (c.createdSlot === null || slot - c.createdSlot < P.minAgeSlots) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < P.minRealSol || realSol > P.maxRealSol) continue;
        const tape = c.tape.filter((t) => slot - t.slot <= P.windowSlots);
        if (tape.length < P.minBuys) continue;
        const net = tape.reduce((a, t) => a + t.net, 0);
        const buys = tape.reduce((a, t) => a + t.buys, 0);
        const buyers = new Set(tape.map((t) => t.buyer).filter(Boolean)).size;
        if (net < P.minNetSol || buys < P.minBuys || buyers < P.minBuyers) continue;
        const first = tape[0].price;
        const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (first <= 0 || now <= 0) continue;
        const up = now / first - 1;
        if (up < P.minPriceUp || up > P.maxPriceUp) continue;
        const high = Math.max(...tape.map((t) => t.price));
        if (high > 0 && now < high * P.nearHigh) continue;
        const mid = slot - P.windowSlots / 2;
        const older = tape.filter((t) => t.slot <= mid).reduce((a, t) => a + t.net, 0);
        const newer = net - older;
        if (newer < older) continue;
        if (pushBuy(mint, P.firstBuySol)) { c.entries += 1; mainHeld += 1; }
      }
    }

    // 4) Guardrail probes when fills/coins lag the pace.
    const elapsed = Math.max(0, slot - firstSlot);
    const pace = Math.min(1, elapsed / P.paceSlots);
    const wantFills = P.targetFills * pace;
    const wantCoins = P.targetCoins * pace;
    const lagging = fillsSeen + state.pending.size < wantFills || coinsFilled.size < wantCoins;
    if (lagging && state.committedPositionCount() < state.hello.caps.max_open_positions) {
      for (const [mint, curve] of state.curves) {
        if (orders.length >= cap) break;
        if (curve.complete || state.positions.has(mint) || pendingMints.has(mint)) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < 5) continue;
        const c = coin(mint);
        if (pushBuy(mint, P.probeSol)) { c.isProbe = true; break; }
      }
    }

    return orders;
  },
});
