import { SCALE, decimal as d, format as f } from './decimal';
import { isBinanceUsdtPerpetualSymbol } from '../../utils/binance-symbol';

interface Fill { id: string; quantity: string; quoteAt: number; effect?: 'open' | 'reduce' }
interface Settlement {
  symbol: string; time: number; rate: string; markPrice: string;
  source: '/fapi/v1/fundingRate';
}
/** One settled funding observation for one fixed-direction partial position.
 * No reversal, coverage completeness, account margins or production ledger writes.
 */
export function estimatePartialFunding(symbol: string, long: boolean, fills: readonly Fill[], row: Settlement, asOf: number) {
  if (!isBinanceUsdtPerpetualSymbol(symbol) || typeof long !== 'boolean' || row.symbol !== symbol ||
      row.source !== '/fapi/v1/fundingRate' || !Number.isSafeInteger(row.time) || row.time < 0 ||
      !Number.isSafeInteger(asOf) || asOf < row.time) {
    throw Error('Invalid partial funding evidence');
  }
  const rate = d(row.rate), mark = d(row.markPrice);
  if (rate < -SCALE || rate > SCALE || mark <= 0n) throw Error('Invalid partial funding evidence');
  const seen = new Map<string, { quantity: bigint; at: number; effect: 'open' | 'reduce' }>();
  for (const fill of fills) {
    const amount = d(fill.quantity);
    const effect = fill.effect === undefined ? 'open' : fill.effect;
    if (!/^[a-zA-Z0-9_/-]{1,161}$/.test(fill.id) || amount <= 0n ||
        !Number.isSafeInteger(fill.quoteAt) || fill.quoteAt < 0 || fill.quoteAt > asOf ||
        !['open', 'reduce'].includes(effect)) throw Error('Invalid partial funding fill');
    const prior = seen.get(fill.id);
    if (prior) {
      if (prior.quantity !== amount || prior.at !== fill.quoteAt || prior.effect !== effect) throw Error('Conflicting partial funding fill');
      continue;
    }
    seen.set(fill.id, { quantity: amount, at: fill.quoteAt, effect });
  }
  const flows = [...seen.values()].sort((a, b) => a.at - b.at);
  if (flows.some(fill => fill.at === row.time)) return { quantity: null, funding: null, status: 'ambiguous-at-settlement' as const };
  if (flows.some((fill, i) => i > 0 && fill.at === flows[i - 1].at && fill.effect !== flows[i - 1].effect)) {
    return { quantity: null, funding: null, status: 'ambiguous-position-order' as const };
  }
  let quantity = 0n, position = 0n;
  for (const fill of flows) {
    position += fill.effect === 'open' ? fill.quantity : -fill.quantity;
    if (position < 0n) throw Error('Partial funding exit exceeds position');
    if (fill.at < row.time) quantity = position;
  }
  // Round once: debits away from zero, credits toward zero. No subunit credit.
  const raw = quantity * mark * rate * (long ? -1n : 1n), divisor = SCALE * SCALE;
  const funding = raw < 0n ? -((-raw + divisor - 1n) / divisor) : raw / divisor;
  return { quantity: f(quantity), funding: f(funding), status: 'estimated' as const };
}
