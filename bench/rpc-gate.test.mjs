// burrmill-wasm#29: the builder's own modules against a stub RPC that hangs, throttles or fails.
// Needs pkg/node (scripts/build.sh). PLAY=<dir> runs it against another checkout's web/play.
//   node --test bench/rpc-gate.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { stub, FROM, TO, ADDRESS } from "./stub-rpc.mjs";

const w = createRequire(import.meta.url)("../pkg/node/burrmill_wasm.js");
const play = pathToFileURL(`${resolve(process.env.PLAY ?? new URL("../web/play", import.meta.url).pathname)}/`);
const { resolveContract, chainId } = await import(new URL("resolve.js", play));
const { backfill, begin, advance, openable, storeFns, unsealed } = await import(new URL("index-it.js", play));
const tailJs = await import(new URL("tail.js", play));
const { agreedLogs } = await import(new URL("finality.js", play));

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
    assert.match(error?.message ?? "", /with no progress: 127\.0\.0\.1:\d+: (timed out twice|no answer)/);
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
  const [a, b] = await pair(t, { throttle: { after: 4, ms: 6000, retryAfter: 6 } });
  const got = await timed(t, within(30_000, index(a, b)));
  t.diagnostic(`${a.refused} requests answered 429`);
  assert.equal(a.refused, 1, "asked again inside the Retry-After");
  same(t, got, want);
});

test("nothing is sent to an RPC inside its Retry-After, whoever asks", async (t) => {
  quickly(t, { patience: 100 });
  const [a] = await pair(t, { throttle: { after: 1, ms: 3000, retryAfter: 3 } });
  const ask = () => tailJs.one(a.url, "eth_getBlockByNumber", ["finalized", false]);
  await assert.rejects(ask(), /429/);
  await assert.rejects(ask(), /429/);
  assert.equal(a.refused, 1);
  await new Promise((r) => setTimeout(r, 3100));
  assert.ok((await ask()).number);
});

// The viewer's two calls, which pass no stall of their own.
for (const [what, run] of [
  ["a tail fetch", (a, decoder) => tailJs.fetchTail({ rpc: a.url, decoder, from: FROM, to: FROM + 19_999 })],
  ["the second RPC's agreement", (a, decoder) => agreedLogs({ b: a.url, logs: [], filter: JSON.parse(decoder.filter()), floor: FROM - 1, ceiling: FROM + 19_999 })],
]) {
  test(`${what} against a silent RPC errors without halving down to one block`, async (t) => {
    if (!real) quickly(t, { patience: 1500, stall: 1000 });
    const [a] = await pair(t, gone);
    const { decoder } = begin({ w, files, from: FROM, store: new Map() });
    const t0 = performance.now();
    await assert.rejects(within(real ? 600_000 : 40_000, run(a, decoder)), /timed out twice/);
    const s = (performance.now() - t0) / 1000;
    const narrowest = Math.min(...a.asked.map((r) => r.span));
    t.diagnostic(`errored after ${s.toFixed(1)} s, ${a.asked.length} getLogs, narrowest ${narrowest} blocks`);
    assert.ok(narrowest >= 500, `narrowed to ${narrowest} blocks`);
    assert.ok(s < (real ? 60 : 5), `${s.toFixed(1)} s`);
  });
}

for (const who of ["first", "second"]) {
  test(`one busy reply from the ${who} RPC after more than a stall of slow fetching does not stop the backfill`, async (t) => {
    const want = await unthrottled();
    quickly(t, { timeout: 10_000, patience: 100 });
    const slow = { latency: 600, busyAt: 9 };
    const [a, b] = await pair(t, who === "first" ? slow : {}, who === "second" ? slow : {});
    const store = new Map();
    const state = begin({ w, files, from: FROM, store });
    const waits = [];
    await timed(t, within(60_000, advance(state, { rpc: a.url, second: b.url, stall: 4000, waiting: (e) => waits.push(e) })));
    const s = who === "first" ? a : b;
    assert.equal(s.failed, 1);
    assert.equal(waits.length, 1);
    assert.equal(state.sealedTo, TO);
    assert.equal(state.logs, want.logs);
    assert.equal(s.logRequests.filter((f) => f === FROM).length, 1, "blocks already fetched were fetched again");
  });
}

test("an RPC busy from one block on still stops the backfill at the stall", async (t) => {
  quickly(t, { timeout: 10_000, patience: 100 });
  const [a, b] = await pair(t, { throttle: { fromBlock: FROM + 10_000, ms: 3_600_000 } });
  const state = begin({ w, files, from: FROM, store: new Map() });
  await assert.rejects(within(30_000, advance(state, { rpc: a.url, second: b.url, stall: 4000 })), /stopped after \d+ s with .*429/);
});

// The builder's worker itself, on the node build of the engine, with the page's own limits: it seals on
// every fifth 12 s turn, so this takes about 80 s.
async function worker(t) {
  const dir = mkdtempSync(join(tmpdir(), "build-worker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const f of readdirSync(new URL(play))) if (f.endsWith(".js")) copyFileSync(new URL(f, play), join(dir, f));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  mkdirSync(join(dir, "pkg"));
  const node = new URL("../pkg/node/burrmill_wasm.js", import.meta.url).pathname;
  writeFileSync(join(dir, "pkg/burrmill_wasm.js"), `import { createRequire } from "node:module";
const w = createRequire(import.meta.url)(${JSON.stringify(node)});
export default async () => {};
export const { Nest, Decoder, Sealer, wasmMemory } = w;`);
  // A thread of its own, since the worker follows for ever and only ending it stops that.
  writeFileSync(join(dir, "main.js"), `import { parentPort } from "node:worker_threads";
globalThis.postMessage = (m) => parentPort.postMessage(m);
globalThis.onmessage = null;
await import("./build-worker.js");
parentPort.on("message", (data) => globalThis.onmessage({ data }));`);
  const thread = new Worker(pathToFileURL(join(dir, "main.js")));
  t.after(() => thread.terminate());
  const seen = [];
  thread.on("message", (m) => seen.push({ ...m, at: Date.now() }));
  const send = (data) => thread.postMessage(data);
  const until = async (ms, what, found) => {
    for (const t0 = Date.now(); ; await new Promise((r) => setTimeout(r, 100))) {
      const m = found();
      if (m) return m;
      assert.ok(Date.now() - t0 < ms, `no ${what} within ${ms / 1000} s`);
    }
  };
  return { seen, send, until };
}

test("while following, a silent second RPC does not hold up the head", async (t) => {
  const [a, b] = await pair(t);
  const { seen, send, until } = await worker(t);
  send({ type: "index", files, from: FROM, span: 1800, rpc: a.url, second: b.url });
  await until(30_000, "backfill", () => seen.find((m) => m.type === "indexed"));
  b.mute = "eth_getLogs";
  a.finalized = b.finalized = TO + 3000;
  const asked = b.asked.length;
  await until(70_000, "seal", () => b.asked.length > asked);
  const began = Date.now();
  const head = await until(20_000, "head while the seal waits", () => seen.find((m) => m.type === "head" && !m.error && m.at >= began));
  t.diagnostic(`head ${head.head} posted ${((head.at - began) / 1000).toFixed(1)} s after the seal began asking the silent RPC`);
  b.mute = null;
  await until(90_000, "seal after recovery", () => seen.find((m) => m.type === "sealed"));
  send({ type: "views", id: 1, files });
  const [{ table }] = JSON.parse(files["schema.json"]).tables;
  send({ type: "query", id: 2, sql: `SELECT count(*) AS n, count(DISTINCT block_number) AS d FROM "${table}"` });
  const rows = await until(10_000, "rows", () => seen.find((m) => m.id === 2));
  const { n, d } = JSON.parse(rows.text.split("\n")[0]);
  t.diagnostic(`${table}: ${n} rows, ${d} distinct blocks after the seal`);
  assert.ok(Number(n) > 0 && Number(n) === Number(d));
});

test("rows the seal has since taken are not served twice from the head", () => {
  const row = (n) => JSON.stringify({ block_number: n });
  const state = { sealedTo: 10, pending: { x: [row(9)] } };
  assert.deepEqual(JSON.parse(unsealed(state, { x: [row(9), row(10), row(11)] })).x, [row(9), row(11)]);
});
