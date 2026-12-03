const test = require('node:test'), assert = require('node:assert/strict');
const {publicUpdateDiagnostics: summarize} = require('../scripts/update-http-diagnostics.cjs');
const {readAfterPublicRateReset: readAfterReset} = require('../scripts/update-http-diagnostics.cjs');
test('public update HTTP diagnostics require explicit exhaustion evidence', () => {
  assert.deepEqual(summarize({statusCode:403,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':'1796175600','retry-after':'60'}}),{
    status:403,rate_limit_remaining:0,rate_limit_reset_unix:1796175600,retry_after_seconds:60,primary_rate_limit_exhausted:true,
  });
  assert.equal(summarize({statusCode:403}).primary_rate_limit_exhausted,false);
  assert.equal(summarize({statusCode:403,headers:{'x-ratelimit-remaining':'3'}}).primary_rate_limit_exhausted,false);
  assert.equal(summarize({statusCode:200,headers:{'x-ratelimit-remaining':'0'}}).primary_rate_limit_exhausted,false);
  assert.equal(summarize({statusCode:429,headers:{'x-ratelimit-remaining':'0'}}).primary_rate_limit_exhausted,true);
});
test('wait until declared reset then retry once without wall-clock sleeps in tests', async () => {
  let clock=100000, calls=0;
  const error=Object.assign(new Error('Update transport failed'),{status:403});
  const info={status:403,rate_limit_remaining:0,rate_limit_reset_unix:110,retry_after_seconds:12};
  const value=await readAfterReset(async()=>{if(++calls===1)throw error;return 'verified-metadata';},()=>info,()=>clock,async ms=>{assert.equal(calls,1);assert.equal(ms,12000);clock+=ms;});
  assert.equal(value,'verified-metadata');assert.equal(calls,2);
  calls=0;
  await assert.rejects(readAfterReset(async()=>{calls++;throw error;},()=>({...info,rate_limit_reset_unix:120}),()=>clock,async ms=>{clock+=ms;}),e=>e===error);
  assert.equal(calls,2,'second failure cannot loop');
});
test('unknown, long, stale and inconsistent rate evidence never causes another request', async () => {
  const error=Object.assign(new Error('Update transport failed'),{status:403});
  const valid={status:403,rate_limit_remaining:0,rate_limit_reset_unix:110,retry_after_seconds:null};
  for(const info of [null,{...valid,rate_limit_remaining:1},{...valid,status:429},{...valid,rate_limit_reset_unix:null},
    {...valid,rate_limit_reset_unix:200},{...valid,rate_limit_reset_unix:100},{...valid,retry_after_seconds:61}]) {
    let calls=0;
    await assert.rejects(readAfterReset(async()=>{calls++;throw error;},()=>info,()=>100000,async()=>assert.fail('must not sleep')),e=>e===error);
    assert.equal(calls,1);
  }
  let calls=0;
  await assert.rejects(readAfterReset(async()=>{calls++;throw error;},()=>valid,()=>100000,async()=>{}),e=>e===error);
  assert.equal(calls,1,'early wake cannot issue an early retry');
  let clock=100000;calls=0;
  await assert.rejects(readAfterReset(async()=>{calls++;throw error;},()=>({...valid,retry_after_seconds:20}),()=>clock,async()=>{clock=111000;}),e=>e===error);
  assert.equal(calls,1,'passing reset alone does not bypass a longer retry-after');
  const parseError=new Error('invalid JSON');calls=0;
  await assert.rejects(readAfterReset(async()=>{calls++;throw parseError;},()=>valid),e=>e===parseError);
  assert.equal(calls,1);
});
test('diagnostics omit arbitrary headers, bodies, arrays and malformed or oversized numbers', () => {
  for (const value of ['secret-value','-1','0\r\nsecret','1e3','9999999999999',['0'],'Bearer secret',NaN]) {
    const result=summarize({statusCode:403,headers:{'x-ratelimit-remaining':value,'x-ratelimit-reset':value,'retry-after':value,'set-cookie':'secret-cookie','authorization':'secret-token'},body:'private-body'});
    assert.deepEqual(result,{status:403,rate_limit_remaining:null,rate_limit_reset_unix:null,retry_after_seconds:null,primary_rate_limit_exhausted:false});
  }
  assert.equal(summarize({statusCode:403,headers:{'x-ratelimit-remaining':'1000001'}}).rate_limit_remaining,null);
  assert.equal(summarize({statusCode:'403',headers:{'retry-after':'604801'}}).retry_after_seconds,null);
});
