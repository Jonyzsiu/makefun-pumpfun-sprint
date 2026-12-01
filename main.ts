// Six-Hour Pump.fun Paper Trading Sprint — momentum breakout bot.
// Protocol: agent-fun/replay/v2 (newline-delimited JSON on stdin/stdout).
//   hello -> batches (slot, events, marks, fills, account) -> done.
// The bot reads every batch, tracks each mint's bonding-curve price from
// TradeEvent post-trade reserves (and marks for held mints), buys young
// coins that already show real demand, and exits on take-profit, stop-loss,
// trailing fade, or max hold time. Fully deterministic: no clocks, no
// randomness, no network, no environment reads — every decision is a pure
// function of the replayed data, so two runs produce byte-identical replies.
//
// Strategy (tuned on the dev window via the kit's grade-local; 8 variants
// graded, this one best at -0.30 SOL on dev, guardrails met, drawdown 3.6%):
//   BUY  a coin that is young (60..1500 slots old), has risen >=80% from its
//        creation price, is still rising (>=25% over the last ~120 slots),
//        shows buy dominance (>=70% of recent quote volume is buys, >=1.5 SOL
//        of buys in the window), and whose real SOL reserves are deep enough
//        for a >=0.01 SOL order (the 1%-of-real-reserve cap binds early, so
//        this filters to coins with genuine early flow). Size 0.08 SOL,
//        capped at 0.95% of real reserves. At most 5 open positions, one per
//        mint, no re-entry.
//   SELL the whole position at +40% take-profit, -15% stop-loss, a 10%
//        fade from the peak since entry, or 600 slots max hold. Sells accept
//        up to 50% slippage: a tight sell slippage rejects the exit exactly
//        when the coin is crashing, and the retry fills far worse later.
//   Fees per round trip are ~2.5% curve fees + 2x 105k lamports tx fees,
//   so exits are sized well clear of cost.

const LAMPORTS_PER_SOL = 1_000_000_000n;

// --- tunables ---------------------------------------------------------------
const TARGET_BUY_LAMPORTS = 80_000_000n; // 0.08 SOL per entry
const MIN_BUY_LAMPORTS = 10_500_000n; // guardrail round trips need >= 0.01 SOL
const MAX_BUY_BPS_OF_RQ = 95; // stay just under the 100 bps size cap
const MIN_REAL_RESERVES_LAMPORTS = 1_100_000_000n; // >= ~1.1 SOL real reserves
const MIN_AGE_SLOTS = 60;
const MAX_AGE_SLOTS = 1500; // ~10 min
const MIN_RISE_FROM_CREATION_BPS = 8000; // +80%
const MIN_RECENT_RISE_BPS = 2500; // +25% over the recent window
const RECENT_WINDOW_SLOTS = 120;
const MIN_BUY_SHARE_BPS = 7000; // >= 70% of recent quote volume is buys
const MIN_RECENT_BUY_VOLUME_LAMPORTS = 1_500_000_000n; // >= 1.5 SOL of buys in the window
const MIN_RECENT_TRADES = 5;
const TAKE_PROFIT_BPS = 4000; // +40%
const STOP_LOSS_BPS = 1500; // -15%
const TRAILING_FADE_BPS = 1000; // -10% from peak since entry
const MAX_HOLD_SLOTS = 600; // ~4 min
const MAX_SLIPPAGE_BPS = 500; // buys: refuse to chase a spike
// Sells: accept up to 50% worse than the decision price. A tight sell
// slippage rejects the exit exactly when the coin is crashing, and the
// retry fills far worse later (dev window: -84% and -77% fills).
const MAX_SELL_SLIPPAGE_BPS = 5000;
const MAX_BUYS_PER_BATCH = 2;

// --- helpers ----------------------------------------------------------------
const SCALE = 1_000_000_000n; // price scale: lamports per token * 1e9

function priceOf(vq: bigint, vt: bigint): bigint {
  if (vt <= 0n) return 0n;
  return (vq * SCALE) / vt;
}

// rise of `now` over `base`, in bps (rounded down). Both scaled prices.
function riseBps(now: bigint, base: bigint): bigint {
  if (base <= 0n) return 0n;
  return ((now - base) * 10_000n) / base;
}

interface Trade {
  slot: number;
  isBuy: boolean;
  quote: bigint;
  price: bigint;
}

interface MintState {
  createdSlot: number;
  createPrice: bigint;
  lastPrice: bigint;
  lastSlot: number;
  realQuote: bigint; // real SOL reserves at last observation
  complete: boolean;
  trades: Trade[]; // recent trades, oldest first (bounded)
  traded: boolean; // we already completed a round trip here
}

interface Position {
  entryPrice: bigint; // scaled price paid (quote/token), from the buy fill
  entrySlot: number;
  peakPrice: bigint;
}

const mints = new Map<string, MintState>();
const positions = new Map<string, Position>(); // mint -> our entry info
const pendingBuys = new Set<string>(); // mints with a buy order awaiting fill
const pendingSells = new Set<string>(); // mints with a sell order awaiting fill

let seqCounter = 0;
let orderCounter = 0;

function nextClientId(prefix: string): string {
  orderCounter += 1;
  return `${prefix}-${seqCounter}-${orderCounter}`;
}

interface Order {
  side: "buy" | "sell";
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

interface AccountPosition {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}

// --- main loop --------------------------------------------------------------
async function main(): Promise<void> {
  let buffer = "";
  let hello: any = null;

  for await (const chunk of process.stdin) {
    buffer += chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (line.trim().length === 0) continue;
      const msg = JSON.parse(line);
      if (msg.type === "hello") {
        hello = msg;
      } else if (msg.type === "batch") {
        const reply = onBatch(msg);
        process.stdout.write(JSON.stringify(reply) + "\n");
      } else if (msg.type === "done") {
        return;
      }
    }
  }
  void hello;
}

function onBatch(batch: any): { type: "reply"; seq: number; orders: Order[] } {
  const slot: number = batch.slot;
  const seq: number = batch.seq;
  seqCounter = seq;
  const orders: Order[] = [];

  // 1. Ingest events: track every mint's price and recent flow.
  for (const ev of batch.events as any[]) {
    if (ev.event === "CreateEvent") {
      if (!mints.has(ev.mint)) {
        mints.set(ev.mint, {
          createdSlot: ev.slot,
          createPrice: priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
          lastPrice: priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
          lastSlot: ev.slot,
          realQuote: 0n,
          complete: false,
          trades: [],
          traded: false,
        });
      }
    } else if (ev.event === "TradeEvent") {
      const st = mints.get(ev.mint);
      if (!st) continue;
      const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      st.lastPrice = p;
      st.lastSlot = ev.slot;
      st.realQuote = BigInt(ev.real_quote_reserves);
      st.trades.push({ slot: ev.slot, isBuy: ev.is_buy, quote: BigInt(ev.quote_amount), price: p });
      if (st.trades.length > 40) st.trades.splice(0, st.trades.length - 40);
    } else if (ev.event === "CompleteEvent") {
      const st = mints.get(ev.mint);
      if (st) st.complete = true;
    }
  }

  // 2. Ingest fills: record entries, clear pending orders.
  for (const f of batch.fills as any[]) {
    if (f.side === "buy" && f.status === "filled") {
      const paid = BigInt(f.quote_lamports);
      const tokens = BigInt(f.token_amount);
      if (tokens > 0n) {
        positions.set(f.mint, {
          entryPrice: (paid * SCALE) / tokens,
          entrySlot: f.slot,
          peakPrice: (paid * SCALE) / tokens,
        });
      }
      pendingBuys.delete(f.mint);
    } else if (f.side === "buy") {
      pendingBuys.delete(f.mint); // rejected / failed: free the mint
    } else if (f.side === "sell") {
      pendingSells.delete(f.mint);
      // Position/traded bookkeeping happens in step 4 against the
      // authoritative account: a partial sell leaves tokens held.
    }
  }

  // 3. Marks refresh the price of held / pending mints.
  for (const mk of batch.marks as any[]) {
    const st = mints.get(mk.mint);
    if (!st) continue;
    const p = priceOf(BigInt(mk.virtual_quote_reserves), BigInt(mk.virtual_token_reserves));
    st.lastPrice = p;
    st.lastSlot = mk.slot;
    st.realQuote = BigInt(mk.real_quote_reserves);
    const pos = positions.get(mk.mint);
    if (pos && p > pos.peakPrice) pos.peakPrice = p;
  }

  const account = batch.account as { cash_lamports: string; positions: AccountPosition[] };
  const held = new Map<string, bigint>();
  for (const p of account.positions) held.set(p.mint, BigInt(p.token_amount));
  const cash = BigInt(account.cash_lamports);

  // Reconcile our entry bookkeeping with the authoritative account: a
  // mint no longer held is closed (round trip done, no re-entry).
  for (const [mint, pos] of positions) {
    if (!held.has(mint)) {
      const st = mints.get(mint);
      if (st) st.traded = true;
      positions.delete(mint);
    }
    void pos;
  }

  // 4. Exits first: TP / SL / trailing fade / max hold, full position.
  for (const [mint, tokens] of held) {
    if (tokens <= 0n || pendingSells.has(mint)) continue;
    const st = mints.get(mint);
    const pos = positions.get(mint);
    if (!st || !pos || pos.entryPrice <= 0n) continue;
    const now = st.lastPrice;
    const gainBps = riseBps(now, pos.entryPrice);
    // Fade from peak: riseBps(peak, now) is positive when now < peak.
    const fadeBps = pos.peakPrice > now ? riseBps(pos.peakPrice, now) : 0n;
    const heldSlots = slot - pos.entrySlot;
    const shouldSell =
      gainBps >= BigInt(TAKE_PROFIT_BPS) ||
      gainBps <= -BigInt(STOP_LOSS_BPS) ||
      fadeBps >= BigInt(TRAILING_FADE_BPS) ||
      heldSlots >= MAX_HOLD_SLOTS;
    if (shouldSell) {
      orders.push({
        side: "sell",
        client_id: nextClientId("s"),
        mint,
        token_amount: tokens.toString(),
        max_slippage_bps: MAX_SELL_SLIPPAGE_BPS,
      });
      pendingSells.add(mint);
    }
  }

  // 5. Entries: scan for the strongest young momentum setups.
  const openCount = held.size + pendingBuys.size;
  const freeSlots = 5 - openCount;
  if (freeSlots > 0 && orders.length < 16) {
    const candidates: { mint: string; score: bigint; size: bigint }[] = [];
    for (const [mint, st] of mints) {
      if (st.complete || st.traded || held.has(mint) || pendingBuys.has(mint)) continue;
      const age = slot - st.createdSlot;
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
      if (st.trades.length < MIN_RECENT_TRADES) continue;
      if (st.realQuote < MIN_REAL_RESERVES_LAMPORTS) continue;
      if (st.createPrice <= 0n || st.lastPrice <= 0n) continue;
      // Rise from creation.
      const rise = riseBps(st.lastPrice, st.createPrice);
      if (rise < BigInt(MIN_RISE_FROM_CREATION_BPS)) continue;
      // Recent momentum: price vs the earliest trade still in the window.
      const windowStart = slot - RECENT_WINDOW_SLOTS;
      let basePrice = 0n;
      let buyVol = 0n;
      let totalVol = 0n;
      let recentTrades = 0;
      for (const t of st.trades) {
        if (t.slot < windowStart) continue;
        recentTrades += 1;
        totalVol += t.quote;
        if (t.isBuy) buyVol += t.quote;
        if (basePrice === 0n) basePrice = t.price;
      }
      if (recentTrades < MIN_RECENT_TRADES || basePrice <= 0n || totalVol <= 0n) continue;
      if (buyVol < MIN_RECENT_BUY_VOLUME_LAMPORTS) continue;
      const recentRise = riseBps(st.lastPrice, basePrice);
      if (recentRise < BigInt(MIN_RECENT_RISE_BPS)) continue;
      if ((buyVol * 10_000n) / totalVol < BigInt(MIN_BUY_SHARE_BPS)) continue;
      // Size: target, capped at 0.95% of real reserves, never below the min.
      let size = TARGET_BUY_LAMPORTS;
      const cap = (st.realQuote * BigInt(MAX_BUY_BPS_OF_RQ)) / 10_000n;
      if (size > cap) size = cap;
      if (size < MIN_BUY_LAMPORTS) continue;
      // Cash check: size + one tx fee must be on hand.
      if (cash < size + 200_000n) continue;
      // Score by total rise from creation (strongest momentum first).
      candidates.push({ mint, score: rise, size });
    }
    candidates.sort((a, b) => {
      if (a.score !== b.score) return a.score > b.score ? -1 : 1;
      return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
    });
    const buys = Math.min(freeSlots, MAX_BUYS_PER_BATCH, candidates.length, 16 - orders.length);
    for (let i = 0; i < buys; i++) {
      const c = candidates[i]!;
      orders.push({
        side: "buy",
        client_id: nextClientId("b"),
        mint: c.mint,
        quote_lamports: c.size.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      pendingBuys.add(c.mint);
    }
  }

  return { type: "reply", seq, orders };
}

main().catch((err) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
