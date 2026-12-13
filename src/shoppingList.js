const COVER_DAYS = 14;   // buy enough for two weeks
const MIN_DAYS = 7;      // one good day of a new product says little about the next two weeks

/**
 * How many pieces to buy: what usually sells in two weeks, on top of the low-stock alert, less what is left.
 * Bundles are rounded up, so the last pieces can still be sold as a bundle.
 */
export function suggestOrder({ stock_qty, low_stock_threshold, pack_size }, soldQty, daysOnSale) {
  const perDay = soldQty / Math.max(MIN_DAYS, daysOnSale);
  // Rounding first keeps 14.000000000000002 from becoming 15.
  const needed = Math.max(1, low_stock_threshold + Math.ceil(Number((perDay * COVER_DAYS).toFixed(6))) - stock_qty);
  return pack_size ? Math.ceil(needed / pack_size) * pack_size : needed;
}
