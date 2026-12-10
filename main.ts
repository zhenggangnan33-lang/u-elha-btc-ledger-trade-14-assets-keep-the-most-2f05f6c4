// Paroli Ledger — a trend-following BTC ledger bot.
//
// One file, no imports, erasable TypeScript (node 22 runs it as it is).
// Reads one closed 15-minute candle per line on stdin, quoted in BTC, and
// answers each line with exactly one decision before the next line is read:
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// N is a whole number from 20 to 100, a percent of total holdings.
// stdin ends after the last line; the bot then exits. Nothing else is
// written to stdout. Deterministic: no clock, no randomness, no network.
//
// Strategy (see STRATEGY.md for the full write-up):
//   Per asset (ETH, SOL, RAY vs BTC) it tracks EMA21 and EMA100 on closes.
//   It only buys when the fast average sits above the slow one and the close
//   rides above the fast average having cleared its own 20-bar high — a
//   breakout inside an established uptrend. It pyramids into winners on
//   fresh 60-bar highs, exits on a hard stop, a trailing stop, or a trend
//   flip, and sizes down after consecutive losing round trips. A broad
//   breakout (another asset breaking out within the last 8 steps) sizes the
//   entry up. It mirrors the ledger exactly (balances, positions, pending
//   fills) in integers, so it never orders what it cannot pay for.

const PBTC = 10n ** 12n;
const STEP_MS = 15 * 60_000;
const START_BTC = PBTC;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;

// ---- tuned parameters (practice window Dec 1-4, 288 steps x 3 assets) ----
const EMA_FAST = 21;
const EMA_SLOW = 100;
const WARMUP_BARS = 100; // entries only once 100 closes are seen
const LOOKBACK_SHORT = 20; // entry: close above its own 20-bar high
const LOOKBACK_LONG = 60; // pyramid: fresh 60-bar high
const BASE_PCT = 25; // entry size, percent of total holdings
const BOOST_PCT = 45; // entry size when another asset just broke out
const BOOST_WINDOW = 8; // steps: how recent the other breakout must be
const ADD_PCT = 20; // pyramid add size
const MAX_ADDS = 2; // pyramid adds per position
const ADD_GAP = 8; // steps between pyramid adds
const HARD_STOP = 0.025; // sell when close falls 2.5% under the entry fill
const TRAIL = 0.05; // sell when close falls 5% under the peak since entry
const HOLD = '{"action":"hold"}\n';

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

interface Position {
  held: boolean;
  entry: number; // fill open of the first entry, as a float price
  peak: number; // highest close seen while held
  adds: number;
  lastAdd: number; // step of the last pyramid fill
}

interface AssetState {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  pos: Position;
  pending: { side: 'buy' | 'sell'; t: number; amount: bigint } | null;
  lastBreakout: number;
}

const states = new Map<string, AssetState>();
let t0: number | null = null;
let btc = START_BTC;
const qty = new Map<string, bigint>();
const latest = new Map<string, bigint>();
let losses = 0; // consecutive losing round trips, all assets together

function stateFor(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) {
    s = {
      closes: [],
      emaFast: null,
      emaSlow: null,
      pos: { held: false, entry: 0, peak: 0, adds: 0, lastAdd: -1e9 },
      pending: null,
      lastBreakout: -1e9,
    };
    states.set(asset, s);
    qty.set(asset, 0n);
  }
  return s;
}

function equity(): bigint {
  let e = btc;
  for (const [a, q] of qty) {
    if (q > 0n) e += value(q, latest.get(a)!);
  }
  return e;
}

/** Settle the order decided on this asset's previous line, if it filled. */
function settlePending(s: AssetState, asset: string, t: number, open: bigint, step: number): void {
  const pend = s.pending;
  if (pend === null) return;
  s.pending = null;
  if (t !== pend.t + STEP_MS) return; // no candle at the next step: rejected
  const pos = s.pos;
  if (pend.side === 'buy') {
    const q = (afterFee(pend.amount) * PBTC) / open;
    if (q === 0n) return;
    btc -= pend.amount;
    qty.set(asset, qty.get(asset)! + q);
    if (!pos.held) {
      pos.held = true;
      pos.entry = Number(open);
      pos.peak = Number(open);
      pos.adds = 0;
    } else {
      pos.adds += 1;
      pos.lastAdd = step;
    }
  } else {
    const gross = value(pend.amount, open);
    btc += afterFee(gross);
    const left = qty.get(asset)! - pend.amount;
    qty.set(asset, left > 0n ? left : 0n);
    if (qty.get(asset) === 0n && pos.held) {
      if (Number(open) / pos.entry - 1 < 0) losses += 1;
      else losses = 0;
      pos.held = false;
      pos.adds = 0;
    }
  }
}

function tryBuy(s: AssetState, asset: string, t: number, pct: number): string {
  const e = equity();
  let spend = (e * BigInt(pct)) / 100n;
  if (spend > btc) {
    const pct2 = e === 0n ? 0 : Number((btc * 100n) / e);
    if (pct2 < 20) return HOLD;
    pct = pct2;
    spend = (e * BigInt(pct)) / 100n;
  }
  s.pending = { side: 'buy', t, amount: spend };
  return `{"action":"buy","pct":${pct}}\n`;
}

function trySell(s: AssetState, asset: string, t: number, close: bigint): string {
  const left = qty.get(asset)!;
  if (left <= 0n) return HOLD;
  const e = equity();
  const want = e; // pct 100: the whole position
  let q = (want * PBTC) / close;
  if (q > left) q = left;
  s.pending = { side: 'sell', t, amount: q };
  return '{"action":"sell","pct":100}\n';
}

function maxOf(xs: number[]): number {
  let m = -Infinity;
  for (const x of xs) if (x > m) m = x;
  return m;
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  if (t0 === null) t0 = t as number;
  const step = Math.round(((t as number) - t0) / STEP_MS);
  const s = stateFor(asset);
  const o = BigInt(open);
  const k = BigInt(close);
  latest.set(asset, k);
  settlePending(s, asset, t as number, o, step);

  const price = Number(k);
  if (s.emaFast === null) {
    s.emaFast = price;
    s.emaSlow = price;
  } else {
    const af = 2 / (EMA_FAST + 1);
    const as = 2 / (EMA_SLOW + 1);
    s.emaFast += af * (price - s.emaFast);
    s.emaSlow += as * (price - s.emaSlow);
  }
  s.closes.push(price);
  const pos = s.pos;
  if (pos.held && price > pos.peak) pos.peak = price;

  const up = (s.emaFast as number) > (s.emaSlow as number);
  const closes = s.closes;
  const freshLong =
    closes.length > LOOKBACK_LONG && price > maxOf(closes.slice(-LOOKBACK_LONG - 1, -1));
  const entrySignal =
    closes.length > LOOKBACK_SHORT &&
    price > (s.emaFast as number) &&
    price > maxOf(closes.slice(-LOOKBACK_SHORT - 1, -1));
  if (freshLong) s.lastBreakout = step;

  // Exits first: a position is defended before any new entry is considered.
  if (pos.held) {
    if (price < pos.entry * (1 - HARD_STOP)) return trySell(s, asset, t as number, k);
    if (price < pos.peak * (1 - TRAIL)) return trySell(s, asset, t as number, k);
    if (!up) return trySell(s, asset, t as number, k);
    if (freshLong && pos.adds < MAX_ADDS && step - pos.lastAdd >= ADD_GAP) {
      return tryBuy(s, asset, t as number, ADD_PCT);
    }
    return HOLD;
  }

  // Entries: an uptrend breakout, after the warm-up, while the window runs.
  if (closes.length > WARMUP_BARS && up && entrySignal) {
    let pct = BASE_PCT;
    for (const [other, os] of states) {
      if (other !== asset && step - os.lastBreakout <= BOOST_WINDOW) {
        pct = BOOST_PCT;
        break;
      }
    }
    if (losses >= 3) pct = Math.max(20, Math.floor(pct / 4));
    else if (losses >= 2) pct = Math.max(20, Math.floor(pct / 2));
    return tryBuy(s, asset, t as number, pct);
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
