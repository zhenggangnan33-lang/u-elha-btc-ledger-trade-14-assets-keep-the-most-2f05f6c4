// Paroli Ledger — a trend-following BTC ledger bot, built fresh.
//
// It starts with 1 BTC of paper money and trades ETH, SOL and RAY against
// BTC on 15-minute candles, paying a 0.3% fee per trade. The score is final
// BTC times (1 - worst drawdown), so the bot rides uptrends, sits out
// downtrends, and never gives back much when it is wrong.
//
// One file, no imports, no dependencies, no randomness, no clock, no
// network: the same candles give the same decisions on every line.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin,
// one JSON decision per line on stdout, in lockstep:
//   in:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//   out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.

const STEP_MS = 15 * 60_000;
const FEE_NUM = 9970n; // a trade keeps 9970 of every 10000: the 0.3% fee
const FEE_DEN = 10000n;
const QTY_PER_UNIT = 10n ** 12n;

const WARMUP_CLOSES = 100; // closes seen before the first entry is allowed
const EMA_FAST = 21;
const EMA_SLOW = 100;
const BREAKOUT_BARS = 20; // an entry clears its own 20-bar high
const PYRAMID_BARS = 60; // a pyramid add needs a fresh 60-bar high
const MAX_ADDS = 2; // pyramid adds per position, at least 8 steps apart
const ADD_GAP_STEPS = 8;
const BASE_PCT = 25; // entry size, percent of total holdings
const BROAD_PCT = 45; // entry size when another asset broke out recently
const BROAD_WINDOW_STEPS = 8;
const PYRAMID_PCT = 20; // each pyramid add, percent of total holdings
const HARD_STOP_NUM = 975n; // exit when the close falls 2.5% under the entry fill
const TRAIL_NUM = 950n; // exit when the close falls 5% under the highest close since entry
const STOP_DEN = 1000n;
const MIN_PCT = 20; // the replay's minimum trade size; sizing never goes under it

/** A buy's spend in pBTC, or a sell's quantity in 10^-12 units. */
interface PendingOrder {
  side: 'buy' | 'sell';
  amount: bigint;
  /** t of the line the order was decided on; it fills on the next line. */
  t: number;
  /** A buy that opens a position (an entry), rather than a pyramid add. */
  entry: boolean;
}

interface AssetState {
  /** Closes seen, in order, as BigInt pBTC. */
  closes: bigint[];
  /** Latest close seen (the mark the replay values the position at). */
  latest: bigint;
  emaFast: number; // NaN until the first close seeds it
  emaSlow: number;
  /** Position quantity in 10^-12 units, as the mirror holds it. */
  qty: bigint;
  /** Open the entry buy filled at (0n while flat). */
  entryFill: bigint;
  /** Close on the line the entry buy was decided on. */
  entryDecisionClose: bigint;
  /** Highest close since the entry (the entry decision's close included). */
  highestClose: bigint;
  /** Pyramid adds that filled into this position. */
  adds: number;
  /** Step of the last pyramid fill. */
  lastAddStep: number;
  /** Spends of the buys that filled into this position. */
  totalSpend: bigint;
  /** The order waiting to fill, if any. */
  pending: PendingOrder | null;
  /** Consecutive losing round trips: halves size at 2, quarters it at 3. */
  lossStreak: number;
  /** Step of the last entry-buy decision (-1e9 when none). */
  lastEntryStep: number;
}

const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;
const valueAt = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;

/** Highest of the closes before the current one, over the last `n` of them. */
function prevHigh(closes: readonly bigint[], n: number): bigint {
  // closes holds the current close last; the window is the n before it.
  const start = Math.max(0, closes.length - 1 - n);
  let hi = 0n;
  for (let i = start; i < closes.length - 1; i++) {
    const c = closes[i]!;
    if (c > hi) hi = c;
  }
  return hi;
}

export function createBot(): (line: string) => string {
  let btc = 10n ** 12n; // the mirror's BTC balance, pBTC
  let firstT: number | null = null;
  const states = new Map<Asset, AssetState>();

  function stateOf(asset: Asset): AssetState {
    let s = states.get(asset);
    if (s === undefined) {
      s = {
        closes: [],
        latest: 0n,
        emaFast: NaN,
        emaSlow: NaN,
        qty: 0n,
        entryFill: 0n,
        entryDecisionClose: 0n,
        highestClose: 0n,
        adds: 0,
        lastAddStep: -1e9,
        totalSpend: 0n,
        pending: null,
        lossStreak: 0,
        lastEntryStep: -1e9,
      };
      states.set(asset, s);
    }
    return s;
  }

  /** Mirror equity: BTC plus every position at its latest close, no fee. */
  function equity(): bigint {
    let e = btc;
    for (const s of states.values()) {
      if (s.qty > 0n) e += valueAt(s.qty, s.latest);
    }
    return e;
  }

  /** Spends of buys still waiting to fill, across all assets. */
  function waitingBuys(): bigint {
    let w = 0n;
    for (const s of states.values()) {
      if (s.pending !== null && s.pending.side === 'buy') w += s.pending.amount;
    }
    return w;
  }

  function decide(line: string): string {
    let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
    try {
      c = JSON.parse(line);
    } catch {
      return '{"action":"hold"}';
    }
    if (c === null || typeof c !== 'object') return '{"action":"hold"}';
    const { asset, t, open, close } = c;
    if (
      typeof asset !== 'string' ||
      !ASSETS.includes(asset as Asset) ||
      !Number.isSafeInteger(t) ||
      typeof open !== 'string' ||
      typeof close !== 'string' ||
      !/^[0-9]{1,20}$/.test(open) ||
      !/^[0-9]{1,20}$/.test(close)
    ) {
      return '{"action":"hold"}';
    }
    const a = asset as Asset;
    const o = BigInt(open);
    const k = BigInt(close);
    if (firstT === null) firstT = t as number;
    const step = Math.round(((t as number) - firstT) / STEP_MS);
    const s = stateOf(a);

    // Settle this asset's pending order: it filled at this line's open when
    // this is the very next step, and was rejected when the asset had no
    // candle at the next step (its t is older than one step back).
    if (s.pending !== null) {
      const p = s.pending;
      if (p.t === (t as number) - STEP_MS) {
        if (p.side === 'buy') {
          const q = (afterFee(p.amount) * QTY_PER_UNIT) / o;
          if (q === 0n) {
            // Rejected at the fill (zero quantity): the position never opened.
            s.pending = null;
          } else {
            btc -= p.amount;
            s.qty += q;
            s.totalSpend += p.amount;
            if (p.entry) {
              s.entryFill = o;
              s.highestClose = s.entryDecisionClose;
              s.adds = 0;
              s.lastAddStep = -1e9;
            } else {
              s.adds += 1;
              s.lastAddStep = step;
            }
            s.pending = null;
          }
        } else {
          // A sell fills at this open; a full exit closes the round trip.
          const gross = valueAt(p.amount, o);
          const proceeds = afterFee(gross);
          btc += proceeds;
          s.qty -= p.amount;
          if (s.qty === 0n) {
            if (proceeds > s.totalSpend) s.lossStreak = 0;
            else s.lossStreak += 1;
            s.entryFill = 0n;
            s.entryDecisionClose = 0n;
            s.highestClose = 0n;
            s.adds = 0;
            s.totalSpend = 0n;
          }
          s.pending = null;
        }
      } else if (p.t < (t as number) - STEP_MS) {
        // No candle at the next step: the order was rejected, nothing changed.
        s.pending = null;
      }
      // A pending order from this same step cannot happen: one line per
      // asset per step. If it ever did, leave it for the next line.
    }

    // Take in this close: the averages, the highs and the trailing peak.
    s.closes.push(k);
    s.latest = k;
    const kf = Number(k);
    if (Number.isNaN(s.emaFast)) {
      s.emaFast = kf;
      s.emaSlow = kf;
    } else {
      s.emaFast += (kf - s.emaFast) * (2 / (EMA_FAST + 1));
      s.emaSlow += (kf - s.emaSlow) * (2 / (EMA_SLOW + 1));
    }
    if (s.qty > 0n && k > s.highestClose) s.highestClose = k;

    // One order at most waits per asset: while one does, hold.
    if (s.pending !== null) return '{"action":"hold"}';

    const e = equity();

    if (s.qty > 0n) {
      // Holding: exits first, then a pyramid add on a fresh 60-bar high.
      const hardStop = k * STOP_DEN < s.entryFill * HARD_STOP_NUM;
      const trailStop = k * STOP_DEN < s.highestClose * TRAIL_NUM;
      const trendFlip = s.emaFast < s.emaSlow;
      if (hardStop || trailStop || trendFlip) {
        s.pending = { side: 'sell', amount: s.qty, t: t as number, entry: false };
        return '{"action":"sell","pct":100}';
      }
      if (s.adds < MAX_ADDS && step - s.lastAddStep >= ADD_GAP_STEPS && k > prevHigh(s.closes, PYRAMID_BARS)) {
        const spend = (e * BigInt(PYRAMID_PCT)) / 100n;
        if (spend <= btc - waitingBuys()) {
          s.pending = { side: 'buy', amount: spend, t: t as number, entry: false };
          return `{"action":"buy","pct":${PYRAMID_PCT}}`;
        }
      }
      return '{"action":"hold"}';
    }

    // Flat: enter on a breakout inside an uptrend, after the warm-up.
    if (
      s.closes.length > WARMUP_CLOSES &&
      s.emaFast > s.emaSlow &&
      kf > s.emaFast &&
      k > prevHigh(s.closes, BREAKOUT_BARS)
    ) {
      // A broad rally (another asset broke out within the last 8 steps)
      // earns more size than a lone breakout.
      let broad = false;
      for (const [other, os] of states) {
        if (other !== a && step - os.lastEntryStep >= 0 && step - os.lastEntryStep <= BROAD_WINDOW_STEPS) {
          broad = true;
          break;
        }
      }
      const base = broad ? BROAD_PCT : BASE_PCT;
      const factor = s.lossStreak >= 3 ? 0.25 : s.lossStreak >= 2 ? 0.5 : 1;
      // The replay rejects a buy whose spend is more than the free BTC
      // balance, so a breakout used to be skipped outright whenever the
      // balance could not afford the full 25%/45% entry. Shrink the
      // entry to what the balance affords instead, down to the 20%
      // minimum, so a late breakout still gets its chance instead of
      // being lost for want of a few percent of headroom.
      const free = btc - waitingBuys();
      const afford = e > 0n ? Number((free * 100n) / e) : 0;
      const pct = Math.min(Math.max(MIN_PCT, Math.floor(base * factor)), afford);
      if (pct < MIN_PCT) return '{"action":"hold"}';
      const spend = (e * BigInt(pct)) / 100n;
      if (spend <= free) {
        s.pending = { side: 'buy', amount: spend, t: t as number, entry: true };
        s.entryDecisionClose = k;
        s.totalSpend = 0n;
        s.lastEntryStep = step;
        return `{"action":"buy","pct":${pct}}`;
      }
    }
    return '{"action":"hold"}';
  }

  return decide;
}

// Run the lockstep loop when this file is the program (not when imported
// by a test harness): one line in, one decision out, until stdin ends.
if (process.argv[1] !== undefined && process.argv[1].endsWith('main.ts')) {
  const decide = createBot();
  const stdin = process.stdin;
  let rest: Buffer = Buffer.alloc(0);
  const writeLine = async (s: string): Promise<void> => {
    if (!process.stdout.write(`${s}\n`)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  };
  (async () => {
    for await (const chunk of stdin as AsyncIterable<Buffer>) {
      rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
      for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
        const line = rest.subarray(0, nl).toString('utf8');
        rest = rest.subarray(nl + 1);
        await writeLine(decide(line));
      }
    }
    if (rest.length > 0) await writeLine(decide(rest.toString('utf8')));
  })();
}
