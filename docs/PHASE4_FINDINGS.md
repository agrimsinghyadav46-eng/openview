# Phase 4 findings

Browser E2E (`npm run test:e2e:browser`) runs 10 flows in 4 projects: Noir Carbon Dark and Swiss Alabaster Light at 1440x900 and 1280x800. It runs against the production build (`npm run build`) on port 3101 with an in-memory database. Every test asserts zero console errors, zero page errors, no horizontal overflow and WCAG AA text contrast on the panels it opens.

## Defects fixed in `src/` and `shared/`

| # | Defect | Fix |
|---|--------|-----|
| 1 | `--tv-text-muted` below 4.5:1 on dark panels (4.0:1) and on light hover fills | Dark `#8b8b96`, light `#62626c` |
| 2 | White text on solid accent, bull and bear fills (2.2 to 3.8:1 in dark and light) | New tokens `--tv-on-accent`, `--tv-on-bull`, `--tv-on-bear`; replaced every `text-white` on those fills |
| 3 | D7 chrome colors: hard-coded `#089981`, `#f23645`, `#2962ff`, `#787b86` and `#f59e0b` in buttons and badges | Replaced with `--tv-bull`, `--tv-bear`, `--tv-accent`, `--tv-text-muted` and new `--tv-warn` |
| 4 | Light theme bull, bear, accent and warning text too pale on white and on tinted fills | Light `--tv-bull #046c4e`, `--tv-bear #b01a1a`, `--tv-accent #1d4ed8`, `--tv-warn #86400a` |
| 5 | Legend SELL/BUY labels at 75% opacity (3.4:1) | Opacity removed |
| 6 | Legend feed badge and values used pale palettes on a light canvas | Darker light-canvas palette (`ChartLegend.tsx`) |
| 7 | Indicator value text in the raw series color (4.1:1 on dark) | Mixed 50% with `--tv-text-primary` |
| 8 | Pre-draw floating drawing toolbar covered the OHLC legend and the Indicators button at 1280 wide | Default position moved to `top: 176px` |
| 9 | Heatmap tile text (light theme) 3.6 to 4.2:1 on strong red, green and amber tiles; unavailable tiles 2.3:1 | New palette values in `shared/heatmapAnalytics.ts` |

## Not changed, for the record

- Hover and focus-only states and canvas pixels (candles, drawings) are not part of the text-contrast check.
- The offline banner can appear for a moment when the server is cold (first `/healthz` probe fails under startup load). It clears by itself. Not changed.
- No defects were found in `server/market`, `riskEngine`, `executionService` or `reconciliation` by these flows.
