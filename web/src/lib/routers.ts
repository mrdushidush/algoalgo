// Routers that make swaps for their users as inner txns, by app id (each
// from its maker's own SDK). The server keeps the same list
// (adx/market/names.py ROUTERS) to name their accounts.
export const ROUTERS: Record<number, string> = {
  3687031461: "HogSwap", // LiquiHog's HogSwap v3
};

/** " · via HogSwap" for a known router, " · router" for any other app. */
export function viaText(via: number): string {
  const name = ROUTERS[via];
  return name ? ` · via ${name}` : " · router";
}
