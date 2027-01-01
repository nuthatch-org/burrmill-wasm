import assert from "node:assert/strict";
import { test } from "node:test";
import { advance, begin } from "../web/play/index-it.js";

test("removing the only event pauses both RPCs until a scoped window can resume", async (t) => {
  const active = { address: "0x" + "aa".repeat(20), events: ["0x" + "11".repeat(32)] };
  const quiet = { address: "0x" + "bb".repeat(20), events: [] };
  const selection = [quiet, active];
  class Decoder {
    filter() {
      return JSON.stringify({ address: selection.map(c => c.address), topics: [selection.flatMap(c => c.events)] });
    }
    timestamps() { return false; }
    decode() { return JSON.stringify({ rows: {}, logs: 0 }); }
  }
  class Sealer {
    push() {}
    seal(end) { this.end = end; return "[]"; }
    watermark() { return this.end; }
  }

  const requests = [], progress = [];
  const rpc = "https://primary.test", second = "https://secondary.test";
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { id, method, params } = JSON.parse(init.body);
    let result;
    if (method === "eth_getLogs") {
      requests.push([url, params[0]]);
      result = [];
    } else {
      assert.equal(method, "eth_getBlockByNumber");
      result = { number: "0x66", hash: "0xabc" };
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });

  const state = begin({ w: { Decoder, Sealer }, files: {}, from: 101, store: new Map() });
  const run = ceiling => advance(state, { rpc, second, ceiling, progress: e => progress.push(e.through) });
  await run(101);
  assert.equal(requests.length, 2);
  selection.pop();
  await assert.rejects(run(102), /event/i);
  assert.equal(requests.length, 2);
  assert.equal(state.sealedTo, 101);
  assert.equal(state.sealer.watermark(), 101);
  assert.deepEqual(progress, [101]);

  const topic = "0x" + "22".repeat(32);
  selection.push({ ...active, events: [topic] });
  await run(102);
  assert.deepEqual(requests.slice(2), [rpc, second].map(url => [url, {
    address: [quiet.address, active.address], topics: [[topic]], fromBlock: "0x66", toBlock: "0x66",
  }]));
  assert.deepEqual(progress, [101, 102]);
  assert.equal(state.sealedTo, 102);
});
