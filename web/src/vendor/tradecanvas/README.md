# TradeCanvas indicators and drawing tools (vendored)

The indicator math and the drawing tools of [TradeCanvas](https://github.com/bonguynvan/tradecanvas),
MIT-licensed, copyright (c) 2026 TradeCanvas Contributors: see `LICENSE`
beside this file, which must stay with these files.

- Source: commit `f0cc2cd10dceb53dc97a8b1bb6535d65b631837f` (2026-12-09).
- `core/`: `packages/core/src`, only the files the built-in indicators need
  (`indicators/overlay`, `indicators/panel`, `indicators/candles` and the
  helpers they import). Unchanged.
- `core/drawings/`: the drawing tools (`drawings/tools`, all but its
  `index.ts`, which registers them with TradeCanvas's `DrawingManager`), the
  helpers they import (`DrawingBase`, `drawingLook`, `handles`,
  `screenAnchors`, `drawingState`, `drawingEditing`) and `DrawingCreator`
  (clicks, freehand, paths), with `indicators/palette.ts`. Unchanged.
- `commons/`: `packages/commons/src/types`, `utils`, `constants`, `i18n`,
  `icons` and `market/types.ts`, unchanged. `commons/index.ts` is ours: it
  exports those folders but market (upstream's exports its presets too).
- `@tradecanvas/commons` points at `commons/index.ts` (tsconfig.json paths).
- **In AlgoAlgo, one change to every file:** relative import paths are
  written without `.js` (`'./x.js'` → `'./x'`). TradeCanvas writes ESM paths
  with `.js` for `.ts` files; tsc and Vite map them, Turbopack (`next build`)
  doesn't, and Next's `extensionAlias` is webpack-only. Nothing else differs
  from the upstream files at the commit above. Without an open-tradingview
  checkout, copy those upstream folders here and run
  `node scripts/vendor-tc.mjs --rewrite-only`.

The chart uses the indicators through `src/lib/chart/tc.ts` (the adapter)
and `src/lib/chart/studies.ts`, the drawing tools through
`src/lib/chart/tcdraw.ts`. To update: update open-tradingview's copy, then
`node scripts/vendor-tc.mjs` (from web/) copies it here and redoes the
rewrite; then `npx tsc --noEmit`, `ADX_EXPORT=1 npx next build` and check the
chart.
