// The builder's indexer (RFC-0066 S2): backfill and seal a nest the page scaffolded, open it as the
// playground opens a published one, keep the unsealed blocks to the head on top, and answer SQL.
import init, * as w from "./pkg/burrmill_wasm.js";
import { backfill, advance, openable, headRows, storeFns, unsealed } from "./index-it.js";
import { health } from "./tail.js";
import { budgetMiB, ANSWER_MB } from "./budget.js";

const ready = init();
const FOLLOW_MS = 12000;
// Finality moves an epoch at a time, about every 6.4 minutes; asking each minute is plenty.
const SEAL_EVERY = 5;
let cycle = 0;
let indexed = null;
let nest = null;
let views = [];

function open() {
  const { size, read } = storeFns(indexed.store);
  nest = new w.Nest(size, read, "", openable(indexed), indexed.files["schema.json"], budgetMiB());
  for (const [, sql] of views) nest.addViews(sql);
  nest.setTail(unsealed(indexed, indexed.rows));
}

// Sealing runs beside the head updates, never in front of them: it waits on the second RPC.
let sealing = false;
let unsealable = false;
async function sealOn() {
  sealing = true;
  try {
    // Reopened after each window, since sealing one replaces files the open `Nest` reads.
    if (await advance(indexed, { rpc: indexed.rpc, second: indexed.second, stall: 0, progress: open })) {
      postMessage({ type: "sealed", finalized: indexed.sealedTo, segments: Object.values(indexed.manifest.tables).flat().length, tails: Object.keys(indexed.provisional).length });
    } else if (unsealable) postMessage({ type: "sealed", recovered: true });
    unsealable = false;
  } catch (e) {
    unsealable = true;
    postMessage({ type: "sealed", error: String(e.message ?? e) });
  }
  sealing = false;
}

async function follow() {
  let wait = FOLLOW_MS;
  if (++cycle % SEAL_EVERY === 0 && !sealing) sealOn();
  try {
    const { rows, to } = await headRows({ decoder: indexed.decoder, rpc: indexed.rpc, after: indexed.sealedTo });
    indexed.rows = rows;
    const kept = nest.setTail(unsealed(indexed, rows));
    postMessage({ type: "head", head: to, unsealed: kept });
  } catch (e) {
    postMessage({ type: "head", error: String(e.message ?? e) });
    wait = Math.max(wait, e.retryAfter ?? 0);
  }
  setTimeout(follow, wait);
}

const sortedViews = (files) =>
  Object.entries(files).filter(([p]) => p.startsWith("views/") && p.endsWith(".sql")).sort(([a], [b]) => (a < b ? -1 : 1));

onmessage = async ({ data }) => {
  try {
    await ready;
    if (data.type === "index") {
      setInterval(() => postMessage({ type: "rpc", hosts: [...health].map(([host, h]) => ({ host, ...h })) }), 2000);
      const store = new Map();
      const done = await backfill({
        w, files: data.files, from: data.from, span: data.span, rpc: data.rpc, second: data.second, store,
        recent: data.recent,
        windowed: (from) => postMessage({ type: "window", from }),
        progress: (p) => postMessage({ type: "progress", ...p }),
        waiting: (e) => postMessage({ type: "waiting", ...e }),
        fallback: (reason) => postMessage({ type: "fallback", reason }),
      });
      indexed = Object.assign(done, { files: data.files, rpc: data.rpc, second: data.second });
      views = sortedViews(data.files);
      open();
      if (done.alone) {
        postMessage({ type: "alone", reason: done.alone, failed: done.aloneFailed, from: done.sealedTo + 1, through: done.through, finalized: done.finalized, logs: done.logs, host: new URL(data.rpc).host });
        return;
      }
      postMessage({
        type: "indexed",
        finalized: done.finalized,
        segments: Object.values(done.manifest.tables).flat().length,
        tails: Object.keys(done.provisional).length,
        hashes: Object.entries(done.manifest.tables).flatMap(([t, segs]) => segs.map((s) => ({ table: t, ...s }))),
        logs: done.logs, bytes: done.bytes, ms: done.ms,
        mem_mib: Math.round(w.wasmMemory().buffer.byteLength / 2 ** 20),
      });
      follow();
    } else if (data.type === "views") {
      views = sortedViews(data.files);
      if (indexed) open();
      postMessage({ type: "views", id: data.id });
    } else if (data.type === "query") {
      if (!nest) throw new Error("Nothing to query yet: the backfill has to finish first.");
      const t0 = performance.now();
      const { text, more } = await nest.queryUpTo(data.sql, ANSWER_MB * 1e6);
      postMessage({ type: "rows", id: data.id, text, more, ms: Math.round(performance.now() - t0) });
    }
  } catch (e) {
    postMessage({ type: "error", id: data.id, error: String(e.message ?? e) });
  }
};
