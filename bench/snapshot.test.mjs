// Run with node --test bench/snapshot.test.mjs. The mock worker uses the real backfill and segment readers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stub, FROM } from "./stub-rpc.mjs";
import { begin, advance, openable, storeFns } from "../web/play/index-it.js";

class Decoder {
  filter() { return JSON.stringify({ topics: ["0x" + "01".repeat(32)] }); }
  timestamps() { return false; }
  decode(raw) {
    const rows = JSON.parse(raw).map((l) => JSON.stringify({ block_number: Number(l.blockNumber) }));
    return JSON.stringify({ logs: rows.length, rows: { events: rows } });
  }
}

// Each cut replaces the provisional segment with all agreed rows so far.
class Sealer {
  blocks = [];
  push(raw) {
    for (const row of JSON.parse(raw).events) this.blocks.push(JSON.parse(row).block_number);
  }
  seal(end) {
    this.end = end;
    return JSON.stringify([{ table: "events", hash: String(end), provisional: true,
      from_block: FROM, to_block: end, rows: this.blocks.length }]);
  }
  bytes() { return new TextEncoder().encode(JSON.stringify(this.blocks)); }
  watermark() { return this.end; }
}

test("a worker query keeps its agreed window while backfill replaces its segment", { timeout: 10000 }, async (t) => {
  const [a, b] = await Promise.all([stub(), stub()]);
  t.after(() => { a.close(); b.close(); });
  const state = begin({ w: { Decoder, Sealer }, files: {}, from: FROM, store: new Map() });
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let query;
  // Model build-worker's reopen on progress. Pause between sizing and reading the same file.
  function open() {
    const { size, read } = storeFns(state.store);
    const segments = JSON.parse(openable(state)).tables.events;
    query = async () => {
      const blocks = [];
      for (const { hash } of segments) {
        const key = `events/${hash}.parquet`;
        const length = await size(key);
        started.resolve();
        await resume.promise;
        blocks.push(...JSON.parse(new TextDecoder().decode(await read(key, 0, length))));
      }
      return blocks;
    };
  }
  const append = (ceiling) => advance(state, { rpc: a.url, second: b.url, ceiling, progress: open });
  // The stub emits one event every 97 blocks starting at the first multiple after FROM.
  await append(200);
  const running = query();
  await Promise.race([started.promise, running]);
  await append(300);
  assert.equal(state.store.has("events/200.parquet"), false);
  resume.resolve();
  assert.deepEqual(await running, [194]);
  assert.deepEqual(await query(), [194, 291]);
});
