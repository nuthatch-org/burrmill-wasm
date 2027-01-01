// burrmill-wasm#29: the builder's own modules against a stub RPC that hangs, throttles or fails.
// Needs pkg/node (scripts/build.sh). PLAY=<dir> runs it against another checkout's web/play.
//   node --test bench/rpc-gate.test.mjs
import { test } from "node:test";
import "./selection.test.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { stub, FROM, TO, ADDRESS } from "./stub-rpc.mjs";

const w = createRequire(import.meta.url)("../pkg/node/burrmill_wasm.js");
const play = pathToFileURL(`${resolve(process.env.PLAY ?? new URL("../web/play", import.meta.url).pathname)}/`);
const { resolveContract, chainId } = await import(new URL("resolve.js", play));
const { backfill, begin, advance, openable, storeFns, unsealed } = await import(new URL("index-it.js", play));
const { fetchTail } = await import(new URL("tail.js", play));
const { agreedLogs } = await import(new URL("finality.js", play));
const tailJs = await import(new URL("tail.js", play));

const { input } = JSON.parse(readFileSync(new URL("../src/fixtures/uint64-nest.json", import.meta.url)));
const files = JSON.parse(w.scaffoldNest(JSON.stringify(input)));

// Sourcify is a constant in resolve.js, so its requests are rerouted to the stub here.
const via = (s) => (url, init) => fetch(String(url).replace("https://sourcify.dev", s.url), init);
const add = async (a, b) => {
  const fetchFn = via(a);
  const id = await chainId(a.url, fetchFn, b.url);
  return resolveContract({ rpc: a.url, second: b.url, id, address: ADDRESS, taken: [], w, fetchFn });
};
const within = (ms, what) => Promise.race([what, new Promise((_, no) => setTimeout(() => no(new Error(`not done within ${ms / 1000} s`)), ms).unref())]);
const timed = async (t, what) => {
  const t0 = performance.now();
  try { return await what; } finally { t.diagnostic(`${((performance.now() - t0) / 1000).toFixed(1)} s`); }
};
async function pair(t, first = {}, second = {}) {
  const [a, b] = await Promise.all([stub(first), stub(second)]);
  t.after(() => (a.close(), b.close()));
  return [a, b];
}

for (const method of ["eth_chainId", "eth_getStorageAt", "eth_call", "sourcify"]) {
  test(`one ${method} request never answered: the contract is added within 20 s`, async (t) => {
    const [a, b] = await pair(t, { hangOnce: method });
    const c = await timed(t, within(20_000, add(a, b)));
    assert.equal(c.start_block, FROM);
    assert.equal(a.hung, 1);
  });
}

test("an RPC that answers nothing: the second one resolves the contract within 20 s", async (t) => {
  const [a, b] = await pair(t, { dead: true });
  // Sourcify is served by the other stub here, since this one is dead.
  const fetchFn = via(b);
  const c = await timed(t, within(20_000, chainId(a.url, fetchFn, b.url).then((id) =>
    resolveContract({ rpc: a.url, second: b.url, id, address: ADDRESS, taken: [], w, fetchFn }))));
  assert.equal(c.start_block, FROM);
});

test("a proxy probe that fails on both RPCs is an error, not 'not a proxy'", async (t) => {
  const [a, b] = await pair(t, { fail: "eth_getStorageAt" }, { fail: "eth_getStorageAt" });
  await timed(t, assert.rejects(within(40_000, add(a, b)), /eth_getStorageAt/));
});

test("a proxy probe that fails on one RPC finds the implementation on the other", async (t) => {
  const impl = `0x${"11".repeat(20)}`;
  const [a, b] = await pair(t, { fail: "eth_getStorageAt", impl }, { impl });
  assert.equal((await timed(t, within(20_000, add(a, b)))).implementation, impl);
});

test("a reverting implementation() call still reads as not a proxy", async (t) => {
  const [a, b] = await pair(t);
  assert.equal((await add(a, b)).implementation, null);
});

test("a first RPC on another chain, once it has recovered, is not asked about the contract", async (t) => {
  const impl = `0x${"33".repeat(20)}`;
  // The chain id comes from the second, since the first fails its one eth_chainId. A failure, not
  // a silence, which would have the second asked first anyway.
  const [a, b] = await pair(t, { chain: 8453, failOnce: "eth_chainId" }, { impl });
  const c = await timed(t, within(20_000, add(a, b)));
  t.diagnostic(`implementation ${c.implementation}`);
  assert.equal(a.failed, 1);
  assert.equal(c.implementation, impl);
});

test("both RPCs on another chain than the id is an error that says so", async (t) => {
  const [a, b] = await pair(t, { chain: 8453 }, { chain: 8453 });
  await assert.rejects(within(20_000, resolveContract({ rpc: a.url, second: b.url, id: 1, address: ADDRESS, taken: [], w, fetchFn: via(a) })), /no RPC on chain 1/);
});

test("a second RPC on another chain is not asked about the contract", async (t) => {
  const [a, b] = await pair(t, { fail: "eth_getStorageAt" }, { chain: 8453, impl: `0x${"22".repeat(20)}` });
  await assert.rejects(within(40_000, add(a, b)), /eth_getStorageAt/);
});

async function index(a, b, extra = {}) {
  const store = new Map();
  const state = await backfill({ w, files, from: FROM, span: 1800, rpc: a.url, second: b.url, store, ...extra });
  const { size, read } = storeFns(store);
  const nest = new w.Nest(size, read, "", openable(state), files["schema.json"]);
  nest.setTail(unsealed(state));
  const tables = {};
  for (const { table } of JSON.parse(files["schema.json"]).tables) {
    const q = async (sql) => JSON.parse((await nest.queryLines(sql)).split("\n")[0]).n;
    tables[table] = {
      rows: Number(await q(`SELECT count(*) AS n FROM "${table}"`)),
      distinct: Number(await q(`SELECT count(*) AS n FROM (SELECT DISTINCT block_number, log_index FROM "${table}")`)),
    };
  }
  const segments = Object.entries(state.manifest.tables).flatMap(([n, s]) => s.map((x) => `${n} ${x.from_block}-${x.to_block} ${x.hash}`)).sort();
  return { sealedTo: state.sealedTo, logs: state.logs, tables, segments, ms: state.ms };
}

let clean;
const unthrottled = () => (clean ??= (async () => {
  const [a, b] = await Promise.all([stub(), stub()]);
  try { return await index(a, b); } finally { a.close(); b.close(); }
})());

function same(t, got, want) {
  const rows = (r) => Object.entries(r.tables).map(([n, v]) => `${n}: ${v.rows} rows, ${v.distinct} distinct`).join("; ");
  t.diagnostic(`unthrottled ${rows(want)}; ${want.segments.length} segments`);
  t.diagnostic(`this run    ${rows(got)}; ${got.segments.length} segments`);
  assert.equal(got.sealedTo, TO);
  assert.deepEqual({ ...got, ms: 0 }, { ...want, ms: 0 });
  for (const v of Object.values(got.tables)) assert.ok(v.rows > 0 && v.rows === v.distinct);
}

for (const who of ["first", "second"]) {
  test(`the ${who} RPC answers 429 for 30 s then recovers: the backfill finishes`, async (t) => {
    const want = await unthrottled();
    const outage = { throttle: { after: 4, ms: 30_000 } };
    const [a, b] = await pair(t, who === "first" ? outage : {}, who === "second" ? outage : {});
    const got = await timed(t, within(90_000, index(a, b)));
    const s = who === "first" ? a : b;
    t.diagnostic(`${s.refused} requests answered 429`);
    assert.ok(s.refused > 0);
    same(t, got, want);
    // The page prints this as the time taken.
    assert.ok(got.ms < 60_000, `${got.ms} ms reported for a run of about 32 s`);
  });
}

test("an outage longer than one request's patience resumes from the last agreed window", async (t) => {
  const want = await unthrottled();
  const was = { ...tailJs.limits };
  Object.assign(tailJs.limits, { patience: 1500 });
  t.after(() => Object.assign(tailJs.limits, was));
  // Starts once the first window has been agreed and sealed.
  const [a, b] = await pair(t, { throttle: { fromBlock: FROM + 20_000, ms: 8000 } });
  const waits = [];
  const got = await timed(t, within(60_000, index(a, b, { waiting: (e) => waits.push(e) })));
  t.diagnostic(`resumed ${waits.length} times, from block ${waits[0]?.from}`);
  assert.ok(waits.length > 0);
  assert.equal(waits[0].from, FROM + 20_000);
  assert.equal(a.logRequests.filter((f) => f === FROM).length, 1, "the first window was fetched again");
  same(t, got, want);
});

test("Retry-After is waited out when readable", async (t) => {
  const want = await unthrottled();
  const [a, b] = await pair(t, { throttle: { after: 4, ms: 6000, retryAfter: 6 } });
  const got = await timed(t, within(30_000, index(a, b)));
  t.diagnostic(`${a.refused} requests answered 429`);
  assert.ok(a.refused <= 10, `${a.refused} requests sent into a 6 s Retry-After`);
  same(t, got, want);
});

test("a range limit named in the error is used before halving", async (t) => {
  const want = await unthrottled();
  const [a, b] = await pair(t, {}, { maxRange: 700 });
  const got = await timed(t, within(60_000, index(a, b)));
  t.diagnostic(`${b.tooWide} ranges refused by the capped RPC`);
  assert.ok(b.tooWide <= 4, `${b.tooWide} refusals for 3 windows`);
  same(t, got, want);
});

// A request's time out, shortened so a silence outlasting several of them takes seconds.
function quickly(t, more = {}) {
  const was = { ...tailJs.limits };
  Object.assign(tailJs.limits, { timeout: 200, ...more });
  t.after(() => Object.assign(tailJs.limits, was));
}

for (const who of ["first", "second"]) {
  test(`the ${who} RPC is silent for several time outs: the window widens again`, async (t) => {
    const want = await unthrottled();
    quickly(t);
    const outage = { silence: { ms: 11_000 } };
    const [a, b] = await pair(t, who === "first" ? outage : {}, who === "second" ? outage : {});
    const got = await timed(t, within(60_000, index(a, b)));
    const asked = (who === "first" ? a : b).asked;
    const heard = asked.filter((r) => !r.quiet);
    const firstWindow = heard.filter((r) => r.from < FROM + 20_000);
    const narrowest = Math.min(...asked.map((r) => r.span));
    const widest = Math.max(...firstWindow.map((r) => r.span));
    t.diagnostic(`${asked.length - heard.length} getLogs unanswered, narrowed to ${narrowest} blocks; after recovery ${heard.length} getLogs, ${firstWindow.length} of them for the first window, widest ${widest} blocks`);
    assert.ok(narrowest <= 125, "the silence did not outlast several time outs");
    assert.equal(widest, 2000, "the window was not widened again");
    assert.ok(heard.length <= 60, `${heard.length} getLogs after recovery, 30 on a quiet run`);
    same(t, got, want);
  });
}

test("an RPC that never answers a wide range is not asked for one over and over", async (t) => {
  const want = await unthrottled();
  quickly(t);
  const [a, b] = await pair(t, { deafOver: 600 });
  const got = await timed(t, within(90_000, index(a, b)));
  t.diagnostic(`${a.hung} getLogs unanswered, ${a.logRequests.length} answered`);
  assert.ok(a.hung <= 45, `${a.hung} unanswered`);
  same(t, got, want);
});

// REAL=1 uses the page's own time outs and ten minute stall, and takes that long.
const real = Boolean(process.env.REAL);
const gone = { silence: { ms: 3_600_000 } };
for (const [what, first, second] of [
  ["the first RPC goes dead after the finality check", gone, {}],
  ["the second RPC goes dead after the finality check", {}, gone],
  ["the first RPC is dead from the start", { dead: true }, {}],
]) {
  test(`${what}: the backfill stops at the stall, and says why`, async (t) => {
    if (!real) quickly(t, { patience: 1500 });
    const [a, b] = await pair(t, first, second);
    const state = begin({ w, files, from: FROM, store: new Map() });
    const stall = real ? undefined : 4000;
    let error;
    const t0 = performance.now();
    await within(real ? 1_200_000 : 40_000, advance(state, { rpc: a.url, second: b.url, stall }).catch((e) => { error = e; }));
    const s = (performance.now() - t0) / 1000;
    const asked = [...a.asked, ...b.asked].filter((r) => r.quiet);
    t.diagnostic(`stopped after ${s.toFixed(1)} s with a ${(stall ?? 600_000) / 1000} s stall, ${a.hung + b.hung} requests unanswered${asked.length ? `, narrowest ${Math.min(...asked.map((r) => r.span))} blocks` : ""}`);
    t.diagnostic(error?.message);
    assert.match(error?.message ?? "", /nothing new fetched or sealed: 127\.0\.0\.1:\d+: (timed out twice|no answer)|the second RPC, 127\.0\.0\.1:\d+, is not answering/);
    assert.ok(s < (real ? 665 : 7), `${s.toFixed(1)} s`);
  });
}

// burrmill-wasm#30: a recent window moves only where the backfill starts.
test("a recent window starts that many blocks back from the finalized block, and asks for nothing older", async (t) => {
  const [a, b] = await pair(t);
  const windows = [];
  const got = await timed(t, within(20_000, index(a, b, { recent: 3000, windowed: (f) => windows.push(f) })));
  assert.deepEqual(windows, [TO - 2999]);
  assert.equal(Math.min(...a.logRequests, ...b.logRequests), TO - 2999);
  assert.equal(got.sealedTo, TO);
  const want = Math.floor(TO / 97) - Math.floor((TO - 3000) / 97);
  assert.equal(got.logs, want);
  assert.equal(Object.values(got.tables).reduce((n, v) => n + v.rows, 0), want);
});

test("a contract younger than the recent window is backfilled from its deploy block", async (t) => {
  const want = await unthrottled();
  const [a, b] = await pair(t);
  const windows = [];
  const got = await timed(t, within(40_000, index(a, b, { recent: 1_000_000, windowed: (f) => windows.push(f) })));
  assert.deepEqual(windows, [FROM]);
  same(t, got, want);
});

test("a busy RPC at the recent window's finality check is waited out", async (t) => {
  const was = { ...tailJs.limits };
  Object.assign(tailJs.limits, { patience: 1500 });
  t.after(() => Object.assign(tailJs.limits, was));
  const [a, b] = await pair(t, { throttle: { after: 1, ms: 4000 } });
  const waits = [];
  const got = await timed(t, within(30_000, index(a, b, { recent: 3000, waiting: (e) => waits.push(e) })));
  assert.ok(waits.some((w) => w.from === null));
  assert.equal(got.sealedTo, TO);
});

test("one eth_getLogs never answered: the backfill finishes", async (t) => {
  const want = await unthrottled();
  const [a, b] = await pair(t, { hangOnce: "eth_getLogs" });
  const got = await timed(t, within(40_000, index(a, b)));
  same(t, got, want);
});

// burrmill-wasm#35.
test("a Retry-After longer than one request's patience is still waited out", async (t) => {
  const want = await unthrottled();
  quickly(t, { timeout: 10_000, patience: 1500 });
  const [a, b] = await pair(t, { throttle: { fromBlock: FROM + 20_000, ms: 10_000, retryAfter: 10 } });
  const got = await timed(t, within(40_000, index(a, b)));
  t.diagnostic(`${a.refused} requests sent into a 10 s Retry-After`);
  assert.equal(a.refused, 1);
  same(t, got, want);
});

test("one busy reply after slow but successful fetching, longer than the stall, does not stop the backfill", async (t) => {
  const want = await unthrottled();
  quickly(t, { timeout: 10_000, patience: 300 });
  // Eight getLogs of 600 ms, 4.8 s in all against a 4 s stall, then 429 for 1 s, all within one window.
  const [a, b] = await pair(t, { slow: 600, throttle: { fromBlock: FROM + 16_000, ms: 1000 } });
  const state = begin({ w, files, from: FROM, store: new Map() });
  await timed(t, within(60_000, advance(state, { rpc: a.url, second: b.url, stall: 4000 })));
  t.diagnostic(`${a.refused} requests answered 429; sealed through ${state.sealedTo}`);
  assert.ok(a.refused > 0);
  assert.equal(state.sealedTo, TO);
  assert.equal(state.logs, want.logs);
});

// As the playground's worker asks: no `since`, no `stall`.
for (const [what, ask] of [
  ["a live tail fetch", (url, decoder) => fetchTail({ rpc: url, decoder, from: FROM, to: FROM + 4000 })],
  ["a second RPC's agreement check", (url, decoder) => agreedLogs({ b: url, logs: [], filter: JSON.parse(decoder.filter()), floor: FROM, ceiling: FROM + 4000 })],
]) {
  test(`${what} in the viewer gives up on a silent RPC without halving down to one block`, async (t) => {
    quickly(t, { silence: 1000 });
    const [a] = await pair(t, { dead: true });
    const { decoder } = begin({ w, files, from: FROM, store: new Map() });
    await timed(t, assert.rejects(within(30_000, ask(a.url, decoder)), /127\.0\.0\.1:\d+: (timed out twice|no answer)/));
    t.diagnostic(`${a.asked.length} getLogs, narrowest ${Math.min(...a.asked.map((r) => r.span))} blocks`);
    assert.ok(a.asked.length <= 12, `${a.asked.length} getLogs`);
  });
}

// The builder's own worker, on the page's real time outs.
function builder(t) {
  const worker = new Worker(new URL("./build-worker-shim.mjs", import.meta.url), { workerData: { play: resolve(process.env.PLAY ?? new URL("../web/play", import.meta.url).pathname) } });
  t.after(() => worker.terminate());
  const t0 = performance.now();
  const seen = [];
  const heard = new Set();
  worker.on("message", (m) => {
    if (m.type === "rpc") return;
    seen.push({ ...m, s: (performance.now() - t0) / 1000 });
    heard.forEach((f) => f());
  });
  const next = (what, ms) => within(ms, new Promise((res) => {
    const look = () => { const m = seen.find(what); if (m) { heard.delete(look); res(m); } };
    heard.add(look);
    look();
  }));
  return { seen, next, send: (m) => worker.postMessage(m), index: (a, b) => worker.postMessage({ type: "index", files, from: FROM, span: 1800, rpc: a.url ?? a, second: b.url ?? b }) };
}

for (const how of ["refuses connections", "never answers"]) {
  test(`Index it with a second RPC that ${how}: an error naming it within 60 s, and the first RPC's rows answer a query`, async (t) => {
    const [a, b] = await pair(t, {}, { dead: true });
    const second = how === "never answers" ? b.url : "http://127.0.0.1:1";
    const page = builder(t);
    page.index(a, second);
    const stopped = await page.next((m) => m.type === "fallback" || m.type === "error", 60_000);
    t.diagnostic(`after ${stopped.s.toFixed(1)} s: ${stopped.reason ?? stopped.error}`);
    assert.match(stopped.reason ?? "", new RegExp(`the second RPC, ${new URL(second).host}, is not answering`));
    const done = await page.next((m) => m.type === "alone", 30_000);
    assert.equal(done.through, TO);
    const table = JSON.parse(files["schema.json"]).tables[0].table;
    page.send({ type: "query", id: 1, sql: `SELECT block_number, log_index FROM "${table}" ORDER BY block_number DESC LIMIT 3` });
    const rows = await page.next((m) => m.id === 1, 10_000);
    t.diagnostic(`${done.logs} logs from ${done.host} alone; ${rows.text?.trim().split("\n").join(" ")}`);
    assert.equal(rows.text.trim().split("\n").length, 3);
    assert.ok(!page.seen.some((m) => m.type === "indexed"), "claimed a finished, agreed backfill");
  });
}

test("while following, a second RPC gone silent does not hold up head updates for more than one round", async (t) => {
  const [a, b] = await pair(t);
  const page = builder(t);
  page.index(a, b);
  await page.next((m) => m.type === "indexed", 30_000);
  b.hush();
  // Sealing is tried on the fifth round, 48 s in.
  await new Promise((res) => setTimeout(res, 100_000));
  const heads = page.seen.filter((m) => m.type === "head");
  const gaps = heads.slice(1).map((m, i) => m.s - heads[i].s);
  const failed = page.seen.find((m) => m.type === "sealed" && m.error);
  t.diagnostic(`${heads.length} head updates, longest gap ${Math.max(...gaps).toFixed(1)} s; ${failed?.error}`);
  assert.ok(b.hung > 0, "the second RPC was never asked");
  assert.ok(heads.length >= 8 && Math.max(...gaps) < 24, `${heads.length} head updates, longest gap ${Math.max(...gaps).toFixed(1)} s`);
  assert.ok(heads.every((m) => !m.error));
  assert.match(failed?.error ?? "", new RegExp(`the second RPC, ${new URL(b.url).host}, is not answering`));
});

// burrmill-wasm#38's review.
for (const [what, from] of [["its finality check", 0], ["a later window", FROM + 30_000]]) {
  test(`the second RPC dies and the first fails at ${what}: what was sealed and fetched is answered, with both errors`, async (t) => {
    quickly(t, { patience: 1500, dead: 1000 });
    const [a, b] = await pair(t);
    const store = new Map();
    const state = await timed(t, within(40_000, backfill({ w, files, from: FROM, span: 1800, rpc: a.url, second: b.url, store, progress: () => b.hush(), fallback: () => a.down(from) })));
    t.diagnostic(`sealed through ${state.sealedTo}, first RPC alone through ${state.through}, ${state.logs} logs`);
    t.diagnostic(`second: ${state.alone}`);
    t.diagnostic(`first:  ${state.aloneFailed}`);
    assert.equal(state.sealedTo, FROM + 19_999);
    assert.equal(state.through, from ? from - 1 : state.sealedTo);
    assert.match(state.alone, new RegExp(`the second RPC, ${new URL(b.url).host}, is not answering`));
    assert.match(state.aloneFailed, new RegExp(`${new URL(a.url).host}: HTTP 503`));
    const { size, read } = storeFns(store);
    const nest = new w.Nest(size, read, "", openable(state), files["schema.json"]);
    nest.setTail(unsealed(state));
    const table = JSON.parse(files["schema.json"]).tables[0].table;
    const top = JSON.parse((await nest.queryLines(`SELECT max(block_number) AS n FROM "${table}"`)).split("\n")[0]).n;
    assert.equal(Number(top), Math.floor(state.through / 97) * 97);
  });
}

// The page's worker, told by the first RPC's 503 at once that nothing more can be had.
test("Index it with a dead second RPC and a first RPC that then fails: the page gets the state and both errors", async (t) => {
  const [a] = await pair(t);
  const page = builder(t);
  page.index(a, "http://127.0.0.1:1");
  await page.next((m) => m.type === "fallback", 60_000);
  a.down();
  const done = await page.next((m) => m.type === "alone" || m.type === "error", 90_000);
  t.diagnostic(`after ${done.s.toFixed(1)} s: ${done.type}: ${done.reason ?? done.error} | first: ${done.failed}`);
  assert.equal(done.type, "alone");
  assert.match(done.reason, /the second RPC, 127\.0\.0\.1:1, is not answering/);
  assert.match(done.failed, /HTTP 503/);
});

// What a browser does with an answer that lacks CORS headers. Node's fetch has no CORS to enforce.
function asBrowser(t, probes) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const probe = init?.mode === "no-cors";
    try {
      const r = await real(url, init);
      if (probe) probes.push("resolved");
      else if (!r.headers.has("access-control-allow-origin")) throw new TypeError("Failed to fetch");
      return r;
    } catch (e) {
      if (probe) probes.push("rejected");
      throw e;
    }
  };
  t.after(() => (globalThis.fetch = real));
}

// 35 s, so that a request still fails past the 30 s at which a silent host is judged.
test("the second RPC answers 429 without CORS headers for 35 s then recovers: the backfill finishes", async (t) => {
  const want = await unthrottled();
  const probes = [];
  asBrowser(t, probes);
  const [a, b] = await pair(t, {}, { throttle: { after: 4, ms: 35_000, bare: true } });
  const got = await timed(t, within(90_000, index(a, b)));
  t.diagnostic(`${b.refused} requests answered a bare 429; no-cors probes: ${probes.join(", ")}`);
  same(t, got, want);
  assert.ok(probes.includes("resolved"));
});

test("a dead second RPC, as a browser sees it: an error naming it within 60 s, after a no-cors probe fails", async (t) => {
  const probes = [];
  asBrowser(t, probes);
  const [a] = await pair(t);
  const t0 = performance.now();
  const state = await timed(t, within(90_000, backfill({ w, files, from: FROM, span: 1800, rpc: a.url, second: "http://127.0.0.1:1", store: new Map() })));
  const s = (performance.now() - t0) / 1000;
  t.diagnostic(`${state.alone}; no-cors probes: ${probes.join(", ")}`);
  assert.match(state.alone ?? "", /the second RPC, 127\.0\.0\.1:1, is not answering/);
  assert.deepEqual(probes, ["rejected"]);
  assert.ok(s < 60, `${s.toFixed(1)} s`);
});
