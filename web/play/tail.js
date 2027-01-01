// The live tail's fetch (RFC-0065 S3): the nest's logs over a block range from one RPC, each block's
// timestamp, then nuthatch's decoder (in wasm) for the rows. Shared by the worker and bench/tail-gate.mjs.
// Nothing here is verified: the rows are whatever this RPC said, which is why the page says so.

const SAMPLE = 20;
/// How far before the mirror's cut the tail starts: a table's unpublished rows are under three hours of
/// chain time old (nuthatch #2084), 900 mainnet slots, so twice that covers missed slots too.
export const MARGIN = 1800;

/// Per RPC host: requests, their total time, answers that were busy or refused and the last reason, so a page
/// can say which endpoint is slow or failing rather than sit on "Backfilling" (burrmill-wasm#26).
export const health = new Map();
function note(rpc, ms, problem) {
  const host = new URL(rpc).host;
  const h = health.get(host) ?? health.set(host, { calls: 0, ms: 0, problems: 0, reason: null, at: 0 }).get(host);
  h.calls += ms === null ? 0 : 1;
  h.ms += ms ?? 0;
  if (problem) Object.assign(h, { problems: h.problems + 1, reason: problem, at: Date.now() });
}

/// Milliseconds: one request's time out, and how long one call goes on retrying a busy RPC.
export const limits = { timeout: 10_000, patience: 60_000, silence: 30_000, dead: 30_000 };
// A throttled call often answers 200 with this in the body, and "rate limit" reads as a range limit.
export const THROTTLED = /rate.?limit|too many requests|compute units/i;
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/// One request, body included, within `limits.timeout`. Never rejects: `failed` says why there is no answer.
export async function request(url, init = {}, fetchFn = fetch) {
  const signal = AbortSignal.timeout(limits.timeout);
  try {
    const r = await fetchFn(url, { ...init, signal });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    // Readable across origins only if the server exposes it.
    const after = r.headers?.get("retry-after");
    const wait = after ? (/^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now()) : NaN;
    return { status: r.status, ok: r.ok, text, json, retryAfter: wait > 0 ? Math.min(wait, 60_000) : null };
  } catch (e) {
    const timedOut = signal.aborted;
    return { failed: timedOut ? `no answer in ${limits.timeout / 1000} s` : String(e.message ?? e), timedOut };
  }
}

export const post = (rpc, body, fetchFn) =>
  request(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, fetchFn);

/// Why `r` is a busy moment worth asking again, or null. A public RPC answers one with 429, a 403
/// (publicnode), a 5xx, a rate limit in the error, or a body that is not JSON.
export function busy(r) {
  if (r.failed) return r.failed;
  if (r.status === 429 || r.status === 403 || r.status >= 500) return `HTTP ${r.status}`;
  const message = r.json?.error?.message;
  if (message && THROTTLED.test(message)) return message;
  return r.ok && !r.json ? "an answer that was not JSON" : null;
}

/// A backfill's second RPC, by host, with the first as witness. See `gone`.
export const witnesses = new Map();
const mute = new Map();

/// The error that ends a wait on a second RPC which has sent no HTTP answer at all for `limits.dead`,
/// and sends none to a cheap request while the first RPC does; null otherwise. An RPC that answers
/// busy is not dead, and with neither answering it is more likely this machine's network. A 429 without
/// CORS headers also reads as no answer, but a no-cors request to its host still resolves.
async function gone(rpc, r, took) {
  const host = new URL(rpc).host;
  if (!r.failed) return void mute.delete(host);
  const witness = witnesses.get(host);
  if (!witness) return;
  const now = Date.now();
  let m = mute.get(host);
  if (!m || now - m.last > 60_000) mute.set(host, (m = { since: now - took }));
  m.last = now;
  if (now - m.since < limits.dead) return;
  const ask = (url) => post(url, { jsonrpc: "2.0", id: 0, method: "eth_chainId", params: [] });
  const [it, other] = await Promise.all([ask(rpc), ask(witness)]);
  if (!it.failed) return void mute.delete(host);
  if (other.failed) return;
  if (!it.timedOut && !(await request(rpc, { mode: "no-cors" })).failed) {
    r.throttled = true;
    return void mute.delete(host);
  }
  const s = Math.round((Date.now() - m.since) / 1000);
  return Object.assign(new Error(`the second RPC, ${host}, is not answering: nothing from it in ${s} s while ${new URL(witness).host} answers (${r.failed})`), { dead: true });
}

/// Headers asked of a host at once: halved when it throttles, won back one batch at a time.
const widths = new Map();

let id = 0;
async function call(rpc, body) {
  const host = new URL(rpc).host;
  const start = Date.now();
  for (let attempt = 1, timeouts = 0; ; attempt++) {
    const t0 = performance.now();
    const r = await post(rpc, body);
    const dead = await gone(rpc, r, performance.now() - t0);
    if (dead) { note(rpc, performance.now() - t0, r.failed); throw dead; }
    const why = busy(r);
    if (!why) {
      // A 4xx can still carry the RPC's reason, which is what says a range was too wide.
      const reason = r.ok ? null : r.json?.error?.message ?? `HTTP ${r.status}`;
      note(rpc, performance.now() - t0, body.method === "eth_getLogs" && WIDE.test(reason) ? null : reason);
      if (reason) throw new Error(`${host}: ${reason}`);
      return r.json;
    }
    note(rpc, performance.now() - t0, why);
    const throttled = r.throttled || r.status === 429 || THROTTLED.test(why);
    if (throttled) widths.set(host, Math.max(1, Math.floor((widths.get(host) ?? 10) / 2)));
    // A wide range that twice gets no answer is better narrowed than asked a third time.
    if (r.timedOut && body.method === "eth_getLogs" && ++timeouts === 2) {
      const { fromBlock, toBlock } = body.params[0];
      if (Number(toBlock) > Number(fromBlock)) throw Object.assign(new Error(`${host}: timed out twice`), { silent: true });
    }
    const pause = r.retryAfter ?? Math.min(throttled ? 16_000 : 8000, 500 * 2 ** (attempt - 1));
    // A 403 is as often a refusal as a busy moment, so it gets few tries.
    if (Date.now() - start + pause > limits.patience || (r.status === 403 && attempt === 6)) {
      throw Object.assign(new Error(`${host}: ${why}, ${attempt} time${attempt === 1 ? "" : "s"}`), { transient: r.status !== 403, retryAfter: r.retryAfter });
    }
    await sleep(pause);
  }
}
export async function one(rpc, method, params) {
  const j = await call(rpc, { jsonrpc: "2.0", id: ++id, method, params });
  if (j.error) {
    const reason = j.error.message ?? JSON.stringify(j.error);
    // An RPC saying a range was too wide is routine: the fetch narrows and goes on.
    if (!(method === "eth_getLogs" && WIDE.test(reason))) note(rpc, null, reason);
    throw Object.assign(new Error(`${method}: ${reason}`), { code: j.error.code });
  }
  return j.result;
}
export const headBlock = async (rpc) => Number(BigInt(await one(rpc, "eth_blockNumber", [])));
const hex = (n) => `0x${n.toString(16)}`;
/// Whether a getLogs over `span` blocks was refused for its width. mevblocker answers a busy wide range
/// with -32603, "Internal error" or "service temporarily unavailable" (nuthatch #2296); for one block
/// that is a fault.
const WIDE = /range|limit|too many|exceed|max|response size|10000|query returned/i;
export const refusedRange = (e, span) =>
  span > 1 && !e?.transient && !e?.dead && !THROTTLED.test(String(e?.message ?? e)) && (e?.code === -32603 || WIDE.test(String(e?.message ?? e)) || /timeout|timed out/i.test(String(e?.message ?? e)));

/// The widest range an error names ("limited to 0 - 50 blocks", "max block range: 5000", or a suggested
/// `[0x.., 0x..]`), or null.
export function namedRange(message) {
  const hint = /\[(0x[0-9a-f]+),\s*(0x[0-9a-f]+)\]/i.exec(message);
  if (hint) return Number(hint[2]) - Number(hint[1]) + 1;
  const n = /(\d[\d,_]*)[ -]*blocks?\b/i.exec(message) ?? /block range\D{0,20}?\b(\d[\d,_]*)\b/i.exec(message) ?? /limited to (?:a )?(\d[\d,_]*) range/i.exec(message);
  return n ? Number(n[1].replace(/[,_]/g, "")) || null : null;
}

/// The span to ask after `e` refused one of `span` blocks: the limit it names if narrower, else half.
export function narrowed(e, span) {
  const named = namedRange(String(e?.message ?? e));
  return named && named < span ? named : Math.floor(span / 2);
}

/// How many blocks to ask next, from `start`. A refusal lowers that for good. Silence may be only the
/// RPC's bad minute, so what it took is won back by doubling, more slowly each time the wider ask goes
/// unanswered too. With nothing heard since `since` + `stall` ms, the silence is thrown instead.
export function spans(start, { since = Date.now(), stall = limits.silence } = {}) {
  let size = start, cap = start, run = 0, need = 1, widened = false, heard = since;
  return {
    get size() { return size; },
    answered() {
      heard = Date.now();
      widened = false;
      if (size < cap && ++run >= need) { size = Math.min(cap, size * 2); run = 0; widened = true; }
    },
    refused(e, span) {
      if (e.silent && Date.now() - heard > stall) throw Object.assign(e, { transient: true });
      size = narrowed(e, span);
      run = 0;
      if (!e.silent) cap = size;
      else if (widened) need *= 2;
      widened = false;
    },
  };
}

/// Each block's timestamp from its header, a handful at a time.
export async function headerTimes(rpc, blocks, reached = () => {}) {
  const out = {};
  const host = new URL(rpc).host;
  for (let i = 0; i < blocks.length; ) {
    const width = widths.get(host) ?? 10;
    const part = blocks.slice(i, i + width);
    i += part.length;
    const heads = await Promise.all(part.map((b) => one(rpc, "eth_getBlockByNumber", [hex(b), false])));
    part.forEach((b, k) => {
      if (!heads[k]) throw new Error(`no header for block ${b}`);
      out[b] = Number(BigInt(heads[k].timestamp));
    });
    reached("headers", i);
    // Unchanged only if nothing in this batch was throttled.
    if ((widths.get(host) ?? 10) === width && width < 10) widths.set(host, width + 1);
  }
  return out;
}

/// Stops short of `to` after the request that brings `maxLogs` logs, and answers the block it reached.
export async function fetchTail({ rpc, decoder, from, to, chunk = 2000, maxLogs = Infinity, since, stall, reached = () => {}, log = () => {} }) {
  if (to < from) return { rows: {}, logs: 0, undecoded: 0, removed: 0, checked: 0, from, to };
  const filter = JSON.parse(decoder.filter());
  // An empty topic0 OR-list can match every event at the remaining addresses.
  if (!filter.topics?.[0]?.length) throw new Error("Select at least one event before indexing.");
  const logs = [];
  let next = from;
  const ask = spans(chunk, { since, stall });
  while (next <= to) {
    const end = Math.min(to, next + ask.size - 1);
    try {
      const got = await one(rpc, "eth_getLogs", [{ ...filter, fromBlock: hex(next), toBlock: hex(end) }]);
      logs.push(...got);
      next = end + 1;
      ask.answered();
      reached("logs", end);
      if (logs.length >= maxLogs) to = end;
    } catch (e) {
      if (refusedRange(e, end - next + 1)) { ask.refused(e, end - next + 1); log(`range refused, asking ${ask.size} blocks at a time`); continue; }
      throw e;
    }
  }
  // A node that carries `blockTimestamp` on each log answers the header nuthatch would buy per block,
  // and nuthatch uses it (`remember_log_timestamps`); a sample is checked against the headers here.
  const times = {};
  let checked = 0;
  if (decoder.timestamps()) {
    const live = logs.filter((l) => l.removed !== true);
    for (const l of live) {
      const ts = l.blockTimestamp && Number(BigInt(l.blockTimestamp));
      if (ts) times[Number(BigInt(l.blockNumber))] = ts;
    }
    const blocks = [...new Set(live.map((l) => Number(BigInt(l.blockNumber))))].sort((a, b) => a - b);
    const missing = blocks.filter((b) => times[b] === undefined);
    Object.assign(times, await headerTimes(rpc, missing, reached));
    const fetched = new Set(missing);
    const carried = blocks.filter((b) => !fetched.has(b));
    const sample = carried.filter((_, i) => i % Math.max(1, Math.floor(carried.length / SAMPLE)) === 0).slice(0, SAMPLE);
    const truth = await headerTimes(rpc, sample);
    for (const b of sample) {
      if (truth[b] !== times[b]) throw new Error(`block ${b}: the log says ${times[b]}, the header ${truth[b]}`);
    }
    checked = sample.length + missing.length;
  }
  const decoded = JSON.parse(decoder.decode(JSON.stringify(logs), JSON.stringify(times)));
  return { ...decoded, checked, from, to, raw: logs, times, filter };
}
