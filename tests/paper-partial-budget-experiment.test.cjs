const test = require('node:test'), assert = require('node:assert/strict');
const { replayOpeningBudget: run } = require('../dist/main/services/paper/partial-budget-experiment');
const reserve = {kind:'reserve',id:'admit',orderId:'one',quantity:'2',cap:'100',feeRate:'0.0005',view:{equity:'1000',gross:'0'}};
const fill = {kind:'fill',id:'fill',orderId:'one',quantity:'0.8',price:'99',view:{equity:'1000',gross:'0'}};
const cancel = {kind:'cancel',id:'cancel',orderId:'one'};
const { DEFAULT_PAPER_POLICY } = require('../dist/main/types/paper');
test('opt-in admission policy checks the full parent quantity before a partial fill', () => {
  const policy={...DEFAULT_PAPER_POLICY};
  assert.equal(run([reserve],policy).reserved,'200.1');
  assert.throws(()=>run([{...reserve,quantity:'2.000000000001'},fill],policy),/allocation exceeded/);
  assert.throws(()=>run([reserve],{...policy,stopBps:1000}),/preset loss exceeded/);
  assert.throws(()=>run([{...reserve,feeRate:'0.0004'}],policy),/fee policy mismatch/);
  assert.equal(run([reserve]).admissionPolicy,null,'legacy arithmetic replay remains explicitly unchecked');
});
test('exact risk boundary passes but a subunit overage cannot be rounded away', () => {
  const policy={...DEFAULT_PAPER_POLICY,allocationBps:2500,stopBps:486}; // 486 + 2*(5+2) = 500bps: 200*5%=10
  assert.equal(run([reserve],policy).reserved,'200.1');
  assert.throws(()=>run([{...reserve,quantity:'2.000000000001'}],policy),/preset loss exceeded/);
  assert.throws(()=>run([{...reserve,quantity:'0.000000000001',cap:'0.01',view:{equity:'0.000000000001',gross:'0'}}],policy),/allocation exceeded/);
});
test('invalid or unknown policy inputs cannot authorize an order or widen existing safety bounds', () => {
  assert.throws(()=>run([reserve],null));
  for (const change of [{allocationBps:2501},{riskBps:101},{stopBps:49},{feeBps:0},{slippageBps:0},{version:''},{riskBps:NaN}]) {
    assert.throws(()=>run([reserve],{...DEFAULT_PAPER_POLICY,...change}));
  }
  for (const equity of [null,'0','-1']) assert.throws(()=>run([{...reserve,view:{equity,gross:'0'}}],DEFAULT_PAPER_POLICY));
});
test('policy provenance is copied, JSON replay is stable, and admission does not replace shared reserves', () => {
  const policy={...DEFAULT_PAPER_POLICY,version:'synthetic-frozen'}, events=[reserve,fill,cancel];
  const before=JSON.stringify({policy,events}), result=run(events,policy);
  const restored=JSON.parse(before);
  assert.deepEqual(run(restored.events,restored.policy),result);
  assert.equal(JSON.stringify({policy,events}),before);
  policy.feeBps=10; assert.equal(result.admissionPolicy.feeBps,5);
  assert.equal(run([reserve],{...DEFAULT_PAPER_POLICY,unrecognized:'discard'}).admissionPolicy.unrecognized,undefined);
  const repeated=Array.from({length:5},(_,i)=>({...reserve,id:'event'+i,orderId:'order'+i}));
  assert.throws(()=>run(repeated,DEFAULT_PAPER_POLICY),/Insufficient opening budget/);
});
test('protocol opening vector reserves full quantity, charges actual fill and cancels only remainder', () => {
  assert.equal(run([reserve]).reserved,'200.1');
  assert.equal(run([reserve]).availableAfterLastEvent,'799.9');
  const partial=run([reserve,fill]);
  assert.equal(partial.reserved,'120.06');
  assert.equal(partial.availableAfterLastEvent,'800.7004');
  assert.equal(partial.orders[0].fees,'0.0396');
  const end=run([reserve,fill,cancel]);
  assert.equal(end.reserved,'0');
  assert.equal(end.orders[0].remaining,'1.2');
  assert.equal(end.orders[0].notional,'79.2');
  assert.equal(end.orders[0].fees,'0.0396');
  assert.equal(end.availableAfterLastEvent,null,'cancellation has no fresh valuation');
});
test('semantic retries and JSON replay neither double charge nor mutate inputs', () => {
  const events=[reserve,fill,cancel], before=JSON.stringify(events);
  assert.deepEqual(run([...events,{...fill,quantity:'0.800',price:'99.0'}]),run(events));
  assert.deepEqual(run(JSON.parse(before)),run(events));
  assert.equal(JSON.stringify(events),before);
  assert.throws(()=>run([...events,{...fill,quantity:'0.9'}]),/Conflicting/);
});
test('all pending orders share the view budget and cancelled IDs cannot be reused', () => {
  const other={...reserve,id:'two',orderId:'two',quantity:'8'};
  assert.throws(()=>run([reserve,other]),/Insufficient/);
  assert.equal(run([reserve,cancel,other]).reserved,'800.4');
  assert.throws(()=>run([reserve,cancel,{...reserve,id:'again'}]),/Duplicate/);
});
test('unknown or negative available valuation blocks new exposure and partial fills', () => {
  for (const view of [{equity:null,gross:'0'},{equity:'1000',gross:null},{equity:'1',gross:'100'}]) {
    assert.throws(()=>run([{...reserve,view}]));
    assert.throws(()=>run([reserve,{...fill,view}]));
  }
  assert.equal(run([reserve,cancel]).reserved,'0','release never requires positive opening budget');
});
test('cap, quantity, fee and terminal guards reject malformed fills without altering a replay prefix', () => {
  assert.throws(()=>run([reserve,{...fill,kind:'unknown-fill'}]),/Unknown budget event/);
  assert.throws(()=>run([reserve,{...cancel,kind:'unknown-cancel'}]),/Unknown budget event/);
  for (const change of [{price:'101'},{quantity:'2.1'},{quantity:'0'},{price:'NaN'}]) assert.throws(()=>run([reserve,{...fill,...change}]));
  for (const feeRate of ['-0.1','1.1']) assert.throws(()=>run([{...reserve,feeRate}]));
  assert.throws(()=>run([reserve,cancel,fill]),/Terminal/);
  const full={...fill,quantity:'2'};
  assert.throws(()=>run([reserve,full,{...fill,id:'extra'}]),/Terminal/);
  assert.equal(run([reserve]).reserved,'200.1');
});
test('recompute each rounded remainder; reject tiny fills whose fee exceeds released rounding', () => {
  const small={...reserve,quantity:'0.000000000003',cap:'0.1',feeRate:'0.0005'};
  const tiny={...fill,quantity:'0.000000000001',price:'0.1'};
  assert.equal(run([small]).reserved,'0.000000000002');
  assert.throws(()=>run([small,tiny]),/Unsafe budget release/);
  assert.equal(run([small,{...tiny,quantity:small.quantity}]).reserved,'0');
});
