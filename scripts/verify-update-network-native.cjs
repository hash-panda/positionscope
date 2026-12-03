// Public release metadata and a small verification JSON only. No account/model APIs.
const {app,session,net}=require('electron');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {updateNetwork}=require('../dist/main/services/update-network');
const {installTarget,verifyReleaseRecord}=require('../dist/main/services/update-install');
const {LATEST_RELEASE_URL}=require('../dist/main/services/app-updates');
const {publicUpdateDiagnostics,readAfterPublicRateReset}=require('./update-http-diagnostics.cjs');
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'positionscope-network-smoke-'));
app.setPath('userData',profile);
const timeout=setTimeout(()=>{console.error('Public Electron update transport timed out');app.exit(1);},150000);
app.whenReady().then(async()=>{
 let stage='metadata',httpDiagnostics=null;
 try{
  const isolated=session.fromPartition('positionscope-update-transport-smoke'),io=updateNetwork(options=>{
   const request=net.request({...options,session:isolated});
   // Observe only the fixed public API URL; no credentials are added.
   if(options.url===LATEST_RELEASE_URL)request.on('response',response=>{httpDiagnostics=publicUpdateDiagnostics(response);});
   return request;
  });
  const metadata=await readAfterPublicRateReset(()=>{httpDiagnostics=null;return io.read(LATEST_RELEASE_URL,1024*1024);},()=>httpDiagnostics,Date.now,ms=>{
   console.log(JSON.stringify({stage:'metadata-backoff',wait_ms:ms,http_diagnostics:httpDiagnostics}));
   return new Promise(resolve=>setTimeout(resolve,ms));
  });
  const release=JSON.parse(metadata.toString('utf8'));
  stage='manifest';const target=installTarget('0.0.0',release,process.arch);
  stage='verification-record';const record=await io.read(target.verificationUrl,256*1024);stage='verify-record';verifyReleaseRecord(record,target,process.getSystemVersion());
  const asset=release.assets.find(a=>a.browser_download_url===target.verificationUrl);
  stage='stream-download';await io.download({...target,url:target.verificationUrl,size:asset.size,sha256:target.verificationHash},path.join(profile,'verified-public-record'),()=>{});
  const result={platform:process.platform,public_release_metadata:true,isolated_electron_session:true,https_redirect_download:true,stream_sha256:true,artifact:'verification JSON only',real_account_data:false};
  fs.mkdirSync('test-results',{recursive:true});fs.writeFileSync('test-results/update-network-native.json',JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result));
  clearTimeout(timeout);fs.rmSync(profile,{recursive:true,force:true});app.exit(0);
 }catch(error){console.error(JSON.stringify({stage,status:Number.isInteger(error?.status)?error.status:null,http_diagnostics:httpDiagnostics,category:['Update transport failed','Invalid update digest or size','Update not available','Invalid release record digest','Release not verified','Unsupported macOS version','Update checksum mismatch','Update host rejected'].find(x=>error?.message===x)||'transport_or_parse'}));clearTimeout(timeout);fs.rmSync(profile,{recursive:true,force:true});console.error('Public Electron update transport verification failed; response details withheld');app.exit(1);}
});
