import { decimal as d, format as f, SCALE, ceilPositive } from './decimal';
import type { PaperPolicy } from '../../types/paper';
import { validatePolicy } from './engine';

interface BudgetView { equity: string | null; gross: string | null }
export type BudgetEvent =
  | { kind: 'reserve'; id: string; orderId: string; quantity: string; cap: string; feeRate: string; view: BudgetView }
  | { kind: 'fill'; id: string; orderId: string; quantity: string; price: string; view: BudgetView }
  | { kind: 'cancel'; id: string; orderId: string };

/** Isolated opening-budget arithmetic only. No production admission, quotes, ledger or network.
 * Views must be independently verified by the future caller; this module cannot attest freshness.
 * Policy/step/slot checks, expiry, watermarks, exits and durable atomic batches remain separate gates.
 */
export function replayOpeningBudget(events: readonly BudgetEvent[], admissionPolicy?: PaperPolicy) {
  // One policy for this isolated replay. The caller must retain it alongside the event journal.
  // This is admission only: later fills still require a separate fixed-stop/current-equity gate.
  if (admissionPolicy !== undefined) validatePolicy(admissionPolicy);
  const policy: PaperPolicy | null = admissionPolicy === undefined ? null : {
    version: admissionPolicy.version, allocationBps: admissionPolicy.allocationBps, riskBps: admissionPolicy.riskBps,
    stopBps: admissionPolicy.stopBps, targetBps: admissionPolicy.targetBps, maxHoldMinutes: admissionPolicy.maxHoldMinutes,
    maxPositions: admissionPolicy.maxPositions, feeBps: admissionPolicy.feeBps, slippageBps: admissionPolicy.slippageBps,
    callsPerDay: admissionPolicy.callsPerDay, intervalMinutes: admissionPolicy.intervalMinutes,
  };
  if (policy) validatePolicy(policy);
  const orders: { id: string; quantity: string; remaining: string; cap: string; feeRate: string;
    status: 'pending' | 'partial' | 'filled' | 'cancelled'; notional: string; fees: string }[] = [];
  const seen = new Map<string, string>();
  const positive = (v: string) => { const n = d(v); if (n <= 0n) throw new Error('Invalid budget amount'); return n; };
  const identifier = (v: string) => { if (!/^[a-zA-Z0-9_-]{1,80}$/.test(v)) throw new Error('Invalid budget ID'); return v; };
  const reserve = (q: bigint, cap: bigint, rate: bigint) => {
    const n = ceilPositive(q * cap, SCALE);
    return n + ceilPositive(n * rate, SCALE);
  };
  const remainingReserve = (o: typeof orders[number]) => o.status === 'cancelled' ? 0n : reserve(d(o.remaining), d(o.cap), d(o.feeRate));
  const totalReserve = () => orders.reduce((sum, o) => sum + remainingReserve(o), 0n);
  const available = (view: BudgetView) => {
    if (view.equity === null || view.gross === null) throw new Error('Unknown budget valuation');
    const equity = d(view.equity), gross = d(view.gross);
    if (gross < 0n) throw new Error('Invalid gross exposure');
    return equity - gross - totalReserve(); // Preserve negative availability.
  };
  let lastAvailable: string | null = null;
  for (const event of events) {
    if (!['reserve', 'fill', 'cancel'].includes(event.kind)) throw new Error('Unknown budget event');
    identifier(event.id); identifier(event.orderId);
    // Fixed fields and normalized decimal strings make semantic retries deterministic.
    let signature: string;
    if (event.kind === 'cancel') signature = JSON.stringify([event.kind, event.orderId]);
    else {
      const view = [event.view.equity === null ? null : f(d(event.view.equity)),
        event.view.gross === null ? null : f(d(event.view.gross))];
      signature = event.kind === 'reserve'
        ? JSON.stringify([event.kind, event.orderId, f(d(event.quantity)), f(d(event.cap)), f(d(event.feeRate)), view])
        : JSON.stringify([event.kind, event.orderId, f(d(event.quantity)), f(d(event.price)), view]);
    }
    if (seen.has(event.id)) {
      if (seen.get(event.id) !== signature) throw new Error('Conflicting budget event');
      continue;
    }
    const order = orders.find(o => o.id === event.orderId);
    if (event.kind === 'reserve') {
      if (order) throw new Error('Duplicate budget order');
      const q = positive(event.quantity), cap = positive(event.cap), rate = d(event.feeRate);
      if (rate < 0n || rate > SCALE) throw new Error('Invalid budget fee rate');
      if (policy) {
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
        status: 'pending', notional: '0', fees: '0' });
      lastAvailable = f(a - amount);
    } else {
      if (!order || order.status === 'filled' || order.status === 'cancelled') throw new Error('Terminal or missing budget order');
      const before = remainingReserve(order);
      if (event.kind === 'cancel') {
        order.status = 'cancelled';
        // No fresh view was supplied: do not carry a stale availability across cancellation.
        lastAvailable = null;
      } else {
        const q = positive(event.quantity), price = positive(event.price);
        if (q > d(order.remaining) || price > d(order.cap)) throw new Error('Fill exceeds frozen budget');
        const remainder = d(order.remaining) - q;
        const after = reserve(remainder, d(order.cap), d(order.feeRate));
        const notional = ceilPositive(q * price, SCALE);
        const fee = ceilPositive(notional * d(order.feeRate), SCALE);
        const a = available(event.view);
        // Check before mutation: a rejected fill consumes no reserve, fee or quantity.
        if (notional + fee > before - after || a < 0n) throw new Error('Unsafe budget release');
        order.remaining = f(remainder);
        order.status = remainder === 0n ? 'filled' : 'partial';
        order.notional = f(d(order.notional) + notional);
        order.fees = f(d(order.fees) + fee);
        lastAvailable = f(a + before - after - notional - fee);
      }
    }
    seen.set(event.id, signature);
  }
  return { orders, reserved: f(totalReserve()), availableAfterLastEvent: lastAvailable, admissionPolicy: policy };
}
