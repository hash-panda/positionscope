const test = require('node:test'), assert = require('node:assert/strict');
const { replayPartialOrders: match } = require('../dist/main/services/paper/partial-order-experiment');
const { replayOpeningBudget: budget } = require('../dist/main/services/paper/partial-budget-experiment');
const policy = {feeBps:5, slippageBps:2};
const order = {id:'parent',quantity:'2',at:1000,expiresAt:10000};
const reserve = {kind:'reserve',id:'reserve',orderId:'parent',quantity:'2',cap:'101',feeRate:'0.0005',view:{equity:'1000',gross:'0'}};
function quote(id,at,sequence,quantity,price='100') {
  return {id,at,book:{symbol:'BTCUSDT',updateId:sequence,observedAt:at,fetchedAt:at,
    bids:[['99',quantity]],asks:[[price,quantity]],stepSize:'0.001',minQty:'0.001',maxQty:'1000',minNotional:'5'}};
}
// A prospective bridge must reconcile exact amount/fee, not just display price and quantity.
function assertReconciled(matched, replayed) {
  assert.equal(replayed.notional,matched.notional,'execution notional must survive the bridge exactly');
  assert.equal(replayed.fees,matched.fees,'execution fees must survive the bridge exactly');
}
test('opening modules reconcile a partial fill and cancellation without refunding execution costs', () => {
  for (const buy of [true,false]) {
    const events=[quote('book',2000,'42','0.8'),{kind:'cancel',id:'cancel',at:3000,orderId:'parent'}];
    const before=JSON.stringify({order,events});
    const result=match('BTCUSDT',buy,[order],events,policy)[0], fill=result.fills[0];
    const commands=[reserve,{kind:'fill',id:'fill',orderId:'parent',quantity:fill.quantity,price:fill.price,view:{equity:'1000',gross:'0'}},
      {kind:'cancel',id:'cancel',orderId:'parent'}];
    const replayed=budget(commands);
    assertReconciled(result,replayed.orders[0]);
    assert.equal(result.remaining,'1.2'); assert.equal(replayed.orders[0].remaining,'1.2');
    assert.equal(replayed.reserved,'0'); assert.equal(result.status,'cancelled');
    assert.equal(replayed.orders[0].status,'cancelled');
    assert.deepEqual(budget([...commands,commands[1]]),replayed,'semantic fill retry does not double-charge');
    assert.deepEqual(budget(JSON.parse(JSON.stringify(commands))),replayed);
    assert.equal(JSON.stringify({order,events}),before);
  }
});
test('an expiry preserves the provisional fill but still requires an explicit budget release event', () => {
  const events=[quote('book',2000,'42','0.8'),quote('late',10000,'43','2')];
  const result=match('BTCUSDT',true,[order],events,policy)[0], fill=result.fills[0];
  assert.equal(result.status,'expired'); assert.equal(result.fills.length,1);
  const commands=[reserve,{kind:'fill',id:'fill',orderId:'parent',quantity:fill.quantity,price:fill.price,view:{equity:'1000',gross:'0'}}];
  const held=budget(commands); assert.equal(held.reserved,'121.2606');
  assertReconciled(result,held.orders[0]);
  // Current budget API has no expiry kind; production needs a versioned atomic expiry/release.
  assert.throws(()=>budget([...commands,{kind:'expire',id:'expire',orderId:'parent'}]),/Unknown budget event/);
  assert.equal(budget([...commands,{kind:'cancel',id:'release',orderId:'parent'}]).reserved,'0');
});
test('truncated weighted price cannot substitute for exact executed notional at the module boundary', () => {
  const parent={...order,quantity:'3'};
  for (const buy of [true,false]) {
    const book=quote('precision',2000,'42','3','100.000000000001');
    if (!buy) { book.book.bids=[['100.000000000001','3']]; book.book.asks=[['101','3']]; }
    const matched=match('BTCUSDT',buy,[parent],[book],policy)[0], fill=matched.fills[0];
    const replayed=budget([{...reserve,quantity:'3'},{kind:'fill',id:'fill',orderId:'parent',quantity:fill.quantity,price:fill.price,view:{equity:'1000',gross:'0'}}]);
    assert.equal(matched.notional,buy?'300.060000000004':'299.940000000002');
    assert.equal(replayed.orders[0].notional,buy?'300.060000000003':'299.94');
    assert.throws(()=>assertReconciled(matched,replayed.orders[0]),/execution notional/,
      'known lossy bridge must be rejected; do not relax precision or call this production integration');
  }
});
