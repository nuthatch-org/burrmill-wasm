// What `nuthatch init` asks the network for one contract, asked from a tab: the chain id, a proxy's
// implementation, the ABI from Sourcify and the deploy block. Every choice made from the answers
// (the slots, the parse, the alias) is nuthatch's own code, passed in as `w` from the wasm module.

import { busy, post, request } from "./tail.js";

const SOURCIFY = "https://sourcify.dev/server/v2/contract";

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// When an RPC last left a request unanswered: for a minute the other one is asked first.
const silent = new Map();

// The RPCs a resolution may ask, the one that last answered first. Either is asked about a contract
// only once it has said it is on chain `id`, which may have been the other one's answer.
function pool(rpc, second, fetchFn, id) {
  const quiet = (u) => Number(Date.now() - (silent.get(u) ?? 0) < 60_000);
  const urls = [...new Set([rpc, second].filter(Boolean))].sort((a, b) => quiet(a) - quiet(b));
  const verified = new Set();
  return async function call(method, params, answered = () => false) {
    let last;
    for (let attempt = 0; attempt < 6 && urls.length; attempt++) {
      const url = urls[0];
      const host = new URL(url).host;
      const ask = (m, p) => post(url, { jsonrpc: "2.0", id: 1, method: m, params: p }, fetchFn);
      let r = null;
      if (id !== undefined && !verified.has(url)) {
        const c = await ask("eth_chainId", []);
        if (Number(c.json?.result) === id) verified.add(url);
        else if (c.json?.result) { urls.shift(); continue; }
        else r = c;
      }
      r ??= await ask(method, params);
      if (r.timedOut) silent.set(url, Date.now());
      const error = r.json?.error;
      if (error && answered(error)) return null;
      const why = busy(r) ?? error?.message ?? (r.ok ? null : `HTTP ${r.status}`);
      if (!why && r.json.result !== undefined) return r.json.result;
      last = `${method}: ${host}: ${why ?? "an answer with no result"}`;
      urls.push(urls.shift());
      // Each has had its turn: wait before the next round.
      if (attempt < 5 && (attempt + 1) % urls.length === 0) await sleep(r.retryAfter ?? Math.min(4000, 500 * 2 ** Math.floor(attempt / urls.length)));
    }
    throw new Error(last ?? `${method}: no RPC on chain ${id}`);
  };
}

export async function chainId(rpc, fetchFn = fetch, second) {
  return parseInt(await pool(rpc, second, fetchFn)("eth_chainId", []), 16);
}

export async function blockNumber(rpc, fetchFn = fetch, second) {
  return parseInt(await pool(rpc, second, fetchFn)("eth_blockNumber", []), 16);
}

// A call that ran and failed is an answer: the contract has no such method. Anything else is not.
const reverted = (e) => e.code === 3 || e.code === -32015 || /revert|invalid opcode|invalid jump|out of gas|stack (under|over)flow|vm execution/i.test(e.message ?? "");

// The implementation behind a proxy, in `init`'s order: EIP-1967 and its kin, `implementation()`
// on the address, then a beacon. Null when the address is not a proxy any of these name; a probe
// that could not be made throws, since it says nothing either way.
async function probe(call, address, w) {
  const slots = JSON.parse(w.proxySlots());
  const word = (slot) => call("eth_getStorageAt", [address, slot, "latest"]);
  const ask = (to) => call("eth_call", [{ to, data: slots.selector }, "latest"], reverted);
  for (const slot of slots.implementation) {
    const found = w.implFromSlot((await word(slot)) ?? "");
    if (found) return found;
  }
  const direct = w.implFromSlot((await ask(address)) ?? "");
  if (direct) return direct;
  const beacon = w.implFromSlot((await word(slots.beacon)) ?? "");
  return beacon ? w.implFromSlot((await ask(beacon)) ?? "") ?? null : null;
}

export const implementation = (rpc, address, w, fetchFn = fetch, second, id) =>
  probe(pool(rpc, second, fetchFn, id), address, w);

async function sourcify(id, address, fields, fetchFn) {
  for (let attempt = 0; ; attempt++) {
    const r = await request(`${SOURCIFY}/${id}/${address}?fields=${fields}`, {}, fetchFn);
    if (r.ok && r.json) return r.text;
    const again = r.failed || r.status === 429 || r.status >= 500 || r.ok;
    if (!again || attempt === 2) {
      throw Object.assign(new Error(`Sourcify ${r.failed ?? `answered ${r.status}`} for ${address}`), { status: r.status });
    }
    await sleep(r.retryAfter ?? 500 * 2 ** attempt);
  }
}

// One contract resolved as `init` would: `{alias, address, start_block, abi, implementation, name}`.
// `start` overrides the deploy block, as `--start-block` does.
export async function resolveContract({ rpc, second, id, address, alias, start, taken, w, fetchFn = fetch }) {
  address = address.trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address)) throw new Error(`${address} is not a 20-byte hex address`);
  const impl = await implementation(rpc, address, w, fetchFn, second, id);
  // Only an implementation Sourcify does not have falls back to the proxy's own ABI.
  const missing = (e) => { if (e.status === 404) return null; throw e; };
  const body = impl ? await sourcify(id, impl, "abi,compilation", fetchFn).catch(missing) : null;
  let parsed = null;
  try { parsed = body && JSON.parse(w.parseSourcify(body)); } catch {}
  const fromImpl = parsed != null;
  parsed ??= JSON.parse(w.parseSourcify(await sourcify(id, address, "abi,compilation", fetchFn)));
  let start_block = start ?? null;
  if (start_block == null) {
    // `init` bisects eth_getCode for this, which needs old state a public RPC does not keep.
    const found = await sourcify(id, address, "deployment", fetchFn).then(JSON.parse).catch(() => null);
    const n = found?.deployment?.blockNumber;
    start_block = n != null ? Number(n) : null;
  }
  return {
    alias: w.pickAlias(alias || undefined, parsed.name ?? undefined, JSON.stringify(taken)),
    address,
    start_block,
    abi: parsed.abi,
    implementation: fromImpl ? impl : null,
    name: parsed.name ?? null,
  };
}
