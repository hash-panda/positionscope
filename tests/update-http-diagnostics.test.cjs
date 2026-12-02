const test = require('node:test'), assert = require('node:assert/strict');
const {publicUpdateDiagnostics: summarize} = require('../scripts/update-http-diagnostics.cjs');
test('public update HTTP diagnostics require explicit exhaustion evidence', () => {
  assert.deepEqual(summarize({statusCode:403,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':'1796175600','retry-after':'60'}}),{
    status:403,rate_limit_remaining:0,rate_limit_reset_unix:1796175600,retry_after_seconds:60,primary_rate_limit_exhausted:true,
  });
  assert.equal(summarize({statusCode:403}).primary_rate_limit_exhausted,false);
  assert.equal(summarize({statusCode:403,headers:{'x-ratelimit-remaining':'3'}}).primary_rate_limit_exhausted,false);
  assert.equal(summarize({statusCode:200,headers:{'x-ratelimit-remaining':'0'}}).primary_rate_limit_exhausted,false);
  assert.equal(summarize({statusCode:429,headers:{'x-ratelimit-remaining':'0'}}).primary_rate_limit_exhausted,true);
});
test('diagnostics omit arbitrary headers, bodies, arrays and malformed or oversized numbers', () => {
  for (const value of ['secret-value','-1','0\r\nsecret','1e3','9999999999999',['0'],'Bearer secret',NaN]) {
    const result=summarize({statusCode:403,headers:{'x-ratelimit-remaining':value,'x-ratelimit-reset':value,'retry-after':value,'set-cookie':'secret-cookie','authorization':'secret-token'},body:'private-body'});
    assert.deepEqual(result,{status:403,rate_limit_remaining:null,rate_limit_reset_unix:null,retry_after_seconds:null,primary_rate_limit_exhausted:false});
  }
  assert.equal(summarize({statusCode:403,headers:{'x-ratelimit-remaining':'1000001'}}).rate_limit_remaining,null);
  assert.equal(summarize({statusCode:'403',headers:{'retry-after':'604801'}}).retry_after_seconds,null);
});
