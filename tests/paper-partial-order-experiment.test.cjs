const test = require('node:test'), assert = require('node:assert/strict');
const { replayPartialOrders } = require('../dist/main/services/paper/partial-order-experiment');
const { decimal:d } = require('../dist/main/services/paper/decimal');
const policy = {feeBps:5,slippageBps:2};
test('runtime identities cannot coerce distinct JSON values into the same fill ID', () => {
 const parent={id:'parent',quantity:'3',at:1000,expiresAt:10000};
 const one=event('123',2000,'42','1'),two=event('next',3000,'43','1');
 const before=JSON.stringify({parent,one,two});
 for(const id of [null,undefined,123,0,true,false,[],{},['123']]) {
  assert.throws(()=>replayPartialOrders('BTCUSDT',true,[{...parent,id}],[],policy),/Invalid partial-order/);
  assert.throws(()=>replayPartialOrders('BTCUSDT',true,[parent],[{...one,id}],policy),/Invalid experiment event ID/);
  assert.throws(()=>replayPartialOrders('BTCUSDT',true,[parent],[one,{kind:'cancel',id,at:3000,orderId:'parent'}],policy),/Invalid experiment event ID/);
 }
 // A numeric-looking string remains a valid identity and survives retries and JSON replay.
 const result=replayPartialOrders('BTCUSDT',true,[parent],[one,two,one],policy);
 assert.deepEqual(result[0].fills.map(f=>f.id),['123/parent','next/parent']);
 assert.equal(result[0].remaining,'1');
 const restored=JSON.parse(before);
 assert.deepEqual(replayPartialOrders('BTCUSDT',true,[restored.parent],[restored.one,restored.two,restored.one],policy),result);
 assert.equal(JSON.stringify({parent,one,two}),before);
});
test('a frozen parent cap survives later books without consuming over-cap liquidity', () => {
 const parent={id:'capped',quantity:'2',at:1000,expiresAt:10000,cap:'100.02'};
 const one=event('one',2000,'42','0.8'),two=event('two',3000,'43','2'),three=event('three',4000,'44','2');
 two.book.asks=[['101','2']];
 const journal=[one,two,three],before=JSON.stringify({parent,journal});
 const partial=replayPartialOrders('BTCUSDT',true,[parent],journal.slice(0,2),policy)[0];
 assert.equal(partial.remaining,'1.2');assert.equal(partial.fills.length,1);assert.equal(partial.cap,'100.02');
 const result=replayPartialOrders('BTCUSDT',true,[parent],journal,policy);
 assert.equal(result[0].status,'filled');assert.equal(result[0].fills.length,2);assert.equal(result[0].notional,'200.04');
 assert.deepEqual(replayPartialOrders('BTCUSDT',true,[parent],JSON.parse(JSON.stringify([...journal,one])),policy),result);
 for(const cap of ['0','-1',null]) assert.throws(()=>replayPartialOrders('BTCUSDT',true,[{...parent,cap}],journal,policy));
 assert.equal(JSON.stringify({parent,journal}),before);
});
test('scarce depth follows decision time and preserves input order only for ties', () => {
 const input=[
  {id:'newer',quantity:'1',at:1500,expiresAt:10000},
  {id:'older',quantity:'1',at:1000,expiresAt:10000},
  {id:'tie',quantity:'1',at:1000,expiresAt:10000},
 ];
 for (const buy of [true,false]) {
  const journal=[event('one',2000,'42','1.5'),event('two',3000,'43','1.5')];
  const before=JSON.stringify({input,journal});
  const partial=replayPartialOrders('BTCUSDT',buy,input,journal.slice(0,1),policy);
  assert.deepEqual(partial.map(o=>o.id),['newer','older','tie'],'return order remains unchanged');
  assert.deepEqual(partial.map(o=>o.remaining),['1','0','0.5']);
  const result=replayPartialOrders('BTCUSDT',buy,input,journal,policy);
  assert(result.every(o=>o.status==='filled'));
  assert.equal(result[2].fills[1].quantity,'0.5','older remainder precedes newer order');
  const restored=JSON.parse(before);
  assert.deepEqual(replayPartialOrders('BTCUSDT',buy,restored.input,restored.journal,policy),result);
  assert.equal(JSON.stringify({input,journal}),before);
 }
});
const orders = [
 {id:'first',quantity:'1',at:1000,expiresAt:10000},
 {id:'second',quantity:'1.5',at:1000,expiresAt:10000},
];
function event(id,at,updateId,depth='2') {
 return {id,at,book:{symbol:'BTCUSDT',updateId,observedAt:at,fetchedAt:at,
  bids:[['99',depth]],asks:[['100',depth]],stepSize:'0.001',minQty:'0.001',maxQty:'1000',minNotional:'5'}};
}
test('JSON journal replay resumes partial orders with unique fills and per-fill costs', () => {
 const events=[event('one',2000,'42')];
 const run=events=>replayPartialOrders('BTCUSDT',true,orders,events,policy);
 const before=JSON.stringify({orders,events});
 const first=run(events);
 assert.equal(first[0].status,'filled');
 assert.equal(first[1].status,'partial');
 assert.equal(first[1].remaining,'0.5');
 const restored=JSON.parse(before);
 assert.deepEqual(replayPartialOrders('BTCUSDT',true,restored.orders,restored.events,policy),first);
 assert.deepEqual(run([...events,events[0],event('repeat-quote',3000,'42')]),first);
 const completed=run([...restored.events,event('two',4000,'43','0.5')]);
 assert.equal(completed[1].status,'filled');
 assert.equal(completed[1].remaining,'0');
 assert.deepEqual(completed[1].fills.map(f=>f.id),['one/second','two/second']);
 assert.equal(completed[1].fills.reduce((sum,f)=>sum+d(f.quantity),0n),d('1.5'));
 assert.equal(completed[1].fills.reduce((sum,f)=>sum+d(f.fee),0n),d(completed[1].fees));
 assert.equal(completed[1].fills.reduce((sum,f)=>sum+d(f.notional),0n),d(completed[1].notional));
 assert.equal(JSON.stringify({orders,events}),before);
});
test('expiry preserves the executed part, rejects replay conflicts and never backfills', () => {
 const first=event('one',2000,'42');
 const result=replayPartialOrders('BTCUSDT',false,orders,[first,event('late',10000,'43')],policy);
 assert.equal(result[1].status,'expired');
 assert.equal(result[1].remaining,'0.5');
 assert.equal(result[1].fills.length,1);
 assert.throws(()=>replayPartialOrders('BTCUSDT',true,orders,[first,{...first,at:3000}],policy));
 assert.throws(()=>replayPartialOrders('BTCUSDT',true,orders,[event('future',20000,'45'),first],policy));
 assert.throws(()=>replayPartialOrders('BTCUSDT',true,orders,[event('off-step',2000,'42','0.0005')],policy));
 assert.throws(()=>replayPartialOrders('BTCUSDT',true,[orders[0],orders[0]],[first],policy));
 const sameTime=replayPartialOrders('BTCUSDT',true,orders,[event('early',1000,'41')],policy);
 assert(sameTime.every(order=>order.fills.length===0));
});
test('cancellation retains partial fills and costs through replay and later quotes', () => {
 const run=events=>replayPartialOrders('BTCUSDT',true,orders,events,policy);
 const book=event('one',2000,'42');
 const cancel={kind:'cancel',id:'cancel-second',at:3000,orderId:'second'};
 const before=run([book]);
 const events=[book,cancel,cancel,{...cancel,id:'cancel-again',at:4000},event('two',5000,'43'),event('late',11000,'44')];
 const result=run(events);
 assert.deepEqual(result[1],{...before[1],status:'cancelled',cancelledAt:3000});
 assert.deepEqual(run(JSON.parse(JSON.stringify(events))),result);
 assert.equal(result[0].status,'filled');
 assert.throws(()=>run([book,cancel,{...cancel,orderId:'first'}]),/Conflicting/);
 assert.throws(()=>run([{...cancel,orderId:'unknown'}]));
 assert.throws(()=>run([{...cancel,at:999}]));
 const pending=run([{...cancel,at:1000},event('later',2000,'42')]);
 assert.equal(pending[1].fills.length,0);
 assert.equal(pending[1].remaining,'1.5');
 const expired=run([{...cancel,at:10000}]);
 assert.equal(expired[1].status,'expired');
 const filled=run([event('full',2000,'42','3'),cancel]);
 assert.equal(filled[1].status,'filled');
});
test('a valid order can complete a step-aligned remainder below the minimum order quantity', () => {
 const order=[{id:'parent',quantity:'0.3',at:1000,expiresAt:10000}];
 const quote=(id,at,seq,depth)=> {
  const e=event(id,at,seq,depth);
  e.book.stepSize='0.01'; e.book.minQty='0.1';
  return e;
 };
 const first=quote('one',2000,'42','0.25');
 const second=quote('two',3000,'43','0.05');
 const run=events=>replayPartialOrders('BTCUSDT',true,order,events,policy);
 const partial=run([first]);
 assert.equal(partial[0].remaining,'0.05');
 const completed=run([first,second]);
 assert.equal(completed[0].status,'filled');
 assert.equal(completed[0].remaining,'0');
 assert.equal(completed[0].fills.reduce((sum,f)=>sum+d(f.quantity),0n),d('0.3'));
 assert.deepEqual(run(JSON.parse(JSON.stringify([first,second]))),completed);
 assert.throws(()=>replayPartialOrders('BTCUSDT',true,[{...order[0],quantity:'0.05'}],[first],policy));
});
test('market minimum notional uses fresh mark evidence and retains parent admission across partial fills', () => {
 const order=[{id:'market',quantity:'1',at:1000,expiresAt:50000}];
 const mark=price=>({symbol:'BTCUSDT',price,observedAt:2000,fetchedAt:2000,source:'/fapi/v1/premiumIndex'});
 const quote={...event('one',2000,'42','0.5'),mark:mark('5')};
 const run=events=>replayPartialOrders('BTCUSDT',true,order,events,policy,true);
 assert.equal(run([{...quote,mark:mark('4')}])[0].status,'rejected','bid/ask=99/100 cannot replace mark=4');
 for (const evidence of [undefined,{...mark('5'),symbol:'ETHUSDT'},
  {...mark('5'),price:'0'},{...mark('5'),price:'NaN'},
  {...mark('5'),observedAt:5001},{...mark('5'),fetchedAt:2001},
  {...mark('5'),source:'/fapi/v1/ticker/price'}]) {
  const unknown=run([{...quote,mark:evidence}])[0];
  assert.equal(unknown.status,'pending');
  assert.equal(unknown.fills.length,0);
  assert.equal(unknown.admission,'unverified');
 }
 const stale=run([{...event('old',20000,'42'),mark:mark('5')}])[0];
 assert.equal(stale.admission,'unverified');
 const result=run([quote,event('two',3000,'43','0.5')])[0];
 assert.equal(result.status,'filled');
 assert.equal(result.minimumNotionalEvidence.price,'5');
 assert.equal(result.fills.length,2,'admitted parent remainder needs no new admission');
 const pack=JSON.parse(JSON.stringify({order,events:[quote,event('two',3000,'43','0.5')]}));
 assert.deepEqual(replayPartialOrders('BTCUSDT',true,pack.order,pack.events,policy,true)[0],result);
 const below=run([{...quote,mark:mark('4.999999999999')}])[0];
 assert.equal(below.status,'rejected');
 const recovered=run([{...quote,mark:undefined},{...event('fresh',3000,'43'),mark:{...mark('5'),observedAt:3000,fetchedAt:3000}}])[0];
 assert.equal(recovered.status,'filled');
});
