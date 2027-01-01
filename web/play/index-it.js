// "Index it" (RFC-0066 S2, on RFC-0065 S6): a nest the tab has never seen, backfilled from its deploy
// block and sealed here, then followed to the head. A block is sealed only once two RPCs both call it
// finalized, with one hash, and return the same logs for it (finality.js); the light client's header
// check is the published nest's tail, and over a backfill it costs more than the backfill (S6, §12).
// Segments live in `store`, a Map of key to bytes, which a `Nest` reads as it reads the mirror.
import { fetchTail, headBlock, one, witnesses } from "./tail.js";
import { agreedFinalized, agreedLogs } from "./finality.js";

const WINDOW = 20000;
// A window is cut short at this many logs: its logs, rows and their JSON are all held at once, and a
// busy contract's 20,000 blocks were more than a JavaScript string can hold (nuthatch #2234).
const WINDOW_LOGS = 20000;
// How long a backfill waits on a busy RPC with nothing new fetched or sealed before it stops.
const STALL = 600_000;

// `files` is the nest as path to text; `from` its first block, `ceiling` the last it may seal.
// `progress(event)` hears each window. `recent` starts at most that many blocks back from the finalized
// block instead, and `windowed(from)` hears where.
// If the second RPC is dead the state answered has `alone` set to why: nothing more is sealed, and
// `fallback` hears that at once, before the first RPC's rows are fetched on their own. Should the first
// RPC fail then too, `aloneFailed` says why and the state holds what it had.
export async function backfill({ w, files, from, rpc, second, span = 1800, ceiling = Infinity, store, recent, windowed = () => {}, progress = () => {}, waiting, fallback = () => {}, log = () => {} }) {
  let state;
  const start = (finalized) => {
    if (recent) {
      from = Math.max(from, Math.min(finalized, ceiling) - recent + 1);
      windowed(from);
    }
    state = begin({ w, files, from, span, store });
  };
  try {
    witness(rpc, second);
    if (recent) {
      const head = await patience({ from: () => null, waiting })(() => agreedFinalized({ a: rpc, b: second, floor: 0 }));
      if (head.reason) throw new Error(head.reason);
      start(head.ceiling);
    } else start();
    await advance(state, { rpc, second, ceiling, progress, waiting, log });
  } catch (e) {
    if (!e.dead) throw e;
    fallback(e.message);
    try {
      const finalized = Number(BigInt((await one(rpc, "eth_getBlockByNumber", ["finalized", false])).number));
      if (!state) start(finalized);
      await alone(state, { rpc, ceiling: Math.min(finalized, ceiling), log });
    } catch (f) {
      // A recent window that never learnt the finalized block has nothing, from `from`.
      state ??= begin({ w, files, from, span, store });
      state.through ??= state.sealedTo;
      state.aloneFailed = f.message;
    }
    state.alone = e.message;
  }
  return state;
}

function witness(rpc, second) {
  const host = new URL(second).host;
  if (host !== new URL(rpc).host) witnesses.set(host, rpc);
}

// How long the first RPC is fetched from on its own once the second is dead. A short step, so that
// the time is checked often and a failure loses little.
const ALONE_MS = 30_000;
const ALONE_STEP = 2000;

// Rows past the seal from the first RPC alone, up to a window's worth of logs: held unsealed, since
// no second RPC has agreed them. `state.through` is the last block they cover.
async function alone(state, { rpc, ceiling, log }) {
  const t0 = Date.now();
  state.finalized = ceiling;
  state.through = state.sealedTo;
  for (let logs = 0; state.through < ceiling && logs < WINDOW_LOGS && Date.now() - t0 < ALONE_MS; ) {
    const tail = await fetchTail({ rpc, decoder: state.decoder, from: state.through + 1, to: Math.min(ceiling, state.through + ALONE_STEP), maxLogs: WINDOW_LOGS - logs, log });
    for (const [t, rows] of Object.entries(tail.rows)) (state.pending[t] ??= []).push(...rows);
    logs += tail.logs;
    state.logs += tail.logs;
    state.through = tail.to;
  }
}

// Asks again after a busy RPC outlasts one request's patience. Nothing moves until a window is
// agreed, so asking again resumes after the last one that was.
function patience({ since, from, stall = STALL, waiting = () => {} }) {
  const t0 = Date.now();
  return async (what) => {
    for (let n = 0; ; n++) {
      try { return await what(); } catch (e) {
        const pause = Math.max(e.retryAfter ?? 0, Math.min(30_000, 2000 * 2 ** n));
        const moved = since?.() ?? t0;
        if (!e.transient) throw e;
        if (Date.now() - moved + pause > stall) {
          // Following asks again by itself, so only a backfill says it stopped.
          if (!stall) throw e;
          throw new Error(`stopped after ${Math.round((Date.now() - moved) / 1000)} s with nothing new fetched or sealed: ${e.message}`, { cause: e });
        }
        waiting({ from: from(), reason: e.message });
        await new Promise((res) => setTimeout(res, pause));
      }
    }
  };
}

// A nest with nothing sealed yet, resuming at `from`.
export function begin({ w, files, from, span = 1800, store }) {
  const abis = Object.fromEntries(Object.entries(files).filter(([p]) => p.startsWith("abis/")));
  const decoder = new w.Decoder(files["nuthatch.toml"], JSON.stringify(abis));
  return {
    decoder,
    filter: JSON.parse(decoder.filter()),
    sealer: new w.Sealer(from - 1, span),
    store,
    manifest: { tables: {} },
    provisional: {},
    sealedTo: from - 1,
    // Rows fetched and agreed but not yet in a segment: a span is cut only once it is complete, and
    // on Arbitrum a span is 86,400 blocks. They are served from here, not fetched again.
    pending: {},
    finalized: from - 1,
    logs: 0,
    bytes: 0,
    ms: 0,
  };
}

// Seal from where `state` stopped to the block both RPCs call finalized (at most `ceiling`). Answers
// whether anything new was sealed. Called again as finality advances.
export async function advance(state, { rpc, second, ceiling = Infinity, stall = STALL, progress = () => {}, waiting = () => {}, log = () => {} }) {
  witness(rpc, second);
  const t0 = Date.now();
  const spent = state.ms;
  let moved = t0;
  const patiently = patience({ since: () => moved, from: () => state.sealedTo + 1, stall, waiting });
  // Both RPCs' finalized block, which must carry one hash; agreement on logs is checked per window.
  const head = await patiently(() => agreedFinalized({ a: rpc, b: second, floor: state.sealedTo }));
  if (head.reason) {
    // Once following, a finalized block that has not moved yet is the usual answer, not a failure.
    if (state.followed && /nothing past/.test(head.reason)) return false;
    throw new Error(head.reason);
  }
  const finalized = Math.min(head.ceiling, ceiling);
  state.finalized = finalized;
  const before = state.sealedTo;
  // The farthest each fetch of this window has got. A retry going over the same ground is not progress.
  let far = {};
  const reached = (what, n) => { if (n > (far[what] ?? -1)) { far[what] = n; moved = Date.now(); } };
  // Narrowing on silence ends with the stall too, or a dead RPC is halved down to one block first.
  const bound = (since) => ({ since, stall: stall || STALL });
  for (let next = state.sealedTo + 1; next <= finalized; ) {
    const tail = await patiently(() => fetchTail({ rpc, decoder: state.decoder, from: next, to: Math.min(finalized, next + WINDOW - 1), maxLogs: WINDOW_LOGS, ...bound(moved), reached, log }));
    const end = tail.to;
    const fetched = Date.now();
    const agreed = await patiently(() => agreedLogs({ b: second, logs: tail.raw, times: tail.times, filter: state.filter, floor: next - 1, ceiling: end, ...bound(fetched), reached }));
    if (agreed.reason) throw new Error(agreed.reason);
    state.logs += tail.logs;
    state.sealer.push(JSON.stringify(tail.rows));
    for (const [t, rows] of Object.entries(tail.rows)) (state.pending[t] ??= []).push(...rows);
    const sealed = JSON.parse(state.sealer.seal(end));
    sealed.forEach((s, i) => {
      const file = state.sealer.bytes(i);
      state.store.set(`${s.table}/${s.hash}.parquet`, file);
      const meta = { hash: s.hash, from_block: s.from_block, to_block: s.to_block, rows: s.rows };
      const old = state.provisional[s.table];
      // A tail is replaced by the next cut of its table; its file is not read again.
      if (old && old.hash !== s.hash) state.store.delete(`${s.table}/${old.hash}.parquet`);
      delete state.provisional[s.table];
      if (s.provisional) state.provisional[s.table] = meta;
      else {
        (state.manifest.tables[s.table] ??= []).push(meta);
        state.bytes += file.length;
      }
    });
    state.sealedTo = end;
    const through = state.sealer.watermark();
    for (const t of Object.keys(state.pending)) state.pending[t] = state.pending[t].filter((r) => JSON.parse(r).block_number > through);
    next = end + 1;
    moved = Date.now();
    far = {};
    state.ms = spent + Date.now() - t0;
    progress({ through: end, finalized, logs: state.logs, segments: count(state.manifest), ms: state.ms });
  }
  state.followed = true;
  return state.sealedTo > before;
}

const count = (m) => Object.values(m.tables).reduce((n, s) => n + s.length, 0);

// The manifest a `Nest` opens: every sealed segment, plus each table's provisional tail.
export function openable({ manifest, provisional }) {
  const tables = structuredClone(manifest.tables);
  for (const [t, s] of Object.entries(provisional)) (tables[t] ??= []).push(s);
  return JSON.stringify({ tables });
}

// Rows past the seal, to the head: unfinalized, so served and never sealed.
export async function headRows({ decoder, rpc, after }) {
  const to = await headBlock(rpc);
  if (to <= after) return { rows: {}, to: after };
  const tail = await fetchTail({ rpc, decoder, from: after + 1, to });
  return { rows: tail.rows, to };
}

// A `Nest` over `store`, as the worker opens the mirror's.
export function storeFns(store) {
  // A later seal can delete provisional files while this Nest is reading them. Share the immutable bytes.
  const snapshot = new Map(store);
  const get = (key) => {
    const b = snapshot.get(key);
    if (!b) throw new Error(`no segment ${key}`);
    return b;
  };
  return {
    size: async (key) => get(key).length,
    read: async (key, offset, length) => get(key).subarray(offset, offset + length),
  };
}

// What a `Nest` serves past its segments: the agreed rows not yet sealed, then the head's.
export function unsealed(state, head = {}) {
  const out = {};
  for (const [t, rows] of Object.entries(state.pending)) if (rows.length) out[t] = [...rows];
  // Head rows may have been asked for before the seal moved past some of them.
  for (const [t, rows] of Object.entries(head)) (out[t] ??= []).push(...rows.filter((r) => JSON.parse(r).block_number > state.sealedTo));
  return JSON.stringify(out);
}
