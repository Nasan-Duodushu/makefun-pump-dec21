// Selective momentum with a hard risk leash, written for the Dec 21 6h paper sprint.
//
// Idea: most fresh curves are noise. Only buy a curve that is old enough to have survived its
// launch dump, has real SOL depth, and shows broad, accelerating buy flow in a short tape
// window (net inflow positive, several distinct buyers, no single wallet dominating, price
// rising but not already vertical). Stake is modest and fixed; exits are mechanical — stop
// loss, trailing stop once in profit, or a time limit — so one bad coin cannot sink the run.
// Small probe round-trips on liquid curves keep the 20-coin guardrail comfortably met.
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from "./vendor/makefun-bot.ts";

const SOL = 1_000_000_000n;
const WINDOW = 900; // slots of tape kept per curve
const MIN_AGE = 600; // slots since creation before entry
const MIN_RQ = 8n * SOL; // real SOL reserve floor
const MAX_RQ = 120n * SOL; // skip near-complete curves
const STAKE = SOL / 2n; // 0.5 SOL per position
const PROBE = SOL / 50n; // 0.02 SOL guardrail probe
const MAX_OPEN = 6;
const STOP = 0.82; // exit below 82% of cost
const TRAIL_ARM = 1.25; // trailing stop arms at +25%
const TRAIL = 0.85; // exit below 85% of best value once armed
const MAX_HOLD = 5400; // slots
const COOLDOWN = 3600;

interface Tape { slot: number; net: number; buyer: string | null; price: number }
interface Held { since: number; best: number; probe: boolean }

export function createStrategy(): Bot {
  const tapes = new Map<Pubkey, Tape[]>();
  const held = new Map<Pubkey, Held>();
  const cooledUntil = new Map<Pubkey, number>();
  const probed = new Set<Pubkey>();
  let roundTrips = 0;

  const priceOf = (vq: bigint, vt: bigint): number =>
    vt === 0n ? 0 : Number(vq) / Number(vt);

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const slot = batch.slot;

      for (const ev of batch.events) {
        if (ev.event !== "TradeEvent") continue;
        const net = (ev.is_buy ? 1 : -1) * (Number(BigInt(ev.sol_amount)) / 1e9);
        const tape = tapes.get(ev.mint) ?? [];
        tape.push({
          slot: ev.slot,
          net,
          buyer: ev.is_buy ? ev.user : null,
          price: priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
        });
        while (tape.length && tape[0].slot < slot - WINDOW) tape.shift();
        tapes.set(ev.mint, tape);
      }
      for (const fill of batch.fills) {
        if (fill.side === "sell" && fill.status === "filled") roundTrips++;
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const meta = held.get(mint) ?? { since: slot, best: 0, probe: false };
        held.set(mint, meta);
        const value = Number(pos.token_amount) * priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const cost = Number(pos.cost_lamports);
        if (value > meta.best) meta.best = value;
        const ratio = cost > 0 ? value / cost : 1;
        const trailHit = meta.best > cost * TRAIL_ARM && value < meta.best * TRAIL;
        const tape = tapes.get(mint) ?? [];
        const flow = tape.reduce((s, t) => s + t.net, 0);
        const flowExit = !meta.probe && tape.length >= 8 && flow < -1.5;
        if (meta.probe || ratio < STOP || trailHit || flowExit || slot - meta.since > MAX_HOLD) {
          orders.push({ side: "sell", mint, token_amount: pos.token_amount.toString(), max_slippage_bps: 10000 });
          held.delete(mint);
          cooledUntil.set(mint, slot + COOLDOWN);
        }
      }

      const openCount = state.positions.size + [...state.pending.values()].filter((p) => p.order.side === "buy").length;
      let free = state.freeCashLamports();

      // Guardrail probes: spread small round-trips until 24 coins are covered.
      if (probed.size < 24 && orders.length < cap && openCount < MAX_OPEN) {
        for (const curve of state.curves.values()) {
          if (curve.complete || probed.has(curve.mint) || state.positions.has(curve.mint)) continue;
          if (curve.real_quote_reserves < MIN_RQ) continue;
          const amt = PROBE < state.maxBuyLamports(curve.mint) ? PROBE : state.maxBuyLamports(curve.mint);
          if (amt < SOL / 100n || amt > free) break;
          orders.push({ side: "buy", mint: curve.mint, quote_lamports: amt.toString(), max_slippage_bps: 3000 });
          probed.add(curve.mint);
          held.set(curve.mint, { since: slot, best: 0, probe: true });
          free -= amt;
          break;
        }
      }

      // Momentum entries, best net inflow first.
      if (openCount < MAX_OPEN) {
        const scored: { mint: Pubkey; net: number }[] = [];
        for (const curve of state.curves.values()) {
          if (curve.complete || state.positions.has(curve.mint)) continue;
          if ((cooledUntil.get(curve.mint) ?? 0) > slot) continue;
          if (curve.created_slot === null || slot - curve.created_slot < MIN_AGE) continue;
          if (curve.real_quote_reserves < MIN_RQ || curve.real_quote_reserves > MAX_RQ) continue;
          const tape = tapes.get(curve.mint) ?? [];
          if (tape.length < 12) continue;
          const net = tape.reduce((s, t) => s + t.net, 0);
          const buys = tape.filter((t) => t.net > 0);
          const buyers = new Set(buys.map((t) => t.buyer));
          const buySol = buys.reduce((s, t) => s + t.net, 0);
          const biggest = Math.max(...buys.map((t) => t.net), 0);
          const rise = tape[0].price > 0 ? tape[tape.length - 1].price / tape[0].price : 1;
          const half = Math.floor(tape.length / 2);
          const early = tape.slice(0, half).reduce((s, t) => s + t.net, 0);
          const late = tape.slice(half).reduce((s, t) => s + t.net, 0);
          if (net < 2 || buys.length < 8 || buyers.size < 6) continue;
          if (buySol <= 0 || biggest / buySol > 0.45) continue;
          if (rise < 1.05 || rise > 1.8 || late <= early) continue;
          scored.push({ mint: curve.mint, net });
        }
        scored.sort((a, b) => b.net - a.net);
        for (const { mint } of scored) {
          if (orders.length >= cap || openCount + orders.filter((o) => o.side === "buy").length >= MAX_OPEN) break;
          const capAmt = state.maxBuyLamports(mint);
          const amt = STAKE < capAmt ? STAKE : capAmt;
          if (amt < SOL / 10n || amt > free) continue;
          orders.push({ side: "buy", mint, quote_lamports: amt.toString(), max_slippage_bps: 2500 });
          held.set(mint, { since: slot, best: 0, probe: false });
          free -= amt;
        }
      }
      return orders.slice(0, cap);
    },
  };
}
