[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/canbejo/token-launch-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/canbejo/token-launch-radar/reward.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Built for [make.fun](https://make.fun/bounty/token-radar-01).

# PRE-TOKEN PULSE — Launch Window Radar

An original, deterministic pre-token protocol screening board and interactive dark-radar dashboard built with zero external dependencies (Node 22+ standard library only, offline static dashboard).

> **Disclaimer:** Every protocol ranked on this board currently **records no token** in the DefiLlama snapshot (`gecko_id` and `symbol` are both `null`). Recording no token does not mean a protocol will launch a token or distribute an airdrop. All implied valuations and participation plans are analytical models with explicit risk caps — not financial advice.

## Cohort Selection

From the frozen DefiLlama snapshot (`758` protocols >= `$5M` TVL, `as_of` `2026-11-14`, `$50M` watchlist floor):

1. **Watchlist (`40` rows):** All 40 snapshot watchlist slugs are included verbatim and tagged `Watchlist`.
2. **Early radar (`120` rows):** Best additional protocols below the `$50M` floor that record no token (`gecko_id === null && symbol === null`), mirroring the watchlist exclusions: excluding `Bridge`, `Canonical Bridge`, `Cross Chain Bridge`, `Liquid Staking`, `Liquid Restaking`, `Restaked BTC`, and `CEX` categories, version-suffixed names (`V2`, `2.0`, etc.), names containing whole-word `wrapped`, `staked`, or `staking`, and exchange-prefixed names (`Binance`, `Coinbase`, `Bybit`, `Kraken`, `Bitget`, `OKX`, `Bitfinex`, `Gemini`).
3. **Total board:** `160` ranked pre-token protocols. Already-trading protocols are excluded from the board and used strictly as valuation peers.

## Data-Derived Implied Value Model

Every number in the model is computed deterministically from the snapshot:

```text
Implied Value (USD) = round(TVL × Category Peer Multiple × Growth Factor × Age Factor × Breadth Factor)
```

- **Category Peer Multiple:** `median(mcap_usd / tvl_usd)` across token-bearing protocols (`gecko_id !== null || symbol !== null`, `mcap_usd > 0`, `tvl_usd > 0`) in the same category when at least `3` priced peers exist (preventing single-outlier distortion). Categories with fewer than `3` priced peers fall back to the snapshot global median (`0.2138×` across `128` priced peers). Clipped to `[0.05×, 1.25×]`.
- **Growth Factor (`0.80×` – `1.30×`):** Derived from `change_7d` clipped to `[-40%, +60%]` via `1 + clipped / 200`; `null` is treated as neutral `1.00×`.
- **Age Factor (`0.95×` – `1.25×`):** Derived from days elapsed between `listed_at` and snapshot `as_of`, scaling linearly up to a `1,095`-day (`3`-year) cap (`0.95 + 0.30 × min(days / 1095, 1)`); `null` is neutral `1.00×`. Longer operation while recording no token receives a modest maturity premium.
- **Breadth Factor (`1.00×` – `1.20×`):** Derived from chain count via `clamp(1 + 0.05 × log2(chains), 1.00, 1.20)`.
- **Sensitivity Band (`implied_low_usd` / `implied_high_usd`):** Whole-dollar band varying the peer multiple by `-30% / +40%` (`0.70×` / `1.40×`) while holding TVL and growth/age/breadth factors fixed.
- **Confidence Label (`High` / `Medium` / `Low`):** Derived from peer basis — `High` when using a same-category peer median with `>= 7` priced peers, `Medium` with `3–6` priced category peers, and `Low` when falling back to the global median (`< 3` category peers).
- **Ranking & Monotonicity:** Sorted deterministically by `(implied_value_usd DESC, tvl_usd DESC, slug ASC)` with contiguous ranks `1..N` and enforced non-increasing whole-dollar `implied_value_usd`.
- **Signal Score (`0–100`):** Independent readiness score combining log-scaled TVL (`0–35`), clipped 7d momentum (`0–25`), operating age (`4–20`), and multi-chain breadth (`4–20`).

## Participation Plans

Each row carries `5` concrete, category-aware steps (`Risk Curators`, `Lending/CDP`, `DEXs`, `Derivatives/Basis`, `Vaults/Yield`, `RWA/Stablecoin`, `Chain/Payments/BTC`, and fallback) parameterized by protocol name, active chains, and TVL-tier sizing. Every plan states position size bands, cadence/horizon (`6–14 weeks`), gas/fee budget, portfolio exposure cap (`1.0%–3.0%`), a 7-day TVL drawdown exit rule (`25%–30%`), and a strict no-leverage rule.

## Run

Requires Node 22+ (no `npm install`, no build step):

```bash
MAKEFUN_OUTPUT_DIR=/tmp/out-radar node main.ts --input /path/to/snapshot.json
```

Outputs written to `MAKEFUN_OUTPUT_DIR` (or `--output <dir>`, default `/output`):
- `board.json` — deterministic ranked board (`{ rows: [...] }`)
- `data.js` — `window.RADAR = {...}` payload loaded by `dashboard/index.html` via `../data.js`
- `dashboard/` — self-contained offline dashboard (`index.html`, `app.css`, `app.js`)
- `screenshots/` — copied when present in the entry directory
- `dossier.json` — emitted via `vendor/makefun-board.ts` (`text_max_bytes: 65536`) when PNG/JPEG screenshots are present

### Deterministic Screenshot Views (`1280×800`)

- `dashboard/index.html?shot=board` — default full radar board with Top-3 spotlight cards and ranked table
- `dashboard/index.html?shot=detail` — detail inspector open on rank `#1` showing math breakdown, factor gauges, 5-step checklist, and risk cap
- `dashboard/index.html?shot=filtered` — filtered view (`Watchlist` + `RWA`) with active filter banner and matched aggregates

## License

MIT — see [LICENSE](LICENSE).
