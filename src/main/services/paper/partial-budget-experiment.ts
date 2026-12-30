import { decimal as d, format as f, SCALE, ceilPositive } from './decimal';
import type { PaperPolicy } from '../../types/paper';
import { validatePolicy } from './engine';
import { isBinanceUsdtPerpetualSymbol } from '../../utils/binance-symbol';

interface BudgetView { equity: string | null; gross: string | null }
// Contract version, not an attestation of market provenance. Future callers must verify the executor input.
interface ExecutionAmounts { version: 'visible-notional-v1'; notional: string; fee: string }
type AmountVersion = 'visible-notional-v1' | 'legacy-price-v1';
interface QuantityRules { stepSize: string; minQty: string; maxQty: string }
interface Validity { at: number; expiresAt: number }
export type BudgetEvent =
  | { kind: 'reserve'; id: string; orderId: string; quantity: string; cap: string; feeRate: string; view: BudgetView; direction?: 'long' | 'short'; symbol?: string; amountVersion?: AmountVersion; quantityRules?: QuantityRules; validity?: Validity }
  | { kind: 'fill'; id: string; orderId: string; quantity: string; price: string; view: BudgetView; postView?: BudgetView; positionMark?: string; execution?: ExecutionAmounts; at?: number }
  | { kind: 'cancel'; id: string; orderId: string; at?: number }
  | { kind: 'expire'; id: string; orderId: string; at: number };

/** Isolated opening-budget arithmetic only. No production admission, quotes, ledger or network.
 * Views must be independently verified by the future caller; this module cannot attest freshness.
 * Policy arithmetic/slots are opt-in and cover only this replay's orders. A complete cycle inventory
 * is required before production use; source freshness, watermarks, exits and durable batches remain separate gates.
 */
export function replayOpeningBudget(events: readonly BudgetEvent[], admissionPolicy?: PaperPolicy) {
  // One policy for this isolated replay. The caller must retain it alongside the event journal.
  // Verified valuation/time evidence and durable execution remain the future caller's responsibility.
  if (admissionPolicy !== undefined) validatePolicy(admissionPolicy);
  const policy: PaperPolicy | null = admissionPolicy === undefined ? null : {
    version: admissionPolicy.version, allocationBps: admissionPolicy.allocationBps, riskBps: admissionPolicy.riskBps,
    stopBps: admissionPolicy.stopBps, targetBps: admissionPolicy.targetBps, maxHoldMinutes: admissionPolicy.maxHoldMinutes,
    maxPositions: admissionPolicy.maxPositions, feeBps: admissionPolicy.feeBps, slippageBps: admissionPolicy.slippageBps,
    callsPerDay: admissionPolicy.callsPerDay, intervalMinutes: admissionPolicy.intervalMinutes,
  };
  if (policy) validatePolicy(policy);
  const orders: { id: string; quantity: string; remaining: string; cap: string; feeRate: string;
    status: 'pending' | 'partial' | 'filled' | 'cancelled' | 'expired'; notional: string; fees: string;
    direction: 'long' | 'short' | null; symbol: string | null; admissionEquity: string | null; stop: string | null; entryCostNumerator: string; amountVersion: AmountVersion | null; quantityRules: QuantityRules | null; validity: Validity | null; lastEventAt: number | null }[] = [];
  const seen = new Map<string, string>();
  const positive = (v: string) => { const n = d(v); if (n <= 0n) throw new Error('Invalid budget amount'); return n; };
  const timestamp = (at: number) => {
    if (!Number.isSafeInteger(at) || at < 0) throw new Error('Invalid budget time');
    return at;
  };
  const normalizeValidity = (value: Validity | undefined): Validity | null => {
    if (value === undefined) return null;
    if (!value || timestamp(value.expiresAt) <= timestamp(value.at)) throw new Error('Invalid budget validity');
    return { at: value.at, expiresAt: value.expiresAt };
  };
  const normalizeRules = (rules: QuantityRules | undefined): QuantityRules | null => {
    if (rules === undefined) return null;
    if (!rules) throw new Error('Invalid quantity rules');
    const step = positive(rules.stepSize), minimum = positive(rules.minQty), maximum = positive(rules.maxQty);
    if (minimum > maximum || step > maximum) throw new Error('Invalid quantity rules');
    return { stepSize: f(step), minQty: f(minimum), maxQty: f(maximum) };
  };
  const executionSignature = (value: ExecutionAmounts | undefined) => {
    if (value === undefined) return null;
    if (!value || value.version !== 'visible-notional-v1') throw new Error('Unknown execution amount version');
    const notional = positive(value.notional), fee = d(value.fee);
    if (fee < 0n) throw new Error('Invalid execution fee');
    return [value.version, f(notional), f(fee)];
  };
  const identifier = (v: string) => { if (typeof v !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(v)) throw new Error('Invalid budget ID'); return v; };
  const reserve = (q: bigint, cap: bigint, rate: bigint) => {
    const n = ceilPositive(q * cap, SCALE);
    return n + ceilPositive(n * rate, SCALE);
  };
  const remainingReserve = (o: typeof orders[number]) => o.status === 'cancelled' || o.status === 'expired' ? 0n : reserve(d(o.remaining), d(o.cap), d(o.feeRate));
  const totalReserve = () => orders.reduce((sum, o) => sum + remainingReserve(o), 0n);
  const available = (view: BudgetView) => {
    if (view.equity === null || view.gross === null) throw new Error('Unknown budget valuation');
    const equity = d(view.equity), gross = d(view.gross);
    if (gross < 0n) throw new Error('Invalid gross exposure');
    return equity - gross - totalReserve(); // Preserve negative availability.
  };
  let lastAvailable: string | null = null;
  let lastAt: number | null = null;
  for (const event of events) {
    if (!['reserve', 'fill', 'cancel', 'expire'].includes(event.kind)) throw new Error('Unknown budget event');
    identifier(event.orderId);
    // Preserve the matcher's quote-event/order identity instead of inventing a budget alias.
    if (event.kind === 'fill' && typeof event.id === 'string' && event.id.includes('/')) {
      const parts = event.id.split('/');
      if (parts.length !== 2) throw new Error('Invalid budget fill identity');
      parts.forEach(identifier);
      if (parts[1] !== event.orderId) throw new Error('Invalid budget fill identity');
    } else identifier(event.id);
    // Fixed fields and normalized decimal strings make semantic retries deterministic.
    let signature: string;
    if (event.kind !== 'reserve' && event.at !== undefined) timestamp(event.at);
    if (event.kind === 'cancel' || event.kind === 'expire') signature = JSON.stringify([event.kind, event.orderId, event.at ?? null]);
    else {
      if (event.kind === 'reserve' && event.amountVersion !== undefined &&
          event.amountVersion !== 'visible-notional-v1' && event.amountVersion !== 'legacy-price-v1') {
        throw new Error('Unknown order amount version');
      }
      const view = [event.view.equity === null ? null : f(d(event.view.equity)),
        event.view.gross === null ? null : f(d(event.view.gross))];
      signature = event.kind === 'reserve'
        ? JSON.stringify([event.kind, event.orderId, f(d(event.quantity)), f(d(event.cap)), f(d(event.feeRate)), view, event.direction ?? null, event.symbol ?? null, event.amountVersion ?? null, normalizeRules(event.quantityRules), normalizeValidity(event.validity)])
        : JSON.stringify([event.kind, event.orderId, f(d(event.quantity)), f(d(event.price)), view,
          event.postView ? [event.postView.equity === null ? null : f(d(event.postView.equity)), event.postView.gross === null ? null : f(d(event.postView.gross))] : null,
          event.positionMark === undefined ? null : f(d(event.positionMark)), executionSignature(event.execution), event.at ?? null]);
    }
    if (seen.has(event.id)) {
      if (seen.get(event.id) !== signature) throw new Error('Conflicting budget event');
      continue;
    }
    const eventAt = event.kind === 'reserve' ? normalizeValidity(event.validity)?.at : event.at;
    if (eventAt !== undefined && lastAt !== null && eventAt < lastAt) throw new Error('Unknown or backwards budget time');
    const order = orders.find(o => o.id === event.orderId);
    if (event.kind === 'reserve') {
      if (order) throw new Error('Duplicate budget order');
      const q = positive(event.quantity), cap = positive(event.cap), rate = d(event.feeRate);
      const quantityRules = normalizeRules(event.quantityRules);
      const validity = normalizeValidity(event.validity);
      if (quantityRules && (q % d(quantityRules.stepSize) !== 0n || q < d(quantityRules.minQty) || q > d(quantityRules.maxQty))) {
        throw new Error('Parent quantity violates frozen rules');
      }
      if (rate < 0n || rate > SCALE) throw new Error('Invalid budget fee rate');
      if (policy) {
        if (event.direction !== 'long' && event.direction !== 'short') throw new Error('Unknown opening direction');
        if (!isBinanceUsdtPerpetualSymbol(event.symbol)) throw new Error('Unknown opening symbol');
        // Cancellation releases only the unfilled order: any filled quantity still occupies a slot.
        // This opening-only replay has no close event, so filled positions remain occupied.
        const occupied = orders.filter(o => (o.status !== 'cancelled' && o.status !== 'expired') || d(o.remaining) < d(o.quantity));
        if (occupied.some(o => o.symbol === event.symbol)) throw new Error('Opening symbol already occupied');
        if (occupied.length >= policy.maxPositions) throw new Error('Opening position slots exceeded');
        if (rate * 10000n !== BigInt(policy.feeBps) * SCALE) throw new Error('Admission fee policy mismatch');
        if (event.view.equity === null) throw new Error('Unknown admission equity');
        const equity = d(event.view.equity), notional = ceilPositive(q * cap, SCALE);
        // Round exposure upward; compare products exactly rather than rounding a tiny loss to zero.
        if (equity <= 0n || notional * 10000n > equity * BigInt(policy.allocationBps)) {
          throw new Error('Admission allocation exceeded');
        }
        const lossBps = BigInt(policy.stopBps + 2 * (policy.feeBps + policy.slippageBps));
        if (notional * lossBps > equity * BigInt(policy.riskBps)) throw new Error('Admission preset loss exceeded');
      }
      const amount = reserve(q, cap, rate), a = available(event.view);
      if (amount > a) throw new Error('Insufficient opening budget');
      orders.push({ id: event.orderId, quantity: f(q), remaining: f(q), cap: f(cap), feeRate: f(rate),
        status: 'pending', notional: '0', fees: '0', direction: policy ? event.direction! : null, symbol: policy ? event.symbol! : null,
        admissionEquity: policy ? f(d(event.view.equity)) : null, stop: null, entryCostNumerator: '0', amountVersion: event.amountVersion ?? null, quantityRules, validity, lastEventAt: validity?.at ?? null });
      lastAvailable = f(a - amount);
    } else {
      if (!order || order.status === 'filled' || order.status === 'cancelled' || order.status === 'expired') throw new Error('Terminal or missing budget order');
      if (order.validity) {
        if (event.at === undefined || timestamp(event.at) < order.lastEventAt!) throw new Error('Unknown or backwards budget time');
        if (event.kind === 'fill' && (event.at <= order.validity.at || event.at >= order.validity.expiresAt)) throw new Error('Fill outside frozen validity');
      }
      if (event.kind === 'expire' && (!order.validity || event.at === undefined || event.at < order.validity.expiresAt)) throw new Error('Unverified budget expiry');
      const before = remainingReserve(order);
      if (event.kind === 'cancel' || event.kind === 'expire') {
        order.status = event.kind === 'cancel' ? 'cancelled' : 'expired';
        // No fresh view was supplied: do not carry a stale availability across cancellation.
        lastAvailable = null;
      } else {
        const amountVersion: AmountVersion = event.execution === undefined ? 'legacy-price-v1' : 'visible-notional-v1';
        if (order.amountVersion !== null && order.amountVersion !== amountVersion) throw new Error('Order amount version changed');
        const q = positive(event.quantity), price = positive(event.price);
        // Minimum quantity applies to the admitted parent, not to its partial fills or valid tail.
        if (order.quantityRules && q % d(order.quantityRules.stepSize) !== 0n) throw new Error('Fill quantity violates frozen step');
        if (q > d(order.remaining) || price > d(order.cap)) throw new Error('Fill exceeds frozen budget');
        const remainder = d(order.remaining) - q;
        const after = reserve(remainder, d(order.cap), d(order.feeRate));
        const notional = event.execution === undefined ? ceilPositive(q * price, SCALE) : d(event.execution.notional);
        const fee = ceilPositive(notional * d(order.feeRate), SCALE);
        if (event.execution !== undefined && (notional * SCALE / q !== price ||
            d(event.execution.fee) !== fee || notional * SCALE > q * d(order.cap))) {
          throw new Error('Inconsistent execution amounts');
        }
        // Preserve legacy price-product semantics when no explicit amount contract was supplied.
        const executionCost = event.execution === undefined ? q * price : notional * SCALE;
        const a = available(event.view);
        // Check before mutation: a rejected fill consumes no reserve, fee or quantity.
        if (notional + fee > before - after || a < 0n) throw new Error('Unsafe budget release');
        const costNumerator = BigInt(order.entryCostNumerator) + executionCost;
        let stop = order.stop === null ? null : d(order.stop);
        let postAvailable: bigint | null = null;
        if (policy) {
          if (!event.postView || event.postView.equity === null || event.postView.gross === null || event.positionMark === undefined) {
            throw new Error('Unknown post-fill valuation');
          }
          const postEquity = d(event.postView.equity), postGross = d(event.postView.gross), mark = positive(event.positionMark);
          const currentEquity = d(event.view.equity), frozenEquity = d(order.admissionEquity);
          const budgetEquity = [postEquity, currentEquity, frozenEquity].reduce((a, b) => a < b ? a : b);
          if (budgetEquity <= 0n || postGross < 0n) throw new Error('Invalid post-fill valuation');
          const quantity = d(order.quantity) - remainder;
          const positionNotional = ceilPositive(quantity * mark, SCALE);
          const preGross = d(event.view.gross), oldQuantity = quantity - q;
          const oldNotional = ceilPositive(oldQuantity * mark, SCALE);
          const deltaRaw = order.direction === 'long' ? q * mark - executionCost : executionCost - q * mark;
          const newPnl = deltaRaw >= 0n ? deltaRaw / SCALE : -ceilPositive(-deltaRaw, SCALE);
          if (preGross < oldNotional || postGross !== preGross - oldNotional + positionNotional ||
              postEquity !== currentEquity + newPnl - fee) throw new Error('Inconsistent post-fill valuation');
          postAvailable = postEquity - postGross - (totalReserve() - before + after);
          if (postGross < positionNotional || postAvailable < 0n || positionNotional * 10000n > budgetEquity * BigInt(policy.allocationBps)) {
            throw new Error('Post-fill exposure exceeded');
          }
          if (stop === null) stop = order.direction === 'long'
            ? executionCost * BigInt(10000 - policy.stopBps) / (q * 10000n)
            : ceilPositive(executionCost * BigInt(10000 + policy.stopBps), q * 10000n);
          if (stop <= 0n || (order.direction === 'long' ? mark <= stop : mark >= stop)) throw new Error('Fixed stop already reached');
          const rawLoss = order.direction === 'long' ? costNumerator - quantity * stop : quantity * stop - costNumerator;
          const priceLoss = rawLoss > 0n ? ceilPositive(rawLoss, SCALE) : 0n;
          const exitNotional = ceilPositive(quantity * stop, SCALE);
          // Entry slippage is in fill prices already. Paid entry fees plus a conservative exit fee/slippage provision.
          const loss = priceLoss + d(order.fees) + fee + ceilPositive(exitNotional * BigInt(policy.feeBps + policy.slippageBps), 10000n);
          if (loss * 10000n > budgetEquity * BigInt(policy.riskBps)) throw new Error('Fixed-stop risk exceeded');
        }
        order.remaining = f(remainder);
        order.status = remainder === 0n ? 'filled' : 'partial';
        order.notional = f(d(order.notional) + notional);
        order.fees = f(d(order.fees) + fee);
        order.entryCostNumerator = costNumerator.toString();
        // Undeclared historical experiments select on first accepted fill; subsequent fills cannot switch.
        order.amountVersion = amountVersion;
        order.stop = stop === null ? null : f(stop);
        lastAvailable = f(postAvailable === null ? a + before - after - notional - fee : postAvailable);
      }
      if (order.validity) order.lastEventAt = event.at!;
    }
    seen.set(event.id, signature);
    if (eventAt !== undefined) lastAt = eventAt;
  }
  return { orders, reserved: f(totalReserve()), availableAfterLastEvent: lastAvailable, admissionPolicy: policy };
}
