// RFC-0065 S4's finality gates, against a scripted RPC pair: a range one RPC calls finalized and the
// other does not, or gives a different hash or timestamp, or that was reorged under the logs, is never
// sealed.
//   node bench/finality-test.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Sealer } = require("../pkg/node/burrmill_wasm.js");
const { agreedCeiling, agreedLogs } = await import("../web/play/finality.js");
const { fetchTail } = await import("../web/play/tail.js");

const h = (chain, n) => `0x${chain}${n.toString(16).padStart(63, "0")}`;
const hx = (n) => `0x${n.toString(16)}`;
// One log in every fifth block, 101..=196, on `chain(n)`'s block hashes.
const logsOn = (chain, extra = []) => [...Array.from({ length: 20 }, (_, i) => 101 + i * 5), ...extra].map((n) => ({
  blockNumber: hx(n), logIndex: "0x0", blockHash: h(chain(n), n), transactionHash: h("c", n),
  address: "0x00000000000000000000000000000000000000aa", topics: ["0x01"], data: "0x", removed: false,
}));
const canonical = () => "a";
const time = (n) => 1_700_000_000 + n * 12;

// Each fake RPC: its finalized block, its chain of block hashes, the logs it answers, and the error,
// if any, it answers a getLogs over `[from, to]` with.
function serve(rpcs) {
  globalThis.fetch = async (url, init) => {
    const { id, method, params } = JSON.parse(init.body);
    const rpc = rpcs[new URL(url).host];
    let result;
    if (method === "eth_getBlockByNumber") {
      const n = params[0] === "finalized" ? rpc.finalized : Number(BigInt(params[0]));
      result = n == null ? null : { number: hx(n), hash: h(rpc.chain(n), n), timestamp: hx((rpc.time ?? time)(n)) };
    } else if (method === "eth_getLogs") {
      const [f, t] = [Number(BigInt(params[0].fromBlock)), Number(BigInt(params[0].toBlock))];
      const error = rpc.refuse?.(f, t);
      if (error) return new Response(JSON.stringify({ jsonrpc: "2.0", id, error }));
      result = rpc.logs.filter((l) => Number(BigInt(l.blockNumber)) >= f && Number(BigInt(l.blockNumber)) <= t);
    } else throw new Error(method);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }));
  };
}
const A = "https://a.test", B = "https://b.test";
const rowsOf = (logs) => ({ t__x: logs.map((l) => {
  const n = Number(BigInt(l.blockNumber));
  return JSON.stringify({ table: "t__x", block_number: n, log_index: 0, block_timestamp: time(n), block_hash: l.blockHash, value: "1" });
}) });
function sealedThrough(ceiling, logs) {
  const s = new Sealer(100, 10);
  s.push(JSON.stringify(rowsOf(logs)));
  return Math.max(100, ...JSON.parse(s.seal(ceiling)).map((x) => x.to_block));
}
const ask = (logs) => agreedCeiling({ a: A, b: B, logs, filter: {}, floor: 100 });

// Both agree: sealed through the lower of the two finalized blocks, here a span cut at 190.
const good = logsOn(canonical);
serve({ "a.test": { finalized: 200, chain: canonical, logs: good }, "b.test": { finalized: 195, chain: canonical, logs: good } });
let got = await ask(good);
assert.equal(got.ceiling, 195, String(got.reason));
assert.equal(sealedThrough(got.ceiling, good), 190);

// B has not finalized past the last seal: nothing is sealed.
serve({ "a.test": { finalized: 200, chain: canonical, logs: good }, "b.test": { finalized: 100, chain: canonical, logs: good } });
got = await ask(good);
assert.equal(got.ceiling, 100);
assert.equal(sealedThrough(got.ceiling, good), 100);

// B reports no finalized block at all.
serve({ "a.test": { finalized: 200, chain: canonical, logs: good }, "b.test": { finalized: null, chain: canonical, logs: good } });
assert.equal((await ask(good)).ceiling, 100);

// The two give the finalized block different hashes: nothing is sealed.
const fork = (n) => (n >= 150 ? "b" : "a");
serve({ "a.test": { finalized: 200, chain: canonical, logs: good }, "b.test": { finalized: 200, chain: fork, logs: logsOn(fork) } });
got = await ask(good);
assert.equal(got.ceiling, 100);
assert.match(got.reason, /different hashes/);

// A's log for block 146 came from a fork that was reorged away before B finalized it: the ceiling
// stops below it, and no segment reaches block 146.
const forked = logsOn((n) => (n === 146 ? "f" : "a"));
serve({ "a.test": { finalized: 200, chain: canonical, logs: forked }, "b.test": { finalized: 200, chain: canonical, logs: good } });
got = await ask(forked);
assert.equal(got.ceiling, 145, String(got.reason));
assert.ok(sealedThrough(got.ceiling, forked) < 146);

// B returns a log at block 153 that A left out: nothing from block 153 on is sealed.
serve({ "a.test": { finalized: 200, chain: canonical, logs: good }, "b.test": { finalized: 200, chain: canonical, logs: logsOn(canonical, [153]) } });
got = await ask(good);
assert.equal(got.ceiling, 152, String(got.reason));
assert.ok(sealedThrough(got.ceiling, good) < 153);

// A's timestamp for block 131 is not B's header's: nothing from block 131 on is sealed.
const times = Object.fromEntries(good.map((l) => [Number(BigInt(l.blockNumber)), time(Number(BigInt(l.blockNumber)))]));
const skewed = (n) => time(n) + (n === 131 ? 1 : 0);
serve({ "a.test": { finalized: 200, chain: canonical, logs: good }, "b.test": { finalized: 200, chain: canonical, logs: good, time: skewed } });
got = await agreedLogs({ b: B, logs: good, times, filter: {}, floor: 100, ceiling: 195 });
assert.equal(got.ceiling, 130, String(got.reason));
assert.match(got.reason, /different timestamps/);

// B carries `blockTimestamp` on its logs, and 146's is not A's: the ceiling stops below it.
const stamped = good.map((l) => { const n = Number(BigInt(l.blockNumber)); return { ...l, blockTimestamp: hx(time(n) + (n === 146 ? 1 : 0)) }; });
serve({ "a.test": { finalized: 200, chain: canonical, logs: good }, "b.test": { finalized: 200, chain: canonical, logs: stamped } });
got = await agreedLogs({ b: B, logs: good, times, filter: {}, floor: 100, ceiling: 195 });
assert.equal(got.ceiling, 145, String(got.reason));

// Every timestamp agrees, from B's logs or its headers: sealed to the ceiling.
serve({ "a.test": { finalized: 200, chain: canonical, logs: good }, "b.test": { finalized: 200, chain: canonical, logs: good } });
got = await agreedLogs({ b: B, logs: good, times, filter: {}, floor: 100, ceiling: 195 });
assert.equal(got.ceiling, 195, String(got.reason));

// mevblocker answers a busy range wider than its backend takes with JSON-RPC's -32603, as "Internal
// error" or "service temporarily unavailable" (nuthatch #2296): a narrower range is asked instead.
const internal = { code: -32603, message: "Internal error" };
const unavailable = { code: -32603, message: "service temporarily unavailable" };
const wide = (error) => (f, t) => (t - f + 1 > 10 ? error : null);
for (const error of [internal, unavailable]) {
  serve({ "b.test": { finalized: 200, chain: canonical, logs: good, refuse: wide(error) } });
  got = await agreedLogs({ b: B, logs: good, times, filter: {}, floor: 100, ceiling: 195 });
  assert.equal(got.ceiling, 195, String(got.reason));
}

// The same error for one block is a fault, not a range: it surfaces.
serve({ "b.test": { finalized: 200, chain: canonical, logs: good, refuse: (f, t) => (f <= 146 && 146 <= t ? internal : null) } });
await assert.rejects(agreedLogs({ b: B, logs: good, times, filter: {}, floor: 100, ceiling: 195 }), /Internal error/);

// The first RPC's fetch, as Index it asks it, narrows the same way.
const decoder = { filter: () => JSON.stringify({ address: [good[0].address], topics: [good[0].topics] }), timestamps: () => false, decode: (logs) => JSON.stringify({ rows: {}, logs: JSON.parse(logs).length }) };
serve({ "a.test": { finalized: 200, chain: canonical, logs: good, refuse: wide(internal) } });
const tail = await fetchTail({ rpc: A, decoder, from: 101, to: 200 });
assert.equal(tail.raw.length, good.length);
serve({ "a.test": { finalized: 200, chain: canonical, logs: good, refuse: (f, t) => (f <= 146 && 146 <= t ? internal : null) } });
await assert.rejects(fetchTail({ rpc: A, decoder, from: 101, to: 200 }), /Internal error/);

console.log("RESULT: PASS (14 scripted cases)");
