const test = require('node:test'), assert = require('node:assert/strict');
const { replayPartialOrders: match } = require('../dist/main/services/paper/partial-order-experiment');
const { replayOpeningBudget: budget } = require('../dist/main/services/paper/partial-budget-experiment');
const policy = {feeBps:5, slippageBps:2};
const { DEFAULT_PAPER_POLICY } = require('../dist/main/types/paper');
const { decimal:d, format:f, SCALE } = require('../dist/main/services/paper/decimal');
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
function exactFill(fill,id=fill.id) {
  return {kind:'fill',id,orderId:'parent',quantity:fill.quantity,price:fill.price,view:{equity:'1000',gross:'0'},
    execution:{version:'visible-notional-v1',notional:fill.notional,fee:fill.fee}};
}
test('matcher-generated fill identity crosses capped, timed policy replay unchanged through expiry', () => {
  const parent={...order,cap:'100.02',expiresAt:4000};
  for(const buy of [true,false]) {
    const one=quote('one',2000,'42','0.8'),blocked=quote('blocked',3000,'43','2','102'),late=quote('late',4000,'44','2');
    if(!buy) { one.book.bids=[['100','0.8']];one.book.asks=[['101','0.8']];blocked.book.bids=[['102','2']];blocked.book.asks=[['103','2']]; }
    const journal=[one,blocked,late], before=JSON.stringify({parent,journal});
    const matched=match('BTCUSDT',buy,[parent],journal,policy)[0], fill=matched.fills[0];
    assert.equal(fill.id,'one/parent');assert.equal(matched.status,'expired');assert.equal(matched.fills.length,1);
    const command={...exactFill(fill),at:one.at,positionMark:'100'};
    const pnl=buy?d(fill.quantity)*d('100')/SCALE-d(fill.notional):d(fill.notional)-d(fill.quantity)*d('100')/SCALE;
    command.postView={equity:f(d('1000')+pnl-d(fill.fee)),gross:'80'};
    const admission={...reserve,cap:parent.cap,symbol:'BTCUSDT',direction:buy?'long':'short',
      amountVersion:'visible-notional-v1',quantityRules:{stepSize:one.book.stepSize,minQty:one.book.minQty,maxQty:one.book.maxQty},
      validity:{at:parent.at,expiresAt:parent.expiresAt}};
    const expiry={kind:'expire',id:'expiry',orderId:parent.id,at:late.at}, commands=[admission,command,expiry];
    const result=budget(commands,{...DEFAULT_PAPER_POLICY,allocationBps:2500});
    assertReconciled(matched,result.orders[0]);assert.equal(result.orders[0].remaining,matched.remaining);
    assert.equal(result.orders[0].status,'expired');assert.equal(result.reserved,'0');assert.equal(result.availableAfterLastEvent,null);
    assert.deepEqual(budget(JSON.parse(JSON.stringify([...commands,command,expiry])),{...DEFAULT_PAPER_POLICY,allocationBps:2500}),result);
    assert.equal(JSON.stringify({parent,journal}),before);
  }
});
test('composite fill identity requires two bounded safe parts and the correct parent', () => {
  const fill=match('BTCUSDT',true,[order],[quote('one',2000,'42','0.8')],policy)[0].fills[0];
  const command=exactFill(fill);
  for(const id of [null,123,'one/other','../parent','one//parent','one/../parent','one/parent/extra','/parent','one/','a'.repeat(81)+'/parent']) {
    assert.throws(()=>budget([reserve,{...command,id}]));
  }
  assert.throws(()=>budget([{...reserve,orderId:'one/parent'}]),/Invalid budget ID/);
  assert.throws(()=>budget([reserve,{kind:'cancel',id:'one/parent',orderId:'parent'}]),/Invalid budget ID/);
  const long='x'.repeat(80), q='q'.repeat(80);
  assert.equal(budget([{...reserve,orderId:long},{...command,orderId:long,id:q+'/'+long}]).orders[0].remaining,'1.2');
  assert.deepEqual(budget([reserve,command,command]),budget([reserve,command]));
  assert.throws(()=>budget([reserve,command,{...command,quantity:'0.7'}]),/Conflicting/);
});
test('frozen quantity rules reject invalid parents and off-step fills without rounding', () => {
  const quantityRules={stepSize:'0.1',minQty:'0.2',maxQty:'3'}, admission={...reserve,quantityRules};
  for(const quantity of ['0.1','2.05','3.1']) assert.throws(()=>budget([{...admission,quantity}]),/Parent quantity/);
  for(const rules of [null,{...quantityRules,stepSize:'0'},{...quantityRules,minQty:'4'},{...quantityRules,maxQty:'0.01'}]) {
    assert.throws(()=>budget([{...admission,quantityRules:rules}]));
  }
  const fill={kind:'fill',id:'one',orderId:'parent',quantity:'0.15',price:'100',view:{equity:'1000',gross:'0'}};
  assert.throws(()=>budget([admission,fill]),/frozen step/);
  assert.equal(budget([reserve,fill]).orders[0].quantityRules,null,'missing filters stay explicitly unchecked');
  assert.equal(budget([admission,{...fill,quantity:'0.1'}]).orders[0].remaining,'1.9');
  const legal={...fill,quantity:'1.9'}, commands=[admission,legal,{...legal,id:'two',quantity:'0.1'}];
  const before=JSON.stringify(commands), result=budget(commands);
  assert.equal(result.orders[0].status,'filled');
  assert.deepEqual(result.orders[0].quantityRules,quantityRules);
  assert.deepEqual(budget(JSON.parse(JSON.stringify([...commands,legal]))),result);
  assert.equal(JSON.stringify(commands),before);
});
test('quantity rules normalize retries and cannot be replaced or removed after reservation', () => {
  const quantityRules={stepSize:'0.1',minQty:'0.2',maxQty:'3'}, admission={...reserve,quantityRules};
  const normalized={...admission,quantityRules:{stepSize:'0.10',minQty:'0.200',maxQty:'3.0'}};
  assert.deepEqual(budget([admission,normalized]),budget([admission]));
  for(const rules of [undefined,{...quantityRules,stepSize:'0.01'},{...quantityRules,maxQty:'4'}]) {
    assert.throws(()=>budget([admission,{...admission,quantityRules:rules}]),/Conflicting/);
  }
  const result=budget([admission]);quantityRules.stepSize='0.001';
  assert.equal(result.orders[0].quantityRules.stepSize,'0.1','frozen result does not alias caller rules');
});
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
  // Untimed legacy experiments cannot attest expiry; production still needs an atomic lifecycle.
  assert.throws(()=>budget([...commands,{kind:'expire',id:'expire',orderId:'parent',at:10000}]),/Unverified budget expiry/);
  assert.equal(budget([...commands,{kind:'cancel',id:'release',orderId:'parent'}]).reserved,'0');
});
test('frozen validity rejects missing, backwards and out-of-window fill times', () => {
  const admission={...reserve,validity:{at:0,expiresAt:3000}};
  const fill={kind:'fill',id:'first',orderId:'parent',quantity:'0.8',price:'100',view:{equity:'1000',gross:'0'},at:1000};
  for(const validity of [null,{at:-1,expiresAt:3000},{at:0,expiresAt:0},{at:0,expiresAt:Infinity}]) assert.throws(()=>budget([{...reserve,validity}]));
  for(const at of [undefined,NaN,-1,0,3000,4000]) assert.throws(()=>budget([admission,{...fill,at}]));
  assert.throws(()=>budget([admission,fill,{...fill,id:'second',at:999}]),/backwards/);
  assert.throws(()=>budget([admission,{...admission,validity:{at:0,expiresAt:4000}}]),/Conflicting/);
  assert.throws(()=>budget([admission,fill,{...fill,at:1001}]),/Conflicting/);
  assert.equal(budget([reserve,{...fill,at:undefined}]).orders[0].validity,null);
});
test('expiry releases only remaining reserve and preserves executed cost and retry identity', () => {
  const admission={...reserve,validity:{at:0,expiresAt:3000}};
  const fill={kind:'fill',id:'first',orderId:'parent',quantity:'0.8',price:'100',view:{equity:'1000',gross:'0'},at:1000};
  const expiry={kind:'expire',id:'expiry',orderId:'parent',at:3000};
  assert.throws(()=>budget([admission,fill,{...expiry,at:2999}]),/Unverified budget expiry/);
  assert.throws(()=>budget([admission,fill,{kind:'cancel',id:'cancel',orderId:'parent',at:999}]),/backwards/);
  const commands=[admission,fill,expiry], before=JSON.stringify(commands), result=budget(commands), o=result.orders[0];
  assert.equal(o.status,'expired');assert.equal(o.remaining,'1.2');assert.equal(o.notional,'80');assert.equal(o.fees,'0.04');
  assert.equal(result.reserved,'0');assert.equal(result.availableAfterLastEvent,null);assert.equal(o.lastEventAt,3000);
  assert.deepEqual(budget(JSON.parse(JSON.stringify([...commands,fill,expiry]))),result);
  assert.throws(()=>budget([...commands,{...fill,id:'new-fill',at:3001}]),/Terminal/);
  assert.equal(JSON.stringify(commands),before);
});
test('expired unfilled orders release slots while expired partial positions remain occupied', () => {
  const policy={...DEFAULT_PAPER_POLICY,allocationBps:2500};
  const admission={...reserve,symbol:'BTCUSDT',direction:'long',validity:{at:0,expiresAt:3000}};
  const expiry={kind:'expire',id:'expiry',orderId:'parent',at:3000};
  const next={...admission,id:'next',orderId:'next',validity:{at:3000,expiresAt:6000}};
  assert.equal(budget([admission,expiry,next],policy).orders.length,2);
  assert.throws(()=>budget([admission,expiry,{...next,validity:{at:2999,expiresAt:6000}}],policy),/backwards/);
  const fill={kind:'fill',id:'first',orderId:'parent',quantity:'0.8',price:'100',view:{equity:'1000',gross:'0'},positionMark:'100',postView:{equity:'999.96',gross:'80'},at:1000};
  assert.throws(()=>budget([admission,fill,expiry,next],policy),/symbol already occupied/);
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
    const commands=[{...reserve,quantity:'3'},exactFill(fill)];
    const exact=budget(commands);
    assertReconciled(matched,exact.orders[0]);
    assert.equal(exact.orders[0].entryCostNumerator,(d(fill.notional)*SCALE).toString());
    assert.deepEqual(budget(JSON.parse(JSON.stringify([...commands,commands[1]]))),exact);
  }
});
test('exact execution amounts reject unknown versions, inconsistent prices, fees, caps and event retries', () => {
  const fill=match('BTCUSDT',true,[order],[quote('one',2000,'42','0.8')],policy)[0].fills[0];
  const command=exactFill(fill), before=JSON.stringify(command);
  for(const execution of [null,{...command.execution,version:'future'},
    {...command.execution,notional:'0'},{...command.execution,fee:'-1'},
    {...command.execution,notional:'80'},{...command.execution,fee:'0'}]) {
    assert.throws(()=>budget([reserve,{...command,execution}]));
  }
  assert.throws(()=>budget([reserve,command,{...command,execution:{...command.execution,notional:'80'}}]),/Conflicting/);
  const cap={...reserve,quantity:'3',cap:'100'};
  assert.throws(()=>budget([cap,{...command,quantity:'3',price:'100',execution:{version:'visible-notional-v1',notional:'300.000000000001',fee:'0.150000000001'}}]),/Inconsistent/);
  assert.deepEqual(budget([reserve,command,{...command,execution:{...command.execution,fee:command.execution.fee+'0'}}]),budget([reserve,command]));
  assert.equal(JSON.stringify(command),before);
});
test('exact policy fills conserve post-fee equity and cumulative cost through two books for both directions', () => {
  const parent={...order,quantity:'3'}, admission={...reserve,quantity:'3',symbol:'BTCUSDT'};
  const frozen={...DEFAULT_PAPER_POLICY,allocationBps:2500};
  for(const buy of [true,false]) {
    const one=quote('one',2000,'42','1.5','100.000000000001'),two=quote('two',3000,'43','1.5','100.000000000001');
    if(!buy) for(const event of [one,two]) { event.book.bids=[['100.000000000001','1.5']]; event.book.asks=[['101','1.5']]; }
    const matched=match('BTCUSDT',buy,[parent],[one,two],policy)[0];
    const commands=[{...admission,direction:buy?'long':'short',view:{equity:'2000',gross:'0'}}];
    let equity=d('2000'),gross=0n;
    for(const fill of matched.fills) {
      const command=exactFill(fill),q=d(fill.quantity),n=d(fill.notional);
      command.view={equity:f(equity),gross:f(gross)};
      equity+=(buy? q*d('100')/SCALE-n : n-q*d('100')/SCALE)-d(fill.fee);
      gross+=q*d('100')/SCALE;
      command.positionMark='100';command.postView={equity:f(equity),gross:f(gross)};
      commands.push(command);
    }
    const result=budget(commands,frozen);
    assertReconciled(matched,result.orders[0]);
    assert.equal(result.orders[0].entryCostNumerator,(d(matched.notional)*SCALE).toString());
    assert.equal(result.availableAfterLastEvent,f(equity-gross));
    assert.deepEqual(budget(JSON.parse(JSON.stringify(commands)),frozen),result);
    const bad=JSON.parse(JSON.stringify(commands));bad[1].postView.equity=f(d(bad[1].postView.equity)+1n);
    assert.throws(()=>budget(bad,frozen),/Inconsistent post-fill valuation/);
  }
});
test('partial fills cannot silently downgrade exact amounts or upgrade legacy cost semantics', () => {
  const fill=match('BTCUSDT',true,[order],[quote('one',2000,'42','0.8')],policy)[0].fills[0];
  const exact=exactFill(fill), legacy={...exact,execution:undefined};
  assert.equal(budget([reserve,exact]).orders[0].amountVersion,'visible-notional-v1');
  assert.equal(budget([reserve,legacy]).orders[0].amountVersion,'legacy-price-v1');
  assert.throws(()=>budget([reserve,exact,{...legacy,id:'second'}]),/amount version changed/);
  assert.throws(()=>budget([reserve,legacy,{...exact,id:'second'}]),/amount version changed/);
  assert.equal(budget([reserve,exact,{...exact,id:'second'}]).orders[0].remaining,'0.4');
  const cancel={kind:'cancel',id:'cancel',orderId:'parent'};
  const commands=[reserve,exact,cancel,exact];
  assert.deepEqual(budget(JSON.parse(JSON.stringify(commands))),budget(commands));
  assert.equal(budget(commands).orders[0].amountVersion,'visible-notional-v1');
});
test('admission can freeze exact amount mode before the first fill and retries cannot change it', () => {
  const frozen={...reserve,amountVersion:'visible-notional-v1'};
  const fill=match('BTCUSDT',true,[order],[quote('one',2000,'42','0.8')],policy)[0].fills[0], command=exactFill(fill);
  const before=JSON.stringify({frozen,command});
  assert.equal(budget([frozen]).orders[0].amountVersion,'visible-notional-v1');
  assert.throws(()=>budget([frozen,{...command,execution:undefined}]),/amount version changed/);
  assert.throws(()=>budget([{...reserve,amountVersion:'legacy-price-v1'},command]),/amount version changed/);
  for(const amountVersion of [null,'future','']) {
    assert.throws(()=>budget([{...reserve,amountVersion}]),/Unknown order amount version/);
    assert.throws(()=>budget([reserve,{...reserve,amountVersion}]),/Unknown order amount version/);
  }
  assert.throws(()=>budget([frozen,{...frozen,amountVersion:'legacy-price-v1'}]),/Conflicting/);
  const result=budget([frozen,command]);
  assert.deepEqual(budget([frozen,command,command]),result);
  assert.deepEqual(budget(JSON.parse(JSON.stringify([frozen,command]))),result);
  assert.equal(JSON.stringify({frozen,command}),before);
});
