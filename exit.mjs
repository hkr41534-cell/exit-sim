#!/usr/bin/env node
// Exit Simulator - "how much of this token can you actually get out?"
//
// Every pool is a constant-product AMM, so the price you get depends on the size you
// sell, not on the quoted price. This tool models that: given a token and a position
// size, it computes the slippage per pool, the blended result of splitting the order,
// and the largest position that still fits under a 1% / 2% / 5% loss.
//
//   node exit.mjs --token DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263 --size 10000
//   node exit.mjs --fixture fixtures/pools-sample.json --size 5000
//   node exit.mjs --token <mint> --size 25000 --json
//
// Data: GeckoTerminal pools (reserves per DEX pool) for Solana.

import fs from "node:fs";
import path from "node:path";

const GT = "https://api.geckoterminal.com/api/v2";
const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
};

const token = arg("--token", "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263");
const size = Number(arg("--size", "10000"));
const fixture = arg("--fixture", null);
const asJson = argv.includes("--json");

/** Constant-product output for selling `s` USD into a pool holding `L` USD of liquidity. */
function receive(s, L) {
  if (L <= 0) return 0;
  return (L * s) / (L + 2 * s);
}
/** Slippage fraction for that trade. */
function slippage(s, L) {
  return L <= 0 ? 1 : (2 * s) / (L + 2 * s);
}
/** Largest s such that slippage(s) <= p. */
function maxSizeForSlippage(p, L) {
  // 2s/(L+2s) = p  ->  s = pL / (2(1-p))
  return (p * L) / (2 * (1 - p));
}

async function loadPools() {
  if (fixture) {
    const raw = JSON.parse(fs.readFileSync(fixture, "utf8"));
    return { pools: normalise(raw), source: `fixture ${path.basename(fixture)}` };
  }
  const url = `${GT}/networks/solana/tokens/${token}/pools?page=1&sort=h24_volume_usd_desc`;
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`GeckoTerminal ${res.status}`);
  const j = await res.json();
  return { pools: normalise(j), source: url };
}

function normalise(j) {
  return (j?.data || [])
    .map((p) => {
      const a = p.attributes || {};
      return {
        name: a.name,
        dex: a.dex_id || p.relationships?.dex?.data?.id || "unknown",
        address: a.address,
        reserveUsd: Number(a.reserve_in_usd ?? 0),
        volume24hUsd: Number(a.volume_usd?.h24 ?? 0),
        priceUsd: Number(a.base_token_price_usd ?? 0),
        baseSymbol: String(a.name || "").split(" / ")[0],
      };
    })
    .filter((p) => p.reserveUsd > 0)
    .sort((a, b) => b.reserveUsd - a.reserveUsd);
}

/**
 * Optimal split: allocating proportionally to pool depth equalises the marginal
 * price impact across pools, which is the minimum-cost routing for this model.
 * (Setting d/ds of each pool's loss equal gives s_i proportional to L_i.)
 */
function simulateSplit(pools, total) {
  const depth = pools.reduce((a, p) => a + p.reserveUsd, 0);
  if (depth <= 0) return { legs: [], received: 0, remaining: total, blendedSlip: 1 };
  const legs = pools
    .map((p) => {
      const size = (total * p.reserveUsd) / depth;
      return { pool: p, size, received: receive(size, p.reserveUsd), slip: slippage(size, p.reserveUsd) };
    })
    .filter((l) => l.size > 1)
    .sort((a, b) => b.size - a.size);
  const received = legs.reduce((a, l) => a + l.received, 0);
  return { legs, received, remaining: 0, blendedSlip: total > 0 ? 1 - received / total : 0 };
}

function money(n) {
  if (n >= 1e6) return "$" + (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return "$" + (n / 1e3).toFixed(1) + "K";
  return "$" + n.toFixed(0);
}
const pct = (x) => (x * 100).toFixed(2) + "%";
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

async function main() {
  const { pools, source } = await loadPools();
  if (!pools.length) {
    console.error("no pools with liquidity found");
    process.exit(1);
  }
  const total = pools.reduce((a, p) => a + p.reserveUsd, 0);
  const single = simulateSplit([pools[0]], size);
  const split = simulateSplit(pools, size);

  const caps = [0.01, 0.02, 0.05].map((p) => ({
    p,
    single: maxSizeForSlippage(p, pools[0].reserveUsd),
    all: pools.reduce((a, x) => a + maxSizeForSlippage(p, x.reserveUsd), 0),
  }));

  const report = {
    generatedAt: new Date().toISOString(),
    token,
    source,
    size,
    pools: pools.slice(0, 10),
    totals: {
      pools: pools.length,
      depth: total,
      deepest: pools[0].reserveUsd,
      deepestDex: pools[0].dex,
      symbol: pools[0].baseSymbol,
      price: pools[0].priceUsd,
    },
    single: { received: single.received, slip: single.blendedSlip, loss: size - single.received },
    split: {
      received: split.received,
      slip: split.blendedSlip,
      loss: size - split.received,
      legs: split.legs.map((l) => ({ dex: l.pool.dex, pool: l.pool.name, size: l.size, slip: l.slip })),
      unfilled: split.remaining,
    },
    caps,
    verdict: (() => {
      const s = split.blendedSlip;
      if (s < 0.005) return { band: "fine", text: "Size is small relative to the book. Exit is cheap." };
      if (s < 0.02) return { band: "ok", text: "Noticeable but manageable cost. Split the order." };
      if (s < 0.05) return { band: "warn", text: "Expensive. Over 2% of the position goes to price impact." };
      return { band: "bad", text: "You cannot exit this size without moving the market hard." };
    })(),
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`\n${report.totals.symbol} - exit simulation for ${money(size)}`);
  console.log(`price ${report.totals.price} | ${report.totals.pools} pools | depth ${money(total)} | deepest ${money(pools[0].reserveUsd)} on ${pools[0].dex}\n`);
  console.log(`single pool      receive ${money(report.single.received)}  cost ${pct(report.single.slip)}  (${money(report.single.loss)} lost)`);
  console.log(`split across     receive ${money(report.split.received)}  cost ${pct(report.split.slip)}  (${money(report.split.loss)} lost)`);
  if (report.split.unfilled > 1) console.log(`                 ${money(report.split.unfilled)} could not be filled - the book is not deep enough`);
  console.log(`\n${report.verdict.text}\n`);
  for (const l of report.split.legs) console.log(`  ${money(l.size).padStart(8)} via ${l.dex.padEnd(16)} ${pct(l.slip).padStart(7)}`);
  console.log(`\nlargest position under a given cost:`);
  for (const c of caps) console.log(`  ${pct(c.p).padStart(7)}  single pool ${money(c.single).padStart(10)}   all pools ${money(c.all).padStart(10)}`);

  fs.mkdirSync("out", { recursive: true });
  fs.writeFileSync("out/exit.json", JSON.stringify(report, null, 2));
  fs.writeFileSync("out/exit.html", renderHtml(report));
  fs.writeFileSync("out/exit.md", renderMd(report));
  console.log(`\nwritten: out/exit.html  out/exit.md  out/exit.json`);
}

function renderMd(r) {
  const L = [
    `# ${r.totals.symbol} - exit simulation for ${money(r.size)}`,
    "",
    `depth ${money(r.totals.depth)} across ${r.totals.pools} pools · deepest ${money(r.totals.deepest)} on ${r.totals.deepestDex}`,
    "",
    "| | receive | cost |",
    "|---|---|---|",
    `| single pool | ${money(r.single.received)} | ${pct(r.single.slip)} |`,
    `| split | ${money(r.split.received)} | ${pct(r.split.slip)} |`,
    "",
    `**${r.verdict.text}**`,
    "",
    "## Largest position under a given cost",
    "",
    "| cost | single pool | all pools |",
    "|---|---|---|",
    ...r.caps.map((c) => `| ${pct(c.p)} | ${money(c.single)} | ${money(c.all)} |`),
  ];
  return L.join("\n");
}

function renderHtml(r) {
  const band = { fine: "#0f7b3f", ok: "#7a5c00", warn: "#a35400", bad: "#a01b1b" }[r.verdict.band];
  const legs = r.split.legs
    .map((l) => `<tr><td>${esc(l.dex)}</td><td>${esc(l.pool)}</td><td class="n">${money(l.size)}</td><td class="n">${pct(l.slip)}</td></tr>`)
    .join("");
  const caps = r.caps
    .map((c) => `<tr><td>${pct(c.p)}</td><td class="n">${money(c.single)}</td><td class="n">${money(c.all)}</td></tr>`)
    .join("");
  const pools = r.pools
    .map((p) => `<tr><td>${esc(p.dex)}</td><td>${esc(p.name)}</td><td class="n">${money(p.reserveUsd)}</td><td class="n">${money(p.volume24hUsd)}</td></tr>`)
    .join("");

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${esc(r.totals.symbol)} - exit simulation</title>
<style>
 *{box-sizing:border-box}
 body{margin:0;background:#fbfcfd;color:#101418;font:15px/1.6 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,Arial}
 .wrap{max-width:900px;margin:0 auto;padding:44px 24px 80px}
 h1{font-size:30px;margin:0 0 6px;letter-spacing:-.02em}
 .sub{color:#5b6570;font-size:13px;margin-bottom:26px}
 .kpi{display:flex;gap:14px;flex-wrap:wrap;margin-bottom:26px}
 .k{flex:1 1 150px;background:#fff;border:1px solid #e3e7ec;border-radius:10px;padding:14px 16px}
 .k b{display:block;font-size:24px;letter-spacing:-.02em}
 .k span{color:#5b6570;font-size:11px;text-transform:uppercase;letter-spacing:.07em}
 .verdict{background:${band}0d;border:1px solid ${band}33;color:${band};border-radius:8px;padding:12px 16px;font-weight:600;margin-bottom:26px}
 .two{display:flex;gap:14px;flex-wrap:wrap;margin-bottom:26px}
 .card{flex:1 1 260px;background:#fff;border:1px solid #e3e7ec;border-radius:10px;padding:16px}
 .card h3{margin:0 0 8px;font-size:12px;text-transform:uppercase;letter-spacing:.07em;color:#5b6570}
 .card .big{font-size:26px;font-weight:700;letter-spacing:-.02em}
 .card .small{color:#5b6570;font-size:13px}
 table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e3e7ec;border-radius:10px;overflow:hidden;margin-bottom:26px}
 th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.07em;color:#5b6570;padding:10px 12px;border-bottom:1px solid #e3e7ec;background:#f7f9fb}
 td{padding:10px 12px;border-bottom:1px solid #f0f3f6}
 tr:last-child td{border-bottom:0}
 td.n{font-variant-numeric:tabular-nums;font-weight:600}
 h2{font-size:13px;text-transform:uppercase;letter-spacing:.07em;color:#5b6570;margin:26px 0 10px}
 footer{margin-top:34px;color:#5b6570;font-size:12px}
</style></head><body><div class="wrap">
 <h1>${esc(r.totals.symbol)} - exit simulation</h1>
 <div class="sub">Selling ${money(r.size)} into ${r.totals.pools} pools. Generated ${esc(r.generatedAt)}.</div>
 <div class="kpi">
  <div class="k"><b>${money(r.totals.depth)}</b><span>total depth</span></div>
  <div class="k"><b>${money(r.totals.deepest)}</b><span>deepest pool (${esc(r.totals.deepestDex)})</span></div>
  <div class="k"><b>${pct(r.split.slip)}</b><span>cost when split</span></div>
  <div class="k"><b>${money(r.split.loss)}</b><span>value lost to impact</span></div>
 </div>
 <div class="verdict">${esc(r.verdict.text)}</div>
 <div class="two">
  <div class="card"><h3>One pool</h3><div class="big">${money(r.single.received)}</div><div class="small">${pct(r.single.slip)} cost - you sell into the deepest pool only</div></div>
  <div class="card"><h3>Split order</h3><div class="big">${money(r.split.received)}</div><div class="small">${pct(r.split.slip)} cost - routed across ${r.split.legs.length} pool(s)</div></div>
 </div>
 <h2>Routing</h2>
 <table><thead><tr><th>DEX</th><th>Pool</th><th>Size</th><th>Cost</th></tr></thead><tbody>${legs}</tbody></table>
 <h2>Largest position under a given cost</h2>
 <table><thead><tr><th>Cost</th><th>Single pool</th><th>All pools</th></tr></thead><tbody>${caps}</tbody></table>
 <h2>Pools</h2>
 <table><thead><tr><th>DEX</th><th>Pool</th><th>Depth</th><th>24h volume</th></tr></thead><tbody>${pools}</tbody></table>
 <footer>Constant-product model: selling s into a pool of depth L returns L*s/(L+2s). Data from GeckoTerminal pool reserves. Not financial advice.</footer>
</div></body></html>`;
}

main().catch((e) => {
  console.error("failed:", e.message);
  process.exit(1);
});
