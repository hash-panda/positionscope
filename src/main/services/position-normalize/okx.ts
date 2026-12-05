import { ExchangeType, type Position } from '../../types/exchange';
import { numeric } from '../../utils/position-math';
import {
  normalizeBasePosition,
  optionalNonnegativeText,
  optionalPositiveText,
  sourceTimestamp,
  type RecordData,
} from './shared';

export function normalizeOKXPosition(p: RecordData, instrument: RecordData | undefined): Position {
  if (!instrument || instrument.ctType !== 'linear' || instrument.settleCcy !== 'USDT' ||
      typeof instrument.ctValCcy !== 'string' || !/^[A-Z0-9]{1,40}$/.test(instrument.ctValCcy) ||
      numeric(instrument.ctVal) <= 0) {
    throw new Error('OKX合约规格缺失或不属于已支持的USDT线性合约');
  }
  if (!['long', 'short', 'net'].includes(p.posSide) || !['cross', 'isolated'].includes(p.mgnMode)) {
    throw new Error('OKX持仓方向或保证金模式未知');
  }

  const raw = numeric(p.pos);
  const contracts = p.posSide === 'short' ? -Math.abs(raw) : p.posSide === 'long' ? Math.abs(raw) : raw;
  const quantity = contracts * numeric(instrument.ctVal);
  const base = normalizeBasePosition(
    ExchangeType.OKX, { symbol: `${instrument.ctValCcy}USDT` }, quantity, p.markPx, p.avgPx, p.upl,
  );
  return {
    ...base,
    instrumentId: p.instId,
    positionId: String(p.posId || `${p.instId}:${p.posSide}:${p.mgnMode}`),
    positionSide: p.posSide,
    baseAsset: instrument.ctValCcy,
    settlementAsset: 'USDT',
    rawQuantity: String(contracts),
    rawQuantityUnit: 'contracts',
    marginType: p.mgnMode,
    leverage: optionalPositiveText(p.lever),
    isolatedMargin: p.mgnMode === 'isolated' ? optionalNonnegativeText(p.margin) : null,
    liquidationPrice: optionalPositiveText(p.liqPx),
    initialMargin: optionalNonnegativeText(p.imr),
    maintenanceMargin: optionalNonnegativeText(p.mmr),
    marginCurrency: p.ccy || 'USDT',
    sourceUpdatedAt: sourceTimestamp(p.uTime),
  };
}
