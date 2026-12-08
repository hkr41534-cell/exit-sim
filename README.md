# Exit Simulator

**How much of a token can you actually get out, and what does getting out cost?**

Every DEX pool is a constant-product AMM, so the price you get depends on the size you sell — not
on the quoted price. A token can trade at a perfectly fine price and still be impossible to exit.
This tool models the exit.

```bash
node exit.mjs --token DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263 --size 10000
node exit.mjs --fixture fixtures/pools-sample.json --size 5000   # offline demo
node exit.mjs --token <mint> --size 25000 --json
```

Node 20+. No dependencies, no build step.

## What it answers

- **What do I actually receive?** Selling `S` USD into a pool of depth `L` returns `L·S/(L+2S)`.
  A $5,000 sell into a $15,000 pool gives back $2,500 — half the position, gone.
- **Is splitting worth it?** Routing across pools, proportional to depth, equalises marginal impact
  and is the minimum-cost allocation for this model. The tool reports both the single-pool and split
  outcomes side by side.
- **How big can I be?** The largest position that stays under a 1% / 2% / 5% cost, per pool and
  across the whole book.
- **Where does it go?** The routing table names the DEX and pool for each leg.

## Sample run (offline fixture)

```
Levent - exit simulation for $5.0K
price 0.0000678 | 19 pools | depth $40.2K | deepest $14.9K on pumpswap

single pool      receive $2.5K  cost 50.48%  ($2.5K lost)
split across     receive $4.0K  cost 19.92%  ($1.0K lost)

largest position under a given cost:
   1.00%  single pool        $75   all pools       $203
   2.00%  single pool       $152   all pools       $410
   5.00%  single pool       $391   all pools      $1.1K
```

That is the point of the tool: a token with $40K of total depth cannot absorb a $5K exit without
giving up a fifth of it. The quoted price never tells you that.

## The model

For a constant-product pool with `L` USD of liquidity (both sides), selling `S` USD worth of the base
token returns:

```
receive(S, L) = L·S / (L + 2S)
slippage(S,L) = 2S / (L + 2S)
```

Inverting gives the largest size under cost `p`: `S = pL / (2(1-p))`.

Splitting: allocating `S_i ∝ L_i` equalises the marginal price impact of every pool, which is the
minimum-loss allocation under this model. The tool uses that allocation, and shows the per-pool legs.

## Honest limits

- Constant product only. Concentrated-liquidity pools (Orca Whirlpool, Raydium CLMM) have non-linear
  depth around the current tick, so this model is **conservative** for them at small sizes and wrong
  at large ones.
- Fee tiers are not modelled; add 0.25–1% for the DEX fee depending on venue.
- Reserves are a snapshot. Depth moves.
- It answers "what does the book say right now", not "what will I get".

## Files

```
exit.mjs                     fetch + model + render, single file
fixtures/pools-sample.json   a frozen GeckoTerminal response so the demo runs offline
out/exit.html                the report
out/exit.md                  same, as Markdown
out/exit.json                full model output
```
