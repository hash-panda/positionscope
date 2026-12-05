import type { ExchangeType, Position } from '../../types/exchange';
import { nonnegative, numeric, optionalNumber } from '../../utils/position-math';

export type RecordData = Record<string, any>;

export function validateQuantity(quantity: number): void {
  if (!Number.isFinite(quantity) || !quantity) {
    throw new Error('持仓数量或价格无效');
  }
}

export function validatePrice(value: unknown): void {
  if (numeric(value) <= 0) {
    throw new Error('持仓数量或价格无效');
  }
}

export function validateUnrealizedPnl(value: unknown): void {
  numeric(value, '未实现盈亏');
}

export function optionalNumberText(value: unknown): string | null {
  const number = optionalNumber(value);
  return number === null ? null : String(number);
}

export function optionalNonnegativeText(value: unknown): string | null {
  const number = nonnegative(value);
  return number === null ? null : String(number);
}

export function optionalPositiveText(value: unknown): string | null {
  const number = optionalNumber(value);
  return number !== null && number > 0 ? String(number) : null;
}

export function sourceTimestamp(value: unknown): number | null {
  const number = optionalNumber(value);
  return number !== null && number > 0 && Number.isSafeInteger(number) ? number : null;
}

export function normalizeBasePosition(
  exchange: ExchangeType,
  position: RecordData,
  quantity: number,
  markPrice: unknown,
  entryPrice: unknown,
  unrealizedPnl: unknown,
): Position {
  validateQuantity(quantity);
  validatePrice(markPrice);
  validatePrice(entryPrice);
  validateUnrealizedPnl(unrealizedPnl);

  return {
    exchange,
    symbol: position.symbol,
    positionAmt: String(quantity),
    markPrice: String(markPrice),
    entryPrice: String(entryPrice),
    unRealizedProfit: String(unrealizedPnl),
    marginType: 'unknown',
    isolatedMargin: null,
    leverage: null,
    fetchedAt: Date.now(),
    sourceUpdatedAt: null,
    priceSource: 'exchange_mark',
  };
}
