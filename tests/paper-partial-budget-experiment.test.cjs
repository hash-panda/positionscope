const test = require('node:test'), assert = require('node:assert/strict');
const { replayOpeningBudget: run } = require('../dist/main/services/paper/partial-budget-experiment');
const reserve = {kind:'reserve',id:'admit',orderId:'one',quantity:'2',cap:'100',feeRate:'0.0005',view:{equity:'1000',gross:'0'},direction:'long',symbol:'BTCUSDT'};
const fill = {kind:'fill',id:'fill',orderId:'one',quantity:'0.8',price:'99',view:{equity:'1000',gross:'0'},postView:{equity:'999.9604',gross:'79.2'},positionMark:'99'};
const cancel = {kind:'cancel',id:'cancel',orderId:'one'};
const { DEFAULT_PAPER_POLICY } = require('../dist/main/types/paper');
test('policy fills freeze first stop and use post-fee valuation through partial-fill replay', () => {
  const events=[reserve,fill], first=run(events,DEFAULT_PAPER_POLICY);
  assert.equal(first.orders[0].stop,'97.02');
  assert.equal(first.availableAfterLastEvent,'800.7004');
  const second={...fill,id:'second',quantity:'0.2',price:'98',view:{equity:'999.1604',gross:'78.4'},postView:{equity:'999.1506',gross:'98'},positionMark:'98'};
  const result=run([...events,second],DEFAULT_PAPER_POLICY);
  assert.equal(result.orders[0].stop,'97.02');
  assert.equal(result.orders[0].entryCostNumerator,(800000000000n*99000000000000n+200000000000n*98000000000000n).toString());
  assert.deepEqual(run(JSON.parse(JSON.stringify([...events,second,second])),DEFAULT_PAPER_POLICY),result);
  assert.throws(()=>run([...events,second,{...second,positionMark:'98.1'}],DEFAULT_PAPER_POLICY),/Conflicting/);
});
test('long and short top-ups cannot reset the stop to conceal larger remaining risk', () => {
  for(const direction of ['long','short']) {
    const firstPrice=direction==='long'?'90':'100', nextPrice=direction==='long'?'100':'90';
    const one={...fill,price:firstPrice,positionMark:firstPrice,postView:{equity:direction==='long'?'999.964':'999.96',gross:direction==='long'?'72':'80'}};
    const two={...fill,id:'top-up',quantity:'1.2',price:nextPrice,positionMark:nextPrice,view:{equity:direction==='long'?'1007.964':'1007.96',gross:direction==='long'?'80':'72'},postView:{equity:direction==='long'?'1007.904':'1007.906',gross:direction==='long'?'200':'180'}};
    assert.throws(()=>run([{...reserve,direction},one,two],DEFAULT_PAPER_POLICY),/Fixed-stop risk exceeded/);
    assert.equal(run([{...reserve,direction},one],DEFAULT_PAPER_POLICY).orders[0].stop,direction==='long'?'88.2':'102');
  }
});
test('missing direction, post valuation, crossed stop and underestimated gross reject policy fills', () => {
  assert.throws(()=>run([{...reserve,direction:undefined}],DEFAULT_PAPER_POLICY),/direction/);
  for(const change of [{postView:undefined},{positionMark:undefined},{postView:{equity:null,gross:'80'}},{positionMark:'97'},{postView:{equity:'1000',gross:'1'}}]) {
    assert.throws(()=>run([reserve,{...fill,...change}],DEFAULT_PAPER_POLICY));
  }
  assert.equal(run([reserve,fill,cancel],DEFAULT_PAPER_POLICY).reserved,'0');
});
test('current losses tighten fill limits and current gains cannot enlarge frozen limits', () => {
  const full={...fill,quantity:'2',price:'99',positionMark:'99'};
  assert.throws(()=>run([reserve,{...full,view:{equity:'900.099',gross:'0'},postView:{equity:'900',gross:'198'}}],DEFAULT_PAPER_POLICY),/exposure exceeded/);
  assert.throws(()=>run([reserve,{...full,positionMark:'101',view:{equity:'1996.099',gross:'0'},postView:{equity:'2000',gross:'202'}}],DEFAULT_PAPER_POLICY),/exposure exceeded/);
  assert.throws(()=>run([reserve,{...fill,view:{equity:'300.0396',gross:'0'},postView:{equity:'300',gross:'79.2'}}],DEFAULT_PAPER_POLICY),/exposure exceeded/);
  assert.throws(()=>run([reserve,{...fill,postView:{equity:'1000',gross:'79.2'}}],DEFAULT_PAPER_POLICY),/Inconsistent/);
  assert.throws(()=>run([reserve,{...fill,postView:{equity:'999.9604',gross:'80'}}],DEFAULT_PAPER_POLICY),/Inconsistent/);
});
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
  assert.throws(()=>run(repeated),/Insufficient opening budget/);
});
test('policy counts pending orders and rejects a fourth slot even with enough cash', () => {
  const orders=['BTCUSDT','ETHUSDT','SOLUSDT','BNBUSDT'].map((symbol,i)=>({...reserve,id:'admit'+i,orderId:'order'+i,symbol,quantity:'0.1'}));
  assert.equal(run(orders.slice(0,3),DEFAULT_PAPER_POLICY).orders.length,3);
  assert.throws(()=>run(orders,DEFAULT_PAPER_POLICY),/slots exceeded/);
  assert.throws(()=>run(orders.slice(0,2),{...DEFAULT_PAPER_POLICY,maxPositions:1}),/slots exceeded/);
  assert.equal(run(orders).orders.length,4,'legacy replay is explicitly unchecked');
});
test('only an entirely unfilled cancellation releases its symbol and position slot', () => {
  const other={...reserve,id:'other',orderId:'other',symbol:'ETHUSDT',quantity:'0.1'};
  const same={...other,symbol:'BTCUSDT',direction:'short'};
  const policy={...DEFAULT_PAPER_POLICY,maxPositions:1};
  assert.equal(run([reserve,cancel,same],policy).orders.length,2);
  assert.throws(()=>run([reserve,fill,cancel,other],policy),/slots exceeded/);
  assert.throws(()=>run([reserve,fill,cancel,same],DEFAULT_PAPER_POLICY),/symbol already occupied/);
  const full={...fill,quantity:'2',postView:{equity:'999.901',gross:'198'}};
  assert.throws(()=>run([reserve,full,other],policy),/slots exceeded/);
  assert.throws(()=>run([reserve,same],DEFAULT_PAPER_POLICY),/symbol already occupied/);
});
test('symbol identity is validated, frozen and participates in semantic retries', () => {
  for(const symbol of [undefined,'BTC','btcusdt','BTCUSDT ','BTCUSDT\n']) assert.throws(()=>run([{...reserve,symbol}],DEFAULT_PAPER_POLICY),/symbol/);
  const events=[reserve,{...reserve,quantity:'2.0'}], before=JSON.stringify(events);
  assert.deepEqual(run(events,DEFAULT_PAPER_POLICY),run([reserve],DEFAULT_PAPER_POLICY));
  assert.equal(JSON.stringify(events),before);
  assert.equal(run(events,DEFAULT_PAPER_POLICY).orders[0].symbol,'BTCUSDT');
  assert.deepEqual(run(JSON.parse(before),DEFAULT_PAPER_POLICY),run(events,DEFAULT_PAPER_POLICY));
  assert.throws(()=>run([reserve,{...reserve,symbol:'ETHUSDT'}],DEFAULT_PAPER_POLICY),/Conflicting/);
  assert.equal(run([{...reserve,symbol:'币安人生USDT'}],DEFAULT_PAPER_POLICY).orders[0].symbol,'币安人生USDT');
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
