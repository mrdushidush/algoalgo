// A chart in full screen stays in full screen when the visitor switches
// markets from it (the bookmarks panel, the symbol search): the next page's
// chart opens full too. The browser's full screen is the whole document's,
// not the chart card's, so the move from one page to the next doesn't end it.

let until = 0;

/** Is a chart showing in full screen now? (PriceChart marks the document.) */
export const chartIsFull = () => typeof document !== "undefined" && document.documentElement.dataset.chartFull === "1";

/** About to open another market: if a chart is full, the next one opens full. */
export function carryFull() {
  if (chartIsFull()) until = Date.now() + 4000;
}

/** Should a chart opening now start in full screen? */
export const fullCarried = () => Date.now() < until;

export function dropCarry() {
  until = 0;
}
