const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {normalizeOKXPosition:okx,normalizeBinancePosition:binance,normalizeBybitPosition:bybit,bybitMode}=require('../dist/main/services/position-normalize');
const {liquidationDistance,sumKnown,numeric}=require('../dist/main/utils/position-math');
const {buildRiskFacts}=require('../dist/main/services/ai/risk-facts');
const {exchangeFailure}=require('../dist/main/utils/exchange-diagnostics');
const spec={ctType:'linear',settleCcy:'USDT',ctValCcy:'BTC',ctVal:'.01',ctMult:'100'};
const raw={instId:'BTC-USDT-SWAP',posId:'synthetic-1',pos:'20',posSide:'short',mgnMode:'isolated',markPx:'100',avgPx:'110',upl:'2',margin:'8',imr:'4',mmr:'1',liqPx:'150',lever:'5',uTime:'1000'};
const binanceRaw = {
  symbol: 'BTCUSDT', marginAsset: 'USDT', positionSide: 'SHORT', positionAmt: '-02.00',
  entryPrice: '120.000', markPrice: ' 100.00 ', unRealizedProfit: '-0.000',
  liquidationPrice: '0', positionInitialMargin: '20.00', maintMargin: '0',
  isolatedMargin: '18.750', isolatedWallet: '-012.50', updateTime: '1000',
};
const bybitRaw = {
  symbol: 'BTCUSDT', side: 'Sell', size: '01e-1', positionIdx: 2, markPrice: '100.000',
  avgPrice: '1.1e2', unrealisedPnl: '-2.500', positionIM: '0', positionMM: '1.50',
  liqPrice: '150.000', leverage: '5.0', updatedTime: '1000', tradeMode: 0,
};
const fetchedAt = 1_750_000_000_000;

test('OKX converts signed contracts using ctVal and preserves the complete Position', t => {
  t.mock.method(Date, 'now', () => fetchedAt);
  const p = okx({...raw, pos: '020.0', markPx: '+100.000', avgPx: '1.1e2', upl: '+2.00', ccy: 'BTC'}, spec);
  assert.deepEqual(p, {
    exchange: 'okx', symbol: 'BTCUSDT', positionAmt: '-0.2',
    markPrice: '+100.000', entryPrice: '1.1e2', unRealizedProfit: '+2.00',
    marginType: 'isolated', isolatedMargin: '8', leverage: '5',
    fetchedAt, sourceUpdatedAt: 1000, priceSource: 'exchange_mark',
    instrumentId: 'BTC-USDT-SWAP', positionId: 'synthetic-1', positionSide: 'short',
    baseAsset: 'BTC', settlementAsset: 'USDT', rawQuantity: '-20', rawQuantityUnit: 'contracts',
    liquidationPrice: '150', initialMargin: '4', maintenanceMargin: '1', marginCurrency: 'BTC',
  });
  assert.equal(liquidationDistance(p), .5);

  const long = okx({...raw, posSide: 'long', pos: '-20'}, spec);
  assert.equal(long.positionAmt, '0.2');
  assert.equal(long.rawQuantity, '20');
  const net = okx({
    ...raw, posSide: 'net', pos: '-20', mgnMode: 'cross', posId: '', ccy: '', margin: 'ignored',
    imr: '0', mmr: undefined, liqPx: '0', lever: '', uTime: '0',
  }, spec);
  assert.deepEqual(net, {
    ...p, positionSide: 'net', marginType: 'cross', positionId: 'BTC-USDT-SWAP:net:cross',
    markPrice: '100', entryPrice: '110', unRealizedProfit: '2',
    marginCurrency: 'USDT', isolatedMargin: null, initialMargin: '0', maintenanceMargin: null,
    liquidationPrice: null, leverage: null, sourceUpdatedAt: null,
  });
});
test('Binance v3 uses symbol configuration and keeps isolated wallet and margin independent', t => {
  t.mock.method(Date, 'now', () => fetchedAt);
  const isolated = binance(binanceRaw, {marginType: 'ISOLATED', leverage: 10});
  assert.deepEqual(isolated, {
    exchange: 'binance', symbol: 'BTCUSDT', positionAmt: '-2',
    markPrice: ' 100.00 ', entryPrice: '120.000', unRealizedProfit: '-0.000',
    marginType: 'isolated', isolatedMargin: '18.75', leverage: '10',
    fetchedAt, sourceUpdatedAt: 1000, priceSource: 'exchange_mark',
    instrumentId: 'BTCUSDT', positionId: 'BTCUSDT:SHORT', positionSide: 'SHORT',
    baseAsset: 'BTC', settlementAsset: 'USDT', rawQuantity: '-02.00', rawQuantityUnit: 'base',
    isolatedWallet: '-12.5', liquidationPrice: null, initialMargin: '20',
    maintenanceMargin: '0', marginCurrency: 'USDT',
  });
  const long = binance({...binanceRaw, positionSide: 'LONG', positionAmt: '2.0'}, {
    marginType: 'CROSSED', leverage: '0',
  });
  assert.deepEqual(long, {
    ...isolated, positionId: 'BTCUSDT:LONG', positionSide: 'LONG', positionAmt: '2',
    rawQuantity: '2.0', marginType: 'cross', isolatedMargin: null, isolatedWallet: null, leverage: null,
  });
  const both = binance({
    ...binanceRaw, positionSide: 'BOTH', positionInitialMargin: '', maintMargin: undefined,
  }, undefined);
  assert.deepEqual(both, {
    ...isolated, positionId: 'BTCUSDT:BOTH', positionSide: 'BOTH', marginType: 'unknown',
    isolatedMargin: null, isolatedWallet: null, leverage: null, initialMargin: null, maintenanceMargin: null,
  });
});
test('Bybit uses UNIFIED account mode and positionIdx with signed base units', t => {
  t.mock.method(Date, 'now', () => fetchedAt);
  const cross = bybitMode({unifiedMarginStatus: 3, marginMode: 'REGULAR_MARGIN'});
  const p = bybit(bybitRaw, cross);
  assert.deepEqual(p, {
    exchange: 'bybit', symbol: 'BTCUSDT', positionAmt: '-0.1',
    markPrice: '100.000', entryPrice: '1.1e2', unRealizedProfit: '-2.500',
    marginType: 'cross', isolatedMargin: null, leverage: '5',
    fetchedAt, sourceUpdatedAt: 1000, priceSource: 'exchange_mark',
    instrumentId: 'BTCUSDT', positionId: 'BTCUSDT:2', positionSide: 'Sell',
    baseAsset: 'BTC', settlementAsset: 'USDT', rawQuantity: '01e-1', rawQuantityUnit: 'base',
    liquidationPrice: '150', initialMargin: '0', maintenanceMargin: '1.5', marginCurrency: 'USDT',
  });
  const isolated = bybitMode({unifiedMarginStatus: 4, marginMode: 'ISOLATED_MARGIN'});
  assert.deepEqual(bybit({...bybitRaw, side: 'Buy', positionIdx: 1}, isolated), {
    ...p, positionSide: 'Buy', positionId: 'BTCUSDT:1', positionAmt: '0.1', marginType: 'isolated',
  });
  const portfolio = bybitMode({unifiedMarginStatus: 6, marginMode: 'PORTFOLIO_MARGIN'});
  assert.deepEqual(bybit({...bybitRaw, positionIdx: 0}, portfolio), {
    ...p, positionId: 'BTCUSDT:0', marginType: 'portfolio',
    initialMargin: null, maintenanceMargin: null, leverage: null, liquidationPrice: null,
  });
});

test('source timestamps must be positive safe integers on all three exchanges', () => {
  for (const time of [undefined, '', '0', '-1', '1.5', '9007199254740992']) {
    assert.equal(binance({...binanceRaw, updateTime: time}, undefined).sourceUpdatedAt, null);
    assert.equal(bybit({...bybitRaw, updatedTime: time}, 'cross').sourceUpdatedAt, null);
    assert.equal(okx({...raw, uTime: time}, spec).sourceUpdatedAt, null);
  }
});

test('Bybit and OKX validation keeps plain Error messages and safe UNKNOWN diagnostics', () => {
  const marker = 'SYNTHETIC_POSITION_VALUE';
  const cases = [
    [() => bybitMode({unifiedMarginStatus: 1, marginMode: 'REGULAR_MARGIN'}), 'Bybit当前只支持已确认的UNIFIED账户'],
    [() => bybitMode({unifiedMarginStatus: 5, marginMode: marker}), 'Bybit账户保证金模式未知'],
    [() => bybit({...bybitRaw, symbol: 'BTCUSDC'}, 'cross'), 'Bybit持仓单位或方向无效'],
    [() => bybit({...bybitRaw, positionIdx: '2', size: marker}, 'cross'), 'Bybit持仓单位或方向无效'],
    [() => bybit({...bybitRaw, side: 'Short'}, 'cross'), 'Bybit持仓单位或方向无效'],
    [() => bybit({...bybitRaw, size: '0', markPrice: marker}, 'cross'), 'Bybit持仓单位或方向无效'],
    [() => bybit({...bybitRaw, size: '0x10'}, 'cross'), '数据缺失或格式无效'],
    [() => bybit({...bybitRaw, markPrice: '0', avgPrice: marker}, 'cross'), '持仓数量或价格无效'],
    [() => bybit({...bybitRaw, avgPrice: '-1', unrealisedPnl: marker}, 'cross'), '持仓数量或价格无效'],
    [() => bybit({...bybitRaw, markPrice: Infinity}, 'cross'), '数据不是有限数值'],
    [() => bybit({...bybitRaw, unrealisedPnl: marker}, 'cross'), '未实现盈亏缺失或格式无效'],
    [() => bybit({...bybitRaw, updatedTime: marker}, 'cross'), '数据缺失或格式无效'],
    [() => okx({...raw, posSide: marker}, spec), 'OKX持仓方向或保证金模式未知'],
    [() => okx({...raw, mgnMode: marker, pos: marker}, spec), 'OKX持仓方向或保证金模式未知'],
    [() => okx({...raw, pos: '0', markPx: marker}, spec), '持仓数量或价格无效'],
    [() => okx({...raw, pos: '1e308'}, {...spec, ctVal: '10'}), '持仓数量或价格无效'],
    [() => okx({...raw, pos: '1e-300'}, {...spec, ctVal: '1e-300'}), '持仓数量或价格无效'],
    [() => okx({...raw, pos: '1e999'}, spec), '数据不是有限数值'],
    [() => okx({...raw, markPx: marker, avgPx: '0'}, spec), '数据缺失或格式无效'],
    [() => okx({...raw, avgPx: '0', upl: marker}, spec), '持仓数量或价格无效'],
    [() => okx({...raw, upl: '1e999'}, spec), '未实现盈亏不是有限数值'],
    [() => okx({...raw, imr: '-1'}, spec), '保证金金额不能为负'],
    [() => okx({...raw, uTime: Infinity}, spec), '数据不是有限数值'],
    [() => okx(raw, {...spec, ctVal: ''}), '数据缺失或格式无效'],
  ];
  for (const instrument of [undefined, {...spec, ctType: 'inverse'}, {...spec, settleCcy: 'BTC'},
    {...spec, ctValCcy: 'btc'}, {...spec, ctVal: '0'}]) {
    cases.push([
      () => okx({...raw, posSide: marker}, instrument),
      'OKX合约规格缺失或不属于已支持的USDT线性合约',
    ]);
  }
  for (const [normalize, message] of cases) {
    assert.throws(normalize, error => {
      assert.equal(Object.getPrototypeOf(error), Error.prototype);
      assert.equal(error.message, message);
      const diagnostic = exchangeFailure(error);
      assert.equal(diagnostic.errorCode, 'UNKNOWN');
      assert.equal(diagnostic.errorMessage, '交易所只读请求未完成（UNKNOWN）');
      assert(!JSON.stringify(diagnostic).includes(marker));
      return true;
    }, message);
  }
});
test('unknown totals propagate, liquidation uses side and never turns missing values into safety',()=>{
 for(const v of [null,'',' ',true,'0x10','Infinity'])assert.throws(()=>numeric(v));
 assert.equal(sumKnown([0,2]),2);assert.equal(sumKnown([null,2]),null);
 assert.equal(liquidationDistance({positionAmt:'1',markPrice:'100',liquidationPrice:'50'}),.5);
 assert.equal(liquidationDistance({positionAmt:'1',markPrice:'100',liquidationPrice:'110'}),-.1);
 assert.equal(liquidationDistance({positionAmt:'1',markPrice:'100',liquidationPrice:null}),null);
});
test('scenario facts preserve independent exchange equity and proportional coherent price paths',()=>{
 const p=okx(raw,spec);const facts=buildRiskFacts([p],[{exchange:'okx',totalMarginBalance:null,marginFacts:{scope:'adjusted',currency:'USD',mode:'portfolio',equity:30,initialMargin:null,maintenanceMargin:2}}]);
 assert.equal(facts.grossNotional,20);assert.equal(facts.grossToEquity,null);assert.equal(facts.accounts[0].riskEquity,30);
 const s=facts.scenarios.find(s=>s.retainedShare===.5&&s.priceMove===-.1);assert.equal(s.pricePnl,1);
 assert.equal(facts.positions[0].liquidationDistance,.5);assert.ok(!facts.limitations.some(l=>l.includes('部分持仓未提供有效强平价')));
});
function bybitService(mode='REGULAR_MARGIN', pages=[[], []]) {
 const {BybitService}=require('../dist/main/services/bybit');const service=new BybitService();service.setCredentials('synthetic-key','synthetic-secret');
 const calls=[];service.client={get:async(url,config)=>{
  calls.push(url);const [path,query='']=url.split('?');const headers=config.headers;
  const expected=crypto.createHmac('sha256','synthetic-secret').update(headers['X-BAPI-TIMESTAMP']+'synthetic-key'+'5000'+query).digest('hex');
  assert.equal(headers['X-BAPI-SIGN'],expected);assert.equal(config.params,undefined);
  let result;
  if(path==='/v5/account/info')result={unifiedMarginStatus:5,marginMode:mode};
  else if(path==='/v5/account/wallet-balance') {assert.equal(new URLSearchParams(query).get('accountType'),'UNIFIED');result={list:[{accountType:'UNIFIED',totalEquity:'100',totalMarginBalance:'90',totalWalletBalance:'80',totalPerpUPL:'10',totalAvailableBalance:'70',totalInitialMargin:'20',totalMaintenanceMargin:'5',accountMMRate:'.05',coin:[{usdValue:'100'}]}]};}
  else {
   assert.equal(path, '/v5/position/list');
   const cursor=new URLSearchParams(query).get('cursor');
   result={list:pages[cursor ? 1 : 0],nextPageCursor:cursor?'':'a+/= b'};
  }
  return {data:{retCode:0,result}};
 }};return {service,calls};
}
test('Bybit GET HMAC matches encoded wire query including paginated cursor, without POSTs',async()=>{
 const {service,calls}=bybitService();assert.deepEqual(await service.getFuturesPositions(),[]);assert.ok(calls.some(u=>u.includes('cursor=a%2B%2F%3D+b')));
 const a=await service.getFuturesAccountInfo();assert.equal(a.totalAssets,100);assert.equal(a.totalMarginBalance,90);assert.equal(a.spotTotalUSDT,null);assert.equal(a.maxWithdrawAmount,null);
});
test('Bybit skips zero positions and normalizes active rows from both pages', async () => {
  const zero = {...bybitRaw, side: '', size: '0', markPrice: ''};
  assert.throws(() => bybit(zero, 'cross'), {message: 'Bybit持仓单位或方向无效'});
  const second = {...bybitRaw, side: 'Buy', positionIdx: 1, size: '.2'};
  const {service} = bybitService('REGULAR_MARGIN', [[zero, bybitRaw], [second, zero]]);
  const positions = await service.getFuturesPositions();
  assert.deepEqual(positions.map(p => [p.positionId, p.positionAmt]), [
    ['BTCUSDT:2', '-0.1'], ['BTCUSDT:1', '0.2'],
  ]);
});
test('Bybit isolated ignores numeric account-wide fields even when API populates them',async()=>{
 const {service}=bybitService('ISOLATED_MARGIN');const a=await service.getFuturesAccountInfo();
 for(const key of ['totalWalletBalance','totalUnrealizedProfit','totalMarginBalance','availableBalance','maxWithdrawAmount'])assert.equal(a[key],null);
 assert.equal(a.totalAssets,100);assert.equal(a.marginFacts.maintenanceMargin,null);assert.equal(a.marginFacts.nativeRatio.value,null);
});
test('Bybit repeated pagination fails instead of silently truncating',async()=>{
 const {service}=bybitService();const get=service.client.get;service.client.get=async(u,c)=>{const r=await get(u,c);if(u.startsWith('/v5/position/list'))r.data.result.nextPageCursor='repeated';return r;};
 await assert.rejects(service.getFuturesPositions(),/分页游标/);
});
test('Binance spot valuation failure does not become zero total assets',async()=>{
 const {BinanceService}=require('../dist/main/services/binance');const s=new BinanceService();s.getSpotBalances=async()=>[{asset:'ASSET',total:2}];
 s.futuresClient={get:async(path)=>({data:path.endsWith('accountConfig')?{multiAssetsMargin:false}:{totalMarginBalance:'100',totalMaintMargin:'3'}})};
 const a=await s.getFuturesAccountInfo();assert.equal(a.totalMarginBalance,100);assert.equal(a.spotTotalUSDT,null);assert.equal(a.totalAssets,null);assert.equal(a.marginFacts.maintenanceMargin,3);
});
test('OKX skips zero positions, caches public specs and refreshes for a new active instrument', async () => {
  const {OKXService} = require('../dist/main/services/okx');
  const service = new OKXService();
  const zero = {...raw, instId: 'ZERO-USDT-SWAP', pos: '0', markPx: ''};
  assert.throws(() => okx(zero, spec), {message: '持仓数量或价格无效'});
  const eth = {...raw, instId: 'ETH-USDT-SWAP', posId: 'synthetic-2', pos: '5'};
  let positions = [zero, raw];
  let specs = 0;
  service.client = {get: async (path, config) => {
    if (path === '/api/v5/public/instruments?instType=SWAP') {
      assert.equal(config.headers, undefined);
      specs++;
      const data = [{instId: raw.instId, ...spec}];
      if (specs > 1) data.push({instId: eth.instId, ...spec, ctValCcy: 'ETH', ctVal: '.1'});
      return {data: {code: '0', data}};
    }
    assert.equal(path, '/api/v5/account/positions?instType=SWAP');
    return {data: {code: '0', data: positions}};
  }};
  const read = async () => (await service.getFuturesPositions()).map(p => [p.symbol, p.positionAmt]);
  assert.deepEqual(await read(), [['BTCUSDT', '-0.2']]);
  assert.deepEqual(await read(), [['BTCUSDT', '-0.2']]);
  assert.equal(specs, 1);
  positions = [zero, eth];
  assert.deepEqual(await read(), [['ETHUSDT', '-0.5']]);
  assert.equal(specs, 2);
});
