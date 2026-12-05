// Runs web/play/build-worker.js, the page's own indexer, in a Node worker thread: its wasm import is
// answered from pkg/node, and its messages cross to the parent. Used by rpc-gate.test.mjs.
import { registerHooks } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";

const pkg = new URL("../pkg/node/burrmill_wasm.js", import.meta.url);
const glue = `import { createRequire } from "node:module";
const w = createRequire(${JSON.stringify(pkg.href)})(${JSON.stringify(pkg.pathname)});
export default async () => {};
export const { Decoder, Nest, Sealer, wasmMemory } = w;`;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "./pkg/burrmill_wasm.js" ? { url: `data:text/javascript,${encodeURIComponent(glue)}`, shortCircuit: true } : next(specifier, context),
});

globalThis.postMessage = (m) => parentPort.postMessage(m);
// The worker assigns it as a bare name, which a module may only do to a global that exists.
globalThis.onmessage = null;
await import(new URL("build-worker.js", pathToFileURL(`${workerData.play}/`)));
parentPort.on("message", (data) => globalThis.onmessage({ data }));
