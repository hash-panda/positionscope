import { ExchangeType, type Position } from '../../types/exchange';
import { BinanceDataError, type PositionField } from '../../utils/binance-diagnostics';
import { binanceUsdtBaseAsset } from '../../utils/binance-symbol';
import { numeric } from '../../utils/position-math';
import {
  normalizeBasePosition,
  optionalNonnegativeText,
  optionalNumberText,
  optionalPositiveText,
  sourceTimestamp,
  validatePrice,
  validateQuantity,
  validateUnrealizedPnl,
  type RecordData,
} from './shared';

function checked<T>(field: PositionField, read: () => T): T {
  try {
    return read();
  } catch {
    throw new BinanceDataError('BINANCE_INVALID_POSITION', field);
  }
}

export function binancePositionQuantity(p: RecordData): number {
  return checked('positionAmt', () => numeric(p?.positionAmt));
}

export function normalizeBinancePosition(p: RecordData, config: RecordData | undefined): Position {
  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    throw new BinanceDataError('BINANCE_INVALID_POSITION');
  }
  const baseAsset = binanceUsdtBaseAsset(p.symbol);
  if (!baseAsset || p.marginAsset !== 'USDT') {
    throw new BinanceDataError('BINANCE_UNSUPPORTED_INSTRUMENT');
  }

  const mode = config?.marginType;
  if (config !== undefined && (
    !config || typeof config !== 'object' || Array.isArray(config) || !['CROSSED', 'ISOLATED'].includes(mode)
  )) {
    throw new BinanceDataError('BINANCE_INVALID_CONFIG');
  }
  let leverage: string | null;
  try {
    leverage = optionalPositiveText(config?.leverage);
  } catch {
    throw new BinanceDataError('BINANCE_INVALID_CONFIG');
  }

  try {
    const quantity = binancePositionQuantity(p);
    const side = p.positionSide;
    if (!['BOTH', 'LONG', 'SHORT'].includes(side) ||
        (side === 'LONG' && quantity < 0) || (side === 'SHORT' && quantity > 0)) {
      throw new BinanceDataError('BINANCE_INVALID_POSITION', 'positionSide');
    }

    // Field diagnostics report price and PnL failures before a zero position.
    checked('markPrice', () => validatePrice(p.markPrice));
    checked('entryPrice', () => validatePrice(p.entryPrice));
    checked('unRealizedProfit', () => validateUnrealizedPnl(p.unRealizedProfit));
    checked('positionAmt', () => validateQuantity(quantity));

    const base = normalizeBasePosition(
      ExchangeType.BINANCE, p, quantity, p.markPrice, p.entryPrice, p.unRealizedProfit,
    );
    return {
      ...base,
      instrumentId: p.symbol,
      positionId: `${p.symbol}:${side}`,
      positionSide: side,
      baseAsset,
      settlementAsset: 'USDT',
      rawQuantity: String(p.positionAmt),
      rawQuantityUnit: 'base',
      marginType: mode === 'CROSSED' ? 'cross' : mode === 'ISOLATED' ? 'isolated' : 'unknown',
      leverage,
      isolatedMargin: mode === 'ISOLATED'
        ? checked('isolatedMargin', () => optionalNumberText(p.isolatedMargin)) : null,
      isolatedWallet: mode === 'ISOLATED'
        ? checked('isolatedWallet', () => optionalNumberText(p.isolatedWallet)) : null,
      liquidationPrice: checked('liquidationPrice', () => optionalPositiveText(p.liquidationPrice)),
      initialMargin: checked('positionInitialMargin', () => optionalNonnegativeText(p.positionInitialMargin)),
      maintenanceMargin: checked('maintMargin', () => optionalNonnegativeText(p.maintMargin)),
      marginCurrency: p.marginAsset,
      sourceUpdatedAt: checked('updateTime', () => sourceTimestamp(p.updateTime)),
    };
  } catch (error) {
    if (error instanceof BinanceDataError) throw error;
    throw new BinanceDataError('BINANCE_INVALID_POSITION');
  }
}
