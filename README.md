[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/bell1224/token-radar-hazard2/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/bell1224/token-radar-hazard2/reward.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

# Token Launch Radar (`ev-hazard-2`)

An offline, deterministic **Probability-Weighted 12-Month Token Launch Expected Value (EV) & Airdrop Farm Radar** built for the `token-radar-01` competition on make.fun.

`ev-hazard-2` keeps the valuation and ranking engine of `ev-hazard-1` exactly as it was — same classifier, same calibration, same hazard model, same 185 rows in the same order with the same implied values — and rebuilds the one layer that did not hold up under audit: **farmer economics**. In the previous version, a farm plan's step text, its gas figures, and its totals were produced by separate formulas that could quietly disagree (one row quoted $46.85 of step costs against a $33.35 displayed total), collateral markets were handed lending instructions, and rows whose only chain was Ethereum were priced into negative net EV by a weekly cadence nobody would actually run. This version fixes all three defects structurally, not cosmetically: gas is now a five-part ledger that is asserted to sum to the cent before the board is allowed to exist.

Starting solely from the sealed DefiLlama protocol snapshot (`758` protocols as of `2026-11-14`), `main.ts` classifies genuine pre-token protocols, calibrates a snapshot-native valuation curve, estimates each protocol's 12-month launch hazard and farmer-level net airdrop ROI, generates concrete 6-step farm plans whose every dollar figure traces back to one ledger, and renders an interactive zero-network web dashboard.

---

## Methodology

### 1. Who counts as pre-token

A missing ticker in DefiLlama's record is not proof that no token exists: the null-token set also contains centralized exchanges, wrapped and staked derivatives, canonical bridges, and sub-modules of protocols whose tokens already trade. The classifier (`classifyProtocol` in `lib/model.ts`) therefore works in three passes over all **758** snapshot protocols, using only deterministic rules over the snapshot's own fields — never a hardcoded list of names:

1. **Live-token separation (416 protocols).** Any protocol carrying a non-null `mcap_usd`, `gecko_id`, or `symbol` is a live-token benchmark. These rows calibrate the valuation curve and appear in the dashboard's Live Benchmarks tab, but they never enter the pre-token ranking.
2. **Watchlist guarantee (40 protocols).** Every entry of `snapshot.watchlist` is always ranked and tagged `watchlist` — 100% coverage, no exceptions.
3. **Derivative and sibling exclusion (157 protocols).** Of the remaining null-token protocols, a row is excluded when it matches any of: an excluded category (`CEX`, bridge categories, liquid staking/restaking, BTC wrappers); a versioned deployment name (`V2`, `v3`, `2.0`, …); a derivative product word (`wrapped`, `staked`, `bridge`, `lst`, `validator`, …); a major CEX name prefix; a wrapped/staked asset ticker pattern in slug or name; or a live-token sibling relationship (a multi-segment slug whose prefix, first token, or ticker matches a live-token protocol). Excluded rows stay inspectable in the dashboard's third tab with the rule that caught them.

The surviving universe is **185 pre-token protocols**: 40 watchlist, 17 independent protocols at or above the $50M TVL floor, and 128 early protocols below it.

### 2. What a launch would be worth

Category peer multiples (median MCap/TVL per category) proved too noisy to rank with, so conditional launch value is built from a single global power law instead. From the live non-CEX protocols with positive market cap and TVL, the outer 10% tails of the MCap/TVL ratio are trimmed (a robust middle-80% cohort, n = 97) and a log-log OLS fit gives the snapshot's own TVL elasticity:

$$\ln(\text{MCap}) = \ln(\alpha) + \beta \cdot \ln(\text{TVL}), \qquad \alpha = 110.643,\ \beta = 0.649$$

The fitted market cap is read as a circulating value at a standard 25% TGE float, then adjusted by two snapshot-native multipliers — excess 7-day TVL momentum relative to the snapshot-wide median (−8.11%), clamped to [−50%, +100%] and worth at most ±40%, and a multi-chain footprint term capped at 1.25×:

$$V_{\text{launch}} = \frac{\alpha \cdot \text{TVL}^{\beta}}{0.25} \times M_{\text{rel}} \times M_{\text{chain}}$$

### 3. Whether a launch happens within 12 months

Launch timing is non-monotonic: very young protocols are still building, protocols aged roughly 6–24 months sit in the historical TGE window, and multi-year tokenless protocols increasingly look tokenless by design. The hazard model encodes that shape with three signals — a log-normal age window peaking at 365 days (weight 45%, unknown listing dates scored at a neutral 0.45), a log-scaled TVL readiness term (35%), and the excess-momentum catalyst (20%) — combined and bounded:

$$P(\text{launch}_{12m}) = 0.12 + 0.68 \cdot (0.45\,S_{\text{age}} + 0.35\,S_{\text{tvl}} + 0.20\,S_{\text{mom}}) \in [0.12,\ 0.80]$$

The headline figure is the product of the two halves — probability times conditional value, floored at $1 and rounded to whole dollars:

$$\text{implied\_value\_usd} = \max(1,\ \text{round}(P(\text{launch}_{12m}) \times V_{\text{launch}}))$$

### 4. What farming it actually returns (the `ev-hazard-2` rebuild)

Each ranked row also answers the follow-up question — *is this worth my capital and gas?* — under one shared set of assumptions: a 6% expected airdrop pool, 25% of TVL treated as active farming TVL, a 4.5% APR opportunity cost on the recommended capital (tiered $200–$1,000 by TVL), and a 30–60 day hold on the protocol's cheapest chain.

$$\text{EV}_{\text{gross}} = 0.06 \times \text{implied\_value\_usd} \times \frac{C_{\text{farm}}}{0.25 \times \text{TVL}}, \qquad \text{EV}_{\text{net}} = \text{EV}_{\text{gross}} - \text{gas} - \text{opp.\ cost}$$

Three structural fixes distinguish this version:

- **One gas ledger, asserted to the cent.** Gas is decomposed into five named parts — funding/bridge, setup, secondary footprint, cadence touches, exit — each with a fixed per-chain price. The parts are *defined* to sum to `gas_cost_usd`, gas plus opportunity cost is defined to equal `total_cost_usd`, and every amount quoted inside the six farm-step texts is one of these ledger figures or a published total. `boardIssue()` re-checks both identities for all 185 rows and refuses to issue a board that violates them. The earlier version's step texts carried their own arithmetic and could contradict the totals they sat next to; that class of error is now impossible by construction.
- **Collateral markets are not lending markets.** The category router now matches collateral markets *before* the lending branch and gives them a deposit-only plan (supply into the collateral vault, hold the receipt, no borrow leg). Previously the flagship collateral-market row instructed farmers to borrow against their position — a strategy the market does not offer. Uncollateralized lending is deliberately *not* caught by this branch and keeps its borrow-based plan.
- **High-gas chains get a realistic cadence.** When a protocol's cheapest chain is Ethereum or Bitcoin, the plan no longer pretends a farmer will pay mainnet gas weekly: the cadence drops to one touch every 14 days and the recommended capital is floored at $500 so fixed gas is spread over a meaningful position. Implied value and rank are untouched by this — it changes only what farming costs. On this snapshot it cuts the count of negative-net-EV rows from 17 to 2 and lifts the worst modeled ROI from −10.7% to −0.15%.

The dashboard mirrors all of this: its client-side plan generator reads the same ledger fields, so the drawer a reader opens shows exactly the figures `board.json` carries, and its `recomputeImplied()` independently reproduces every row's implied value in the browser as a running parity check.
---

## Snapshot Results (`2026-11-14`)

| Rank | Protocol | Tier | TVL | 7d vs Mkt | Age | P(Launch 12m) | Cond. FDV | Implied EV | Farmer Net EV (ROI) |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| #1 | **Steakhouse Financial** | Watchlist | $2.75B | +5.9% | 1.5y | 72.3% | $726.8M | **$525.2M** | +$37.57 (+3.7%) |
| #2 | **Sentora Curator** | Above-Floor | $2.76B | +10.5% | 1.1y | 74.9% | $697.1M | **$522.4M** | +$37.26 (+3.7%) |
| #3 | **Gauntlet** | Watchlist | $1.58B | +13.8% | 1.5y | 72.0% | $529.6M | **$381.2M** | +$49.79 (+5.0%) |
| #4 | **Veda** | Watchlist | $1.56B | −0.2% | 1.7y | 67.3% | $496.4M | **$333.9M** | +$43.06 (+4.3%) |
| #5 | **USDD** | Watchlist | $1.06B | +5.3% | 1.7y | 67.4% | $360.6M | **$243.2M** | +$47.08 (+4.7%) |

Mega-TVL protocols dominate total launch EV, while smaller early protocols can offer far higher farmer ROI because the same 6% pool is divided by far less active TVL.

---

## Dashboard & Screenshots

| Main Board (`1-board.png`) | Protocol Detail Drawer (`2-detail.png`) | Watchlist Filtered View (`3-filtered.png`) |
| :---: | :---: | :---: |
| ![Board](screenshots/1-board.png) | ![Detail](screenshots/2-detail.png) | ![Filtered](screenshots/3-filtered.png) |

The board is sortable on every column and filterable by tier, category, chain, and three signal presets (P ≥ 60%, farm ROI ≥ 12%, beating the market). Every row opens a detail drawer with the full valuation and hazard decomposition, the farmer economics with the itemized gas ledger, and the 6-step farm plan.

---

## Offline Usage & Reproducibility

Requires **Node.js 22.18+** — standard library only, zero external packages, zero network calls. The run is deterministic: the same snapshot produces a byte-identical `board.json`.

```bash
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input /path/to/snapshot.json
```

Outputs in `out/`:

- `out/board.json` — all 185 ranked pre-token rows with model breakdowns, farmer economics, and 6-step farm plans
- `out/data.js` — the offline dataset loaded by the dashboard
- `out/dashboard/` — the static dashboard (kept under the 64 KB dossier source budget so the judge reads it whole)
- `out/screenshots/` — the three 1440×900 captures
- `out/dossier.json` — the canonical dossier built via `vendor/makefun-board.ts`

To view the dashboard straight from this repository, generate `data.js` once (above) and open `dashboard/index.html` in any browser.

---

<sub>Entered on [make.fun](https://make.fun/?ref=esat3szt&utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
