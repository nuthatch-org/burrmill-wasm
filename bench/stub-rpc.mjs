// A stub RPC (and Sourcify) with the faults of burrmill-wasm#29, over a small invented chain whose
// logs fit src/fixtures/uint64-nest.json. Used by rpc-gate.test.mjs, or by hand behind the builder:
//   node bench/stub-rpc.mjs 8801                     a well-behaved RPC
//   WETH=1 node bench/stub-rpc.mjs 8803              a busy old contract: 150 WETH Transfers a block
//   THROTTLE_MS=30000 node bench/stub-rpc.mjs 8802   429 for 30 s from the fourth backfill request
import http from "node:http";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const { input } = JSON.parse(readFileSync(new URL("../src/fixtures/uint64-nest.json", import.meta.url)));
const [contract] = input.contracts;
export const ADDRESS = contract.address;
export const FROM = contract.start_block;
export const TO = FROM + 59_999;
const EVERY = 97;

const hex = (n) => `0x${n.toString(16)}`;
const hash = (s) => `0x${createHash("sha256").update(s).digest("hex")}`;
const time = (n) => 1_700_000_000 + 12 * n;
const ZERO = `0x${"0".repeat(64)}`;

// What a hand-run `WETH=1` serves instead: Transfers of mainnet WETH, `perBlock` of them in every block
// below a mainnet-sized head, so a contract deployed years back has the density that makes it too old.
export const WETH = { address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", topic0: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" };
function transfer(n, i) {
  const word = (v) => `0x${v.toString(16).padStart(64, "0")}`;
  return {
    address: WETH.address, topics: [WETH.topic0, word(n + i), word(n + i + 1)], data: word(i + 1),
    blockNumber: hex(n), blockHash: hash(`b${n}`), transactionHash: hash(`t${n}.${i}`),
    transactionIndex: hex(i), logIndex: hex(i), removed: false, blockTimestamp: hex(time(n)),
  };
}

// One log of the nest's first event every EVERY blocks, each argument a small word.
function logAt(n, topic0) {
  const event = contract.abi.find((e) => e.type === "event");
  const word = (v) => `0x${v.toString(16).padStart(64, "0")}`;
  const indexed = event.inputs.filter((i) => i.indexed);
  const plain = event.inputs.filter((i) => !i.indexed);
  return {
    address: ADDRESS, topics: [topic0, ...indexed.map((_, k) => word(n + k))],
    data: `0x${plain.map((_, k) => word(n + k).slice(2)).join("")}`,
    blockNumber: hex(n), blockHash: hash(`b${n}`), transactionHash: hash(`t${n}`),
    transactionIndex: "0x0", logIndex: "0x0", removed: false, blockTimestamp: hex(time(n)),
  };
}

export async function stub({ port = 0, chain = 1, impl = null, hangOnce = null, failOnce = null, dead = false, fail = null, throttle = null, maxRange = Infinity, silence = null, deafOver = Infinity, slow = 0, weth = null } = {}) {
  const finalized = weth?.finalized ?? TO;
  // `asked` is every getLogs, answered or not; `silence` answers nothing for `ms` from the first one,
  // and `deafOver` never answers a getLogs wider than that.
  const stats = { hung: 0, failed: 0, refused: 0, tooWide: 0, probes: 0, logRequests: [], asked: [] };
  // `down(block)` answers 503 from now on, to every request or to a getLogs from `block` up.
  let downFrom = null;
  // A `bare` throttle answers its 429s, preflights and GETs included, without CORS headers.
  const barred = () => throttle?.bare && throttledSince !== null && Date.now() - throttledSince < throttle.ms;
  let silentSince = null;
  // `hush()` stops every answer from now on.
  let hushed = false;
  let backfillCalls = 0;
  let throttledSince = null;
  const server = http.createServer((req, res) => {
    const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type" };
    if (req.method !== "POST" && barred()) {
      if (req.method === "GET") stats.probes++;
      return res.writeHead(429).end();
    }
    if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
    const send = (status, body, extra = {}) => res.writeHead(status, { ...cors, "Content-Type": "application/json", ...extra }).end(JSON.stringify(body));
    const hang = (what) => {
      if (!dead && !(hangOnce === what && !stats.hung)) return false;
      stats.hung++;
      return true;
    };
    if (req.method === "GET") {
      if (hang("sourcify")) return;
      if (req.url.includes("fields=deployment")) return send(200, { deployment: { blockNumber: String(FROM) } });
      return send(200, { abi: contract.abi, compilation: { name: "Bridge" } });
    }
    let text = "";
    req.on("data", (d) => (text += d));
    req.on("end", () => {
      const { id, method, params } = JSON.parse(text);
      if (hushed) return void stats.hung++;
      const ok = (result) => send(200, { jsonrpc: "2.0", id, result });
      const err = (code, message) => send(200, { jsonrpc: "2.0", id, error: { code, message } });
      if (method === "eth_getLogs") {
        const from = Number(params[0].fromBlock);
        const span = Number(params[0].toBlock) - from + 1;
        if (silence) silentSince ??= Date.now();
        const quiet = (silentSince !== null && Date.now() - silentSince < silence.ms) || span > deafOver;
        stats.asked.push({ from, span, quiet });
      }
      if (silentSince !== null && Date.now() - silentSince < silence.ms) return void stats.hung++;
      if (method === "eth_getLogs" && stats.asked.at(-1).span > deafOver) return void stats.hung++;
      if (downFrom !== null && (!downFrom || (method === "eth_getLogs" && Number(params[0].fromBlock) >= downFrom))) return send(503, { message: "unavailable" });
      if (hang(method)) return;
      if (failOnce === method && !stats.failed) return stats.failed++, send(503, { message: "unavailable" });
      if (fail === method) return send(503, { message: "unavailable" });
      if (throttle) {
        if (method === "eth_getLogs" || method === "eth_getBlockByNumber") backfillCalls++;
        const starts = throttle.fromBlock ? method === "eth_getLogs" && Number(params[0].fromBlock) >= throttle.fromBlock : backfillCalls >= throttle.after;
        if (starts) throttledSince ??= Date.now();
        if (throttledSince !== null && Date.now() - throttledSince < throttle.ms) {
          stats.refused++;
          if (throttle.bare) return res.writeHead(429).end();
          const after = throttle.retryAfter ? { "Retry-After": String(throttle.retryAfter), "Access-Control-Expose-Headers": "Retry-After" } : {};
          return send(429, { jsonrpc: "2.0", id, error: { code: 429, message: "Too Many Requests" } }, after);
        }
      }
      if (method === "eth_chainId") return ok(hex(chain));
      if (method === "eth_blockNumber") return ok(hex(finalized + 64));
      if (method === "eth_getStorageAt") return ok(impl ? `0x${impl.slice(2).padStart(64, "0")}` : ZERO);
      if (method === "eth_call") return err(3, "execution reverted");
      if (method === "eth_getBlockByNumber") {
        const n = params[0] === "finalized" ? finalized : Number(params[0]);
        return ok({ number: hex(n), hash: hash(`b${n}`), timestamp: hex(time(n)) });
      }
      if (method === "eth_getLogs") {
        const { fromBlock, toBlock, topics } = params[0];
        const [from, to] = [Number(fromBlock), Number(toBlock)];
        if (to - from + 1 > maxRange) {
          stats.tooWide++;
          return err(-32602, `eth_getLogs is limited to a ${maxRange} blocks range`);
        }
        stats.logRequests.push(from);
        const logs = [];
        if (weth) {
          const count = (Math.min(to, finalized + 64) - from + 1) * weth.perBlock;
          if (count > 20_000) return err(-32005, "query returned more than 20000 results");
          for (let n = from; n <= Math.min(to, finalized + 64); n++) for (let i = 0; i < weth.perBlock; i++) logs.push(transfer(n, i));
          return setTimeout(() => ok(logs), weth.latency ?? 0);
        }
        for (let n = Math.ceil(from / EVERY) * EVERY; n <= Math.min(to, TO + 64); n += EVERY) logs.push(logAt(n, [topics[0]].flat()[0]));
        return slow ? setTimeout(() => ok(logs), slow) : ok(logs);
      }
      err(-32601, `no method ${method}`);
    });
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return Object.assign(stats, {
    url: `http://127.0.0.1:${server.address().port}`,
    hush: () => (hushed = true),
    down: (block = 0) => (downFrom = block),
    close: () => (server.closeAllConnections(), server.close()),
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const ms = Number(process.env.THROTTLE_MS ?? 0);
  const weth = process.env.WETH ? { finalized: 25_000_000, perBlock: 150, latency: 300 } : null;
  const s = await stub({ port: Number(process.argv[2] ?? 8801), throttle: ms ? { after: 4, ms } : null, weth });
  console.log(`${s.url}  contract ${ADDRESS}, blocks ${FROM}..${TO}${ms ? `, 429 for ${ms / 1000} s` : ""}`);
}
