# 0DTE GEX Map

A static, installable web app (PWA) that maps dealer **gamma exposure (GEX)** by strike for SPY, QQQ, SPX, IWM, NDX and a handful of big stocks: call wall, put wall, gamma flip, net GEX, ATM-straddle expected move, and an open-interest change scanner.

**Live app:** https://bryangilliland.github.io/gex-map/

**Add to Home Screen (iPhone/iPad):** open the link in Safari → Share → *Add to Home Screen*.

> **NFA / not financial advice.** Data is delayed (~15 min) and GEX is a model estimate. For education only.

## How it works (no server, no API keys, no cost)

- `index.html` is the whole UI (Chart.js is vendored as `chart.umd.js`). It computes GEX, walls, flip and expected move in the browser from per-strike snapshots.
- `scripts/build-data.mjs` downloads Cboe's free delayed option chains (`cdn.cboe.com/api/global/delayed_quotes`), trims them to compact per-ticker JSON and keeps a day-over-day open-interest baseline for the scanner.
- `.github/workflows/refresh-data.yml` runs that script every 10 minutes on weekdays and force-pushes the result as a single commit to the `data` branch (so `main` history never grows). The page reads `https://raw.githubusercontent.com/bryangilliland/gex-map/data/*.json`.
- `sw.js` caches only the app shell; market data is never cached by the service worker.

Change the ticker list in `tickers.json`. Only tickers in that list can be loaded in the app.

## Caveats

- Scheduled GitHub Actions are best-effort: runs can start late or be skipped, and GitHub pauses schedules in repos with no activity for 60 days (re-enable under the *Actions* tab). The app shows the snapshot age and warns when it is behind.
- Cboe open interest updates overnight; the OI-change scanner needs two trading days of snapshots before it shows changes.
- GEX assumes dealers are long calls / short puts, so treat the numbers as a guide, not a fact.

## Local use

```
node scripts/build-data.mjs data   # needs Node 20+
python3 -m http.server             # then open http://localhost:8000
```
(On localhost the app reads `./data/`; add `?remote` to read the live data branch.)
