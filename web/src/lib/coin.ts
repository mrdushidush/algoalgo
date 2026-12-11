// A coin's own page. The site is a static export, so the page is one file
// (/coin) that reads the asset id from the query string.

export function coinHref(id: number): string {
  return `/coin?id=${id}`;
}

/** The id in a /coin?id=… query, or null if it isn't one. */
export function parseCoinId(raw: string | null): number | null {
  if (!raw || !/^\d{1,19}$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}
