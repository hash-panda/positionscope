import { ExchangeType, type Position } from '../../types/exchange';
import { numeric } from '../../utils/position-math';
import {
  normalizeBasePosition,
  optionalNonnegativeText,
  optionalPositiveText,
  sourceTimestamp,
  type RecordData,
} from './shared';

export function bybitMode(info: RecordData): Position['marginType'] {
  if (![3, 4, 5, 6].includes(info.unifiedMarginStatus)) {
    throw new Error('Bybit当前只支持已确认的UNIFIED账户');
  }
  const modes: Record<string, Position['marginType']> = {
    REGULAR_MARGIN: 'cross',
    ISOLATED_MARGIN: 'isolated',
    PORTFOLIO_MARGIN: 'portfolio',
  };
  if (!modes[info.marginMode]) {
    throw new Error('Bybit账户保证金模式未知');
  }
  return modes[info.marginMode];
}

export function normalizeBybitPosition(p: RecordData, mode: Position['marginType']): Position {
  const match = typeof p.symbol === 'string' && p.symbol.match(/^([A-Z0-9]{1,40})USDT$/);
  if (!match || ![0, 1, 2].includes(p.positionIdx) || !['Buy', 'Sell'].includes(p.side) || numeric(p.size) <= 0) {
    throw new Error('Bybit持仓单位或方向无效');
  }

  const quantity = numeric(p.size) * (p.side === 'Sell' ? -1 : 1);
  const base = normalizeBasePosition(ExchangeType.BYBIT, p, quantity, p.markPrice, p.avgPrice, p.unrealisedPnl);
  const portfolio = mode === 'portfolio';
  return {
    ...base,
    instrumentId: p.symbol,
    positionId: `${p.symbol}:${p.positionIdx}`,
    positionSide: p.side,
    baseAsset: match[1],
    settlementAsset: 'USDT',
    rawQuantity: String(p.size),
    rawQuantityUnit: 'base',
    marginType: mode,
    leverage: portfolio ? null : optionalPositiveText(p.leverage),
    liquidationPrice: portfolio ? null : optionalPositiveText(p.liqPrice),
    initialMargin: portfolio ? null : optionalNonnegativeText(p.positionIM),
    maintenanceMargin: portfolio ? null : optionalNonnegativeText(p.positionMM),
    marginCurrency: 'USDT',
    sourceUpdatedAt: sourceTimestamp(p.updatedTime),
  };
}
