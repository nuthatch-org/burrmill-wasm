// The builder page at a phone's width and a desktop's, in headless Chromium against stub RPCs: in each
// state the page does not scroll sideways, no word, hex value or CLI flag wraps inside, a clipped value
// still selects whole, and a wide result table scrolls in its own box. Needs pkg/web (scripts/build.sh).
//   node bench/layout-gate.mjs
//   PLAY=<dir>    another checkout's web/play
//   SHELL_URL=https://nuthatch-indexer.com/play/build/   the site's markup and styles round this build.js
//   SHOTS=<dir>   save a screenshot of each state     CHROME=<binary>    default Brave
import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { stub, WETH } from "./stub-rpc.mjs";

const here = new URL("..", import.meta.url).pathname;
const play = resolve(process.env.PLAY ?? join(here, "web/play"));
const shell = process.env.SHELL_URL;
const shots = process.env.SHOTS;
const browser = process.env.CHROME ?? "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
const types = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json" };

const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  const send = (type, body) => res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" }).end(body);
  if (shell && !/^\/play\/(pkg\/|[\w-]+\.js$)/.test(path)) {
    const r = await fetch(new URL(path, shell));
    return send(r.headers.get("content-type") ?? "text/plain", Buffer.from(await r.arrayBuffer()));
  }
  const rel = path.replace(/^\/play\//, "");
  const file = rel.startsWith("pkg/") ? join(here, "pkg/web", rel.slice(4)) : join(play, rel);
  if (!existsSync(file) || !extname(file)) return res.writeHead(404).end();
  send(types[extname(file)] ?? "application/octet-stream", readFileSync(file));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;
const weth = { finalized: 25_000_000, perBlock: 2, latency: 300 };
const rpcs = await Promise.all([stub({ weth }), stub({ weth })]);

const profile = mkdtempSync(join(tmpdir(), "layout-gate-"));
const chrome = spawn(browser, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, ms = 60_000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) {
    const v = await what().catch(() => null);
    if (v) return v;
  }
  throw new Error(`gave up after ${ms / 1000} s: ${what}`);
}
const port = await until(async () => readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === "page"));
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r, no) => ((ws.onopen = r), (ws.onerror = no)));
let id = 0;
const waiting = new Map();
ws.onmessage = ({ data }) => {
  const m = JSON.parse(data);
  waiting.get(m.id)?.(m);
};
const cdp = (method, params = {}) => new Promise((r, no) => {
  waiting.set(++id, (m) => (m.error ? no(new Error(`${method}: ${m.error.message}`)) : r(m.result)));
  ws.send(JSON.stringify({ id, method, params }));
});
const run = async (expression) => {
  const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const js = (fn, ...args) => run(`(${fn})(...${JSON.stringify(args)})`);

// Sourcify is a constant in resolve.js: the page is answered here, so nothing leaves the machine for it.
const abi = [{ type: "event", name: "Transfer", anonymous: false, inputs: [
  { name: "src", type: "address", indexed: true }, { name: "dst", type: "address", indexed: true }, { name: "wad", type: "uint256", indexed: false }] }];
await cdp("Page.enable");
await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `{
  const real = fetch;
  window.fetch = (url, init) => String(url).startsWith("https://sourcify.dev/")
    ? Promise.resolve(Response.json(String(url).includes("fields=deployment") ? { deployment: { blockNumber: "4719568" } } : { abi: ${JSON.stringify(abi)}, compilation: { name: "WETH9" } }))
    : real(url, init);
}` });

// Runs in the page.
function measure() {
  const name = (e) => (e.id ? `#${e.id}` : `${e.closest("[id]") ? `#${e.closest("[id]").id} ` : ""}${e.tagName.toLowerCase()}${e.className ? `.${e.className.split(" ")[0]}` : ""}`);
  const root = document.querySelector("#out").parentElement;
  const broken = [], checked = new Set();
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n; (n = walk.nextNode()); ) {
    const e = n.parentElement;
    if (e.closest("table, textarea, select, script, style") || !e.getClientRects().length) continue;
    for (const m of n.data.matchAll(/--[a-z][a-z-]*|[A-Za-z0-9_]+/g)) {
      const r = document.createRange();
      r.setStart(n, m.index);
      r.setEnd(n, m.index + m[0].length);
      const lines = new Set([...r.getClientRects()].filter((b) => b.width > 0.5).map((b) => Math.round(b.top)));
      checked.add(name(e.closest(".hex, .flag, code") ? e.parentElement : e));
      if (lines.size > 1) broken.push(`${name(e)}: ${m[0]}`);
    }
  }
  const unselectable = [...root.querySelectorAll(".hex")].filter((h) => getComputedStyle(h).userSelect !== "all" || h.textContent !== h.title).map((h) => h.title);
  const table = document.querySelector("#result");
  const box = table.parentElement;
  const wide = table.getClientRects().length && table.scrollWidth > box.clientWidth
    ? { table: table.scrollWidth, box: box.clientWidth, scrolls: /auto|scroll/.test(getComputedStyle(box).overflowX) && box.scrollWidth > box.clientWidth } : null;
  const clipped = [...root.querySelectorAll(".hex")].filter((h) => h.scrollWidth > h.clientWidth).length;
  return { scrollWidth: document.documentElement.scrollWidth, broken, unselectable, wide, clipped, checked: [...checked] };
}

let failed = 0;
// A real click on the first clipped value, then what a copy would take.
async function tap() {
  const at = await js(() => {
    const h = [...document.querySelectorAll(".hex")].find((h) => h.scrollWidth > h.clientWidth);
    if (!h) return null;
    h.scrollIntoView({ block: "center", behavior: "instant" });
    getSelection().removeAllRanges();
    const r = h.getBoundingClientRect();
    return { x: r.left + 20, y: r.top + r.height / 2, full: h.title };
  });
  if (!at) return null;
  for (const type of ["mousePressed", "mouseReleased"]) await cdp("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 });
  const got = await js(() => getSelection().toString().trim());
  await js(() => (getSelection().removeAllRanges(), scrollTo({ top: 0, behavior: "instant" })));
  return { ok: got === at.full, got, full: at.full };
}
async function check(width, state) {
  const m = await js(measure);
  const copy = await tap();
  const bad = m.scrollWidth !== width || m.broken.length || m.unselectable.length || (m.wide && !m.wide.scrolls) || (copy && !copy.ok);
  failed += bad ? 1 : 0;
  console.log(`${bad ? "FAIL" : "ok  "} ${width}px ${state}: scrollWidth ${m.scrollWidth}, ${m.broken.length} wrapped inside, ${m.clipped} values clipped`
    + (copy ? `, a click on a clipped value selects ${copy.ok ? `all ${copy.full.length} characters` : `"${copy.got}"`}` : "")
    + (m.wide ? `, table ${m.wide.table}px in a ${m.wide.box}px box that ${m.wide.scrolls ? "scrolls" : "DOES NOT scroll"}` : ""));
  for (const b of m.broken.slice(0, 12)) console.log(`       ${b}`);
  if (m.unselectable.length) console.log(`       not selectable whole: ${m.unselectable.join(" ")}`);
  console.log(`       checked: ${m.checked.join(", ")}`);
  if (shots) {
    const { cssContentSize: c } = await cdp("Page.getLayoutMetrics");
    const png = await cdp("Page.captureScreenshot", { captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: Math.ceil(c.height), scale: 1 } });
    writeFileSync(join(shots, `${width}-${state.replace(/\W+/g, "-")}.png`), Buffer.from(png.data, "base64"));
  }
}

const text = (sel) => js((s) => document.querySelector(s)?.textContent ?? "", sel);
// The page with a contract added, over a pair of stubs of its own.
async function open(width, height, second) {
  const pair = await Promise.all([stub({ weth }), stub({ weth, ...second })]);
  await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  await cdp("Page.navigate", { url: `${origin}${shell ? new URL(shell).pathname : "/play/build.html"}` });
  await until(async () => (await text("#status")).startsWith("Ready"));
  await js((a, b, address) => {
    document.querySelector("#rpc").value = a;
    document.querySelector("#second").value = b;
    document.querySelector("#address").value = address;
    document.querySelector("#add").click();
  }, pair[0].url, pair[1].url, WETH.address);
  await until(async () => (await text("#status")).startsWith("Added"));
  await until(async () => (await text("#view-check")).length);
  return pair;
}
try {
  if (shots) mkdirSync(shots, { recursive: true });
  for (const [width, height] of [[390, 844], [1280, 900]]) {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    await cdp("Page.navigate", { url: `${origin}${shell ? new URL(shell).pathname : "/play/build.html"}` });
    await until(async () => (await text("#status")).startsWith("Ready"));
    await check(width, "first screen");
    await js((a, b, address) => {
      document.querySelector("#rpc").value = a;
      document.querySelector("#second").value = b;
      document.querySelector("#address").value = address;
      document.querySelector("#add").click();
    }, rpcs[0].url, rpcs[1].url, WETH.address);
    await until(async () => (await text("#status")).startsWith("Added"));
    await until(async () => (await text("#view-check")).length);
    await check(width, "added with recent offer");
    await js(() => document.querySelector("#index").click());
    await until(async () => /Finding|Backfilling|Sealed/.test(await text("#progress")));
    await check(width, "progress");
    await until(async () => (await text("#progress")).startsWith("Indexed"), 180_000);
    await js(() => document.querySelector("#query").click());
    await until(async () => (await text("#qstatus")).includes("rows in"));
    await check(width, "results");
    await js((address) => {
      const q = document.querySelector("#q");
      q.value = `SELECT * FROM "${address}${address.slice(2)}"`;
      document.querySelector("#query").click();
      const sql = document.querySelector("#sql");
      sql.value = `CREATE VIEW v AS SELECT * FROM "${address}${address.slice(2)}";`;
      sql.dispatchEvent(new Event("input"));
      document.querySelector("#address").value = `${address}ff`;
      document.querySelector("#add").click();
    }, WETH.address);
    await sleep(3000);
    await check(width, "errors");
  }
  // burrmill-wasm#35: a second RPC nothing listens on. Indexing ends in an error naming it, within
  // 60 s of "Index it", and the first RPC's rows still answer a query.
  for (const [width, height] of [[390, 844], [1440, 900]]) {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    await cdp("Page.navigate", { url: `${origin}${shell ? new URL(shell).pathname : "/play/build.html"}` });
    await until(async () => (await text("#status")).startsWith("Ready"));
    await js((a, address) => {
      document.querySelector("#rpc").value = a;
      document.querySelector("#second").value = "https://127.0.0.1:1";
      document.querySelector("#address").value = address;
      document.querySelector("#add").click();
    }, rpcs[0].url, WETH.address);
    await until(async () => (await text("#status")).startsWith("Added"));
    const t0 = Date.now();
    const since = () => ((Date.now() - t0) / 1000).toFixed(1);
    await js(() => document.querySelector("#index").click());
    await sleep(15_000);
    console.log(`     at ${since()} s: ${await text("#progress")}\n     ${await js(() => document.querySelector("#sealed").nextElementSibling?.innerText)}`);
    await check(width, "dead second waiting");
    await until(async () => (await text("#progress")).startsWith("Stopped:"), 60_000);
    const s = since();
    await until(async () => (await text("#progress")).includes("Replace the second RPC"), 60_000);
    const said = await text("#progress");
    const named = /the second RPC, 127\.0\.0\.1:1, is not answering/.test(said) && Number(s) <= 60;
    failed += named ? 0 : 1;
    console.log(`${named ? "ok  " : "FAIL"} ${width}px "Index it" to the error: ${s} s\n     ${said}`);
    await js(() => document.querySelector("#query").click());
    await until(async () => (await text("#qstatus")).includes("rows in"));
    console.log(`     ${await text("#qstatus")}; first rows:\n     ${await js(() => [...document.querySelectorAll("#result tr")].slice(0, 4).map((r) => [...r.children].map((c) => c.textContent).join(" | ")).join("\n     "))}`);
    await check(width, "dead second stopped");
  }
  // burrmill-wasm#38's review: the second RPC dies after something is sealed, and the first then answers
  // 503. The page keeps what it has, says both, and answers a query over it.
  for (const [width, height] of [[390, 844], [1440, 900]]) {
    const [a, b] = await open(width, height, {});
    await js(() => document.querySelector('input[name="range"][value="deployment"]').click());
    await js(() => document.querySelector("#index").click());
    await until(async () => (await text("#progress")).startsWith("Sealed through"), 120_000);
    b.hush();
    await until(async () => (await text("#progress")).startsWith("Stopped:"), 90_000);
    a.down();
    await until(async () => (await text("#progress")).includes("press Index again"), 120_000);
    const said = await text("#progress");
    const both = /the second RPC, \S+ is not answering.*The first RPC then failed too: \S+ HTTP 503.*agreed by both RPCs/.test(said);
    await js(() => document.querySelector("#query").click());
    await until(async () => (await text("#qstatus")).includes("rows in"));
    failed += both ? 0 : 1;
    console.log(`${both ? "ok  " : "FAIL"} ${width}px partial results, both errors\n     ${said}\n     ${await text("#qstatus")}`);
    await check(width, "partial results");
    if (shots) {
      await js(() => document.querySelector("#progress").scrollIntoView({ behavior: "instant" }));
      const png = await cdp("Page.captureScreenshot", {});
      writeFileSync(join(shots, `${width}x${height}-partial-viewport.png`), Buffer.from(png.data, "base64"));
    }
    a.close();
    b.close();
  }
  // A real browser against a second RPC whose 429s carry no CORS headers.
  {
    const [a, b] = await open(390, 844, { throttle: { after: 1, ms: 35_000, bare: true } });
    const t0 = Date.now();
    await js(() => document.querySelector("#index").click());
    await until(async () => /^(Indexed|Stopped)/.test(await text("#progress")), 120_000);
    const said = await text("#progress");
    const ok = said.startsWith("Indexed") && b.refused > 0 && b.probes > 0;
    failed += ok ? 0 : 1;
    console.log(`${ok ? "ok  " : "FAIL"} 390px second RPC answers a 429 without CORS headers for 35 s: ${((Date.now() - t0) / 1000).toFixed(1)} s, ${b.refused} bare 429s, ${b.probes} no-cors probes answered\n     ${said}`);
    a.close();
    b.close();
  }
  console.log(`intro: ${await js(() => [...document.querySelectorAll("#out p")].find((p) => p.textContent.startsWith("This tab"))?.textContent)}`);
} finally {
  ws.close();
  chrome.kill();
  rpcs.forEach((s) => s.close());
  server.closeAllConnections();
  server.close();
  await sleep(500);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failed ? `FAIL: ${failed} states` : "PASS");
process.exit(failed ? 1 : 0);
