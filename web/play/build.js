// The nest builder (RFC-0066 S1). The page asks the network what `nuthatch init` asks it; the files,
// the alias and the identity all come from nuthatch's own crates in the wasm module, so the download
// is the nest a node would scaffold, and `nuthatch dev` reports the NID shown here.
import init, * as w from "./pkg/burrmill_wasm.js";
import { blockNumber, chainId, resolveContract } from "./resolve.js";
import { zip } from "./zip.js";
import { explainRefusal, ANSWER_MB } from "./budget.js";
import { CHAINS } from "./chains.js";

const $ = (id) => document.getElementById(id);
const state = { contracts: [], files: {}, edited: {}, view: "views/10-example.sql", id: null };
const chain = () => CHAINS[$("chain").value];

const el = (tag, props, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
// Hex values and CLI flags never wrap inside. One too long for the screen is only clipped: the DOM
// keeps all of it, and a tap selects all of it.
const WHOLE = /(0x[0-9a-fA-F]{8,}|\b[0-9a-f]{32,}\b|--[a-z][a-z-]*)/;
const whole = (text) => String(text).split(WHOLE).map((s, i) => (i % 2 ? el("span", { className: s[0] === "-" ? "flag" : "hex", title: s }, s) : s));
const say = (e, text) => e.replaceChildren(...whole(text));

// Here and not in either page's styles or markup, so build.astro in nuthatch-frontend gets it too.
document.head.append(el("style", {}, `
  .hex { display: inline-block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; user-select: all; -webkit-user-select: all; }
  .flag, #out code, .lede code { white-space: nowrap; }
  #status, #qstatus, #run { min-width: 0; max-width: 100%; overflow-wrap: break-word; }
  #identity { grid-template-columns: max-content minmax(0, 1fr); }
  #identity > * { min-width: 0; }
  #contracts .card { flex-wrap: wrap; }
  #contracts .card > span { flex: 1 1 22rem; min-width: 0; }
  @media (max-width: 430px) { #contracts .hex { letter-spacing: -0.04em; } }
`));
$("second").parentElement.previousElementSibling.textContent = "This tab backfills the nest from the earliest start block among its contracts, seals it with nuthatch's own sealer, then keeps the newest blocks on top. If that block is more than about a week back, you are offered a recent window of the latest finalized blocks (preselected) or the whole range from deployment; a window's results are marked partial. A block is sealed only when two RPCs both call it finalized, give it one hash and return the same logs for it. That is agreement, not proof: the light client the playground uses checks headers near the head, and over a backfill it would cost more than the backfill. A young contract takes seconds to a minute. Both default RPCs served logs 60,000 blocks back (about eight days) on Ethereum when this page was built; publicnode keeps about 20,000 and flashbots answers older ranges with nothing, so neither is a default. Backfilling an older contract from deployment needs two RPCs that both keep that history.";

function status(text, err = false) {
  say($("status"), text);
  $("status").classList.toggle("err", err);
}

// Which RPC is slow or refusing, from the worker's tally (burrmill-wasm#26). Made here rather than in
// the markup, so build.astro in nuthatch-frontend needs no matching id.
const rpcLine = Object.assign(document.createElement("div"), { className: "faint mono" });
const secs = (ms) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
function showRpcs(hosts) {
  if (!rpcLine.isConnected) $("sealed").after(rpcLine);
  const now = Date.now();
  rpcLine.replaceChildren(...hosts.map((h) => {
    const avg = h.calls ? h.ms / h.calls : 0;
    const d = document.createElement("div");
    say(d, `${h.host}: ${h.calls} request${h.calls === 1 ? "" : "s"}, ${secs(avg)} on average`
      + (h.problems ? `; ${h.problems} busy or refused, the last ${secs(now - h.at)} ago: ${h.reason}` : ""));
    d.style.color = (h.problems && now - h.at < 60_000) || avg > 3000 ? "var(--err)" : "";
    return d;
  }));
}

// A contract older than the default RPCs serve is offered a recent window first. The window is only the
// backfill's `from`: `start_block`, and so the NID, stay the deploy block's. Made here, not in the
// markup, so build.astro in nuthatch-frontend needs no matching id.
function choice(value) {
  const radio = el("input", { type: "radio", name: "range", value, checked: value === "recent" });
  radio.style.accentColor = "var(--accent)";
  const text = el("span");
  const label = el("label", {}, radio, " ", text);
  return { radio, text, label };
}
const recent = choice("recent");
const full = choice("deployment");
const rangeBox = el("div", {},
  el("div", { className: "row" }, recent.label, full.label),
  el("p", { className: "faint" }, "A recent window is partial: totals and balances cover it only. The downloaded nest backfills from deployment unless you run it with ", el("code", {}, "--backfill <blocks>"), "."),
);
rangeBox.hidden = true;
// What the running index covers, said above its progress and above every result.
const partial = [el("div", { className: "mono", hidden: true }), el("div", { className: "mono", hidden: true })];
for (const p of partial) p.style.cssText = "font-weight:600;margin:0 0 6px";
function sayPartial(from) {
  for (const p of partial) {
    p.hidden = from == null;
    p.textContent = from == null ? "" : `partial: from block ${from}; totals and balances cover this window only`;
  }
}
function mount() {
  if (rangeBox.isConnected) return;
  $("second").parentElement.before(rangeBox);
  $("progress").before(partial[0]);
  $("result").parentElement.before(partial[1]);
}
const deployed = () => Math.min(...state.contracts.map((c) => c.start_block));
// An unknown head counts as old: the window is the safe default, and the other choice is beside it.
const old = () => state.contracts.every((c) => c.start_block != null) && !(state.head - deployed() <= chain().serves);

const slug = (s) => s.replace(/_/g, "-").replace(/[^a-z0-9-]/g, "") || "nest";

function input() {
  return JSON.stringify({
    name: $("name").value.trim() || "nest",
    chain: $("chain").value,
    chain_id: chain().id,
    rpc_urls: chain().rpc_urls,
    contracts: state.contracts,
  });
}

// Re-scaffold from the contracts, keeping every view the visitor wrote or changed.
function scaffold() {
  state.files = { ...JSON.parse(w.scaffoldNest(input())), ...state.edited };
  refresh();
}

function refresh() {
  checkViews();
  const id = JSON.parse(w.nestIdentity(input(), JSON.stringify(state.files)));
  $("identity").replaceChildren(
    ...[["NID", id.nid], ["data identity", id.data_identity]].flatMap(([k, v]) => {
      const a = document.createElement("span");
      a.className = "faint";
      a.textContent = k;
      const b = document.createElement("span");
      say(b, v);
      return [a, b];
    }),
  );
  state.id = id;
  const name = $("name").value.trim() || "nest";
  const own = [$("rpc").value.trim(), $("second").value.trim()].some((u) => u && !chain().rpc_urls.includes(u));
  say($("run"), `unzip ${name}.zip && nuthatch dev --dir ${name}${own ? " --rpc <your RPC>" : ""}`);

  const schema = JSON.parse(state.files["schema.json"]);
  $("tables").replaceChildren(
    ...schema.tables.map((t) => {
      const p = document.createElement("span");
      p.className = "pill";
      p.textContent = t.table;
      p.title = t.columns.map((c) => c.name).join(", ");
      return p;
    }),
  );

  const views = Object.keys(state.files).filter((p) => p.startsWith("views/") && p.endsWith(".sql"));
  if (!views.includes(state.view)) state.view = views[0];
  $("view").replaceChildren(
    ...views.map((p) => {
      const o = document.createElement("option");
      o.value = p;
      o.textContent = p;
      o.selected = p === state.view;
      return o;
    }),
  );
  if ($("sql").dataset.path !== state.view) {
    $("sql").value = state.files[state.view] ?? "";
    $("sql").dataset.path = state.view;
  }

  $("contracts").replaceChildren(
    ...state.contracts.map((c, i) => {
      const row = document.createElement("div");
      row.className = "card";
      const text = document.createElement("span");
      text.className = "mono";
      const from = c.implementation ? `, ABI from implementation ${c.implementation}` : "";
      const start = c.start_block != null ? `from block ${c.start_block}` : "from block 0 (no deploy block found: set one)";
      say(text, `${c.alias}  ${c.address}  ${start}${from}`);
      const drop = document.createElement("button");
      drop.className = "quiet";
      drop.textContent = "Remove";
      drop.onclick = () => {
        state.contracts.splice(i, 1);
        if (state.contracts.length) scaffold();
        else $("out").hidden = true;
      };
      row.append(text, drop);
      return row;
    }),
  );
  mount();
  rangeBox.hidden = !old();
  if (!rangeBox.hidden) {
    recent.text.textContent = `recent window (last ${chain().recent} blocks)`;
    full.text.textContent = `from deployment (block ${deployed()})`;
  }
  $("out").hidden = false;
}

async function add() {
  const address = $("address").value;
  if (!address.trim()) return;
  $("add").disabled = true;
  try {
    const rpc = $("rpc").value.trim();
    status("Asking the RPC for the chain…");
    const second = $("second").value.trim();
    const id = await chainId(rpc, fetch, second);
    if (id !== chain().id) throw new Error(`that RPC is chain ${id}, not ${chain().label} (${chain().id})`);
    status("Resolving the ABI: proxy slots, then Sourcify…");
    const start = $("start").value.trim();
    const c = await resolveContract({
      rpc,
      second,
      id,
      address,
      alias: $("alias").value.trim(),
      start: start ? Number(start) : null,
      taken: state.contracts.map((c) => c.alias),
      w,
    });
    state.head = await blockNumber(rpc, fetch, second).catch(() => undefined);
    const { implementation, name, ...contract } = c;
    state.contracts.push({ ...contract, implementation });
    if (state.contracts.length === 1 && !$("name").value) $("name").value = slug(c.alias);
    scaffold();
    status(`Added ${c.alias}${name ? ` (${name} on Sourcify)` : ""}.`);
    $("address").value = $("alias").value = $("start").value = "";
  } catch (e) {
    status(String(e.message ?? e), true);
  } finally {
    $("add").disabled = false;
  }
}

function download() {
  const name = $("name").value.trim() || "nest";
  const enc = new TextEncoder();
  const bytes = zip(Object.entries(state.files).map(([p, t]) => [`${name}/${p}`, enc.encode(t)]));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([bytes], { type: "application/zip" }));
  a.download = `${name}.zip`;
  a.click();
  URL.revokeObjectURL(a.href);
}

$("add").onclick = add;
$("address").onkeydown = (e) => e.key === "Enter" && add();
$("download").onclick = download;
$("name").oninput = () => state.contracts.length && scaffold();
$("rpc").onchange = $("second").onchange = () => state.contracts.length && refresh();
$("view").onchange = () => {
  state.view = $("view").value;
  refresh();
};
$("sql").oninput = () => {
  state.files[state.view] = state.edited[state.view] = $("sql").value;
  refresh();
  worker?.postMessage({ type: "views", id: ++qid, files: state.files });
};
$("new-view").onclick = () => {
  const used = Object.keys(state.files).filter((p) => p.startsWith("views/"));
  let n = 20;
  while (used.includes(`views/${n}-view.sql`)) n += 10;
  state.view = `views/${n}-view.sql`;
  state.files[state.view] = state.edited[state.view] = "CREATE VIEW my_view AS\nSELECT 1;\n";
  refresh();
};

// A first visit has no young, verified contract to hand, so the status line offers one. Its start block
// is counted back from the head at the click: a fixed one ages out of what the default RPCs serve.
const EXAMPLE = { chain: "mainnet", address: "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc", alias: "usdc_weth", back: 600 };

function ready() {
  status("Ready. Paste an address, or ");
  const a = Object.assign(document.createElement("a"), {
    href: "#",
    textContent: `try the Uniswap v2 USDC/WETH pair over its last ${EXAMPLE.back} blocks`,
  });
  a.onclick = (e) => {
    e.preventDefault();
    example();
  };
  $("status").append(a, ".");
}

async function example() {
  try {
    if ($("chain").value !== EXAMPLE.chain) {
      $("chain").value = EXAMPLE.chain;
      $("chain").onchange();
    }
    status("Asking the RPC for the head…");
    const head = await blockNumber($("rpc").value.trim(), fetch, $("second").value.trim());
    $("address").value = EXAMPLE.address;
    $("alias").value = EXAMPLE.alias;
    $("start").value = String(head - EXAMPLE.back);
    await add();
  } catch (e) {
    status(String(e.message ?? e), true);
  }
}

init().then(
  ready,
  (e) => status(`nuthatch did not load: ${e}`, true),
);

// Index it: the worker backfills, seals and then follows the head; queries go to it.
let worker = null;
let qid = 0;

function table(text) {
  const lines = text.split("\n").filter((l) => l.length);
  const rows = lines.slice(0, 500).map((l) => JSON.parse(l));
  const cols = rows.length ? Object.keys(rows[0]) : [];
  const head = document.createElement("tr");
  for (const c of cols) head.append(Object.assign(document.createElement("th"), { textContent: c }));
  const body = rows.map((r) => {
    const tr = document.createElement("tr");
    for (const c of cols) tr.append(Object.assign(document.createElement("td"), { textContent: r[c] === null ? "NULL" : String(r[c]) }));
    return tr;
  });
  $("result").replaceChildren(head, ...body);
  return lines.length;
}

function offerQuery() {
  $("query-box").hidden = false;
  if ($("q").value) return;
  const first = JSON.parse(state.files["schema.json"]).tables[0]?.table;
  $("q").value = first ? `SELECT * FROM "${first}" ORDER BY block_number DESC LIMIT 20` : "SELECT 1";
}

function indexIt() {
  if (state.contracts.some((c) => c.start_block == null)) {
    status("Set a start block for every contract first: Sourcify had no deploy block for one.", true);
    return;
  }
  rpcLine.replaceChildren();
  worker?.terminate();
  worker = new Worker(new URL("./build-worker.js", import.meta.url), { type: "module" });
  let from = deployed();
  const window = old() && recent.radio.checked ? chain().recent : undefined;
  mount();
  sayPartial(null);
  say($("sealed"), "");
  $("result").replaceChildren();
  say($("qstatus"), "");
  $("index").disabled = true;
  say($("progress"), window ? `Finding the last ${window} blocks…` : `Backfilling from block ${from}…`);
  // A worker that fails to load says so only here, and would otherwise leave "Backfilling" up for good.
  const stopped = (why) => {
    worker?.terminate();
    worker = null;
    $("index").disabled = false;
    say($("progress"), `Stopped: ${why}`);
  };
  worker.onerror = (e) => {
    e.preventDefault();
    stopped(`the indexer failed: ${e.message || "its script failed to load, most likely a page and an engine from different deploys"}. Reload, or clear this site's cache.`);
  };
  worker.onmessageerror = () => stopped("a reply from the indexer could not be read. Reload the page.");
  worker.onmessage = ({ data: m }) => {
    if (m.type === "window") {
      from = m.from;
      // A contract younger than the window is covered whole.
      if (from > deployed()) sayPartial(from);
      say($("progress"), `Backfilling from block ${from}…`);
    } else if (m.type === "progress") {
      say($("progress"), `Sealed through ${m.through} of ${m.finalized}: ${m.logs} logs, ${m.segments} segments, ${(m.ms / 1000).toFixed(1)} s`);
    } else if (m.type === "waiting") {
      say($("progress"), `Waiting on a busy RPC (${m.reason}). ${m.from == null ? "It will ask again" : `It will resume from block ${m.from}`} on its own.`);
    } else if (m.type === "fallback") {
      say($("progress"), `Stopped: ${m.reason}. Nothing more can be sealed without it. Fetching from the first RPC alone…`);
    } else if (m.type === "alone") {
      $("index").disabled = false;
      $("index").textContent = "Index again";
      const agreed = m.from > from ? `Blocks ${from} to ${m.from - 1} were agreed by both RPCs and are queryable below. ` : "";
      const rows = m.through >= m.from ? `Blocks ${m.from} to ${m.through}${m.through < m.finalized ? ` of ${m.finalized}` : ""} come from ${m.host} alone: unsealed, unchecked and queryable below. ` : "";
      const failed = m.failed ? ` The first RPC then failed too: ${m.failed}.` : "";
      say($("progress"), `Stopped: ${m.reason}.${failed} ${m.logs} logs indexed. ${agreed}${rows}Replace the second RPC${m.failed ? ", check the first" : ""} and press Index again.`);
      offerQuery();
    } else if (m.type === "indexed") {
      $("index").disabled = false;
      $("index").textContent = "Index again";
      say($("progress"), `Indexed ${m.logs} logs from block ${from} to finalized block ${m.finalized}: ${m.segments} full segments (${(m.bytes / 1024).toFixed(0)} KiB)${m.tails ? ` and ${m.tails} tails, a table's newest rows sealed but still growing` : ""}, in ${(m.ms / 1000).toFixed(1)} s, ${m.mem_mib} MiB of wasm memory. Following the head.`);
      offerQuery();
    } else if (m.type === "rpc") {
      showRpcs(m.hosts);
    } else if (m.type === "sealed") {
      if (m.recovered) say($("sealed"), "");
      else say($("sealed"), m.error ? `Not sealing: ${m.error}. The head is still followed; sealing is tried again each minute.` : `Finality moved: sealed through block ${m.finalized} (${new Date().toLocaleTimeString()}), ${m.segments} full segments and ${m.tails} tails.`);
    } else if (m.type === "head") {
      const line = $("progress").textContent.replace(/ (Following the head|Head) .*$/, "");
      say($("progress"), m.error ? `${line} Head: ${m.error}` : `${line} Head ${m.head}, ${m.unsealed} unsealed rows on top.`);
    } else if (m.type === "rows") {
      const n = table(m.text);
      say($("qstatus"), m.more ? `the first ${n} rows in ${m.ms} ms: the answer stopped at ${ANSWER_MB} MB; narrow it with WHERE or LIMIT` : `${n} rows in ${m.ms} ms`);
    } else if (m.type === "error") {
      if (m.id) say($("qstatus"), explainRefusal(m.error));
      else {
        $("index").disabled = false;
        say($("progress"), `Stopped: ${m.error}`);
      }
    }
  };
  worker.postMessage({ type: "index", files: state.files, from, recent: window, span: chain().span, rpc: $("rpc").value.trim(), second: $("second").value.trim() });
}

$("index").onclick = indexIt;
$("query").onclick = () => {
  if (!worker) {
    say($("qstatus"), "Nothing to query yet: press Index it first.");
    return;
  }
  say($("qstatus"), "running…");
  worker.postMessage({ type: "query", id: ++qid, sql: $("q").value });
};
$("q").onkeydown = (e) => (e.metaKey || e.ctrlKey) && e.key === "Enter" && $("query").click();

// One nest is one chain: changing it starts again, with that chain's default RPCs.
for (const [name, c] of Object.entries(CHAINS)) $("chain").append(new Option(c.label, name));
$("chain").onchange = () => {
  worker?.terminate();
  worker = null;
  state.contracts = [];
  state.edited = {};
  state.head = undefined;
  recent.radio.checked = true;
  sayPartial(null);
  $("out").hidden = true;
  $("rpc").value = chain().rpc;
  $("second").value = chain().second;
  status(`${chain().label}. Paste an address.`);
};

// Every view planned against the nest's declared tables, with no data: the engine's own errors, as the
// visitor types, before anything is indexed or downloaded.
let checkTimer = null;
function checkViews() {
  clearTimeout(checkTimer);
  checkTimer = setTimeout(async () => {
    if (!state.files["schema.json"]) return;
    const nest = new w.Nest(async () => 0, async () => new Uint8Array(), "", JSON.stringify({ tables: {} }), state.files["schema.json"]);
    for (const [p, sql] of Object.entries(state.files).filter(([p]) => p.startsWith("views/") && p.endsWith(".sql")).sort()) nest.addViews(sql);
    const errors = [];
    for (const v of nest.views()) {
      try {
        await nest.query(`SELECT * FROM "${v}" LIMIT 0`);
      } catch (e) {
        errors.push(String(e.message ?? e).split("\n")[0]);
      }
    }
    const n = nest.views().length;
    $("view-check").classList.toggle("err", errors.length > 0);
    say($("view-check"), errors.length ? errors.join("\n") : n ? `${n} view${n === 1 ? "" : "s"}, all planned against this nest's tables.` : "No views declared yet: the starter is all comments.");
  }, 400);
}
