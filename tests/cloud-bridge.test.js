import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { verifyCloudIdentity } from '../server/cloud-identity.js';

const require=createRequire(import.meta.url);
const {handle}=require('../cloudfunctions/rain-auth/bridge.js');
const env={WX_APP_ID:'wx-test',CLOUD_AUTH_SECRET:'bridge-test-secret-'.repeat(3)};
const identity={OPENID:'owner',APPID:'wx-test'};

test('function transport still obtains a QR when native callContainer always fails with 102002',async()=>{
  const config={apiBase:'https://service.example.invalid',cloudEnv:'env-test',cloudService:'rain-backend',cloudAuthFunction:'rain-auth',cloudTransport:'function'};
  const values=new Map(),requests=[];
  const module={exports:{}};
  vm.runInNewContext(readFileSync(new URL('../miniprogram/utils/api.js',import.meta.url),'utf8'),{
    module,setTimeout,clearTimeout,require:()=>config,
    wx:{getStorageSync:k=>values.get(k),setStorageSync:(k,v)=>values.set(k,v),removeStorageSync:k=>values.delete(k),
      cloud:{callContainer:async()=>{throw {errCode:102002,errMsg:'cloud.callContainer:fail system error. code: 102002'};},
        callFunction:async options=>{requests.push(options);return {result:options.data?.mode==='request'
          ? {statusCode:200,data:options.data.path==='/auth/cloudbase'?{token:'a'.repeat(64)}:{qrImage:'data:image/png;base64,AA',qrContent:'official-qr',flow:'own-flow'}}
          :{assertion:'platform-signed-identity'}};}},
      request:()=>{throw Error('A production mini program cannot fall back to a blocked public URL');}},
  });
  const qr=await module.exports.call('/rain/qr/start',{node:'yuketang'});
  assert.equal(qr.qrContent,'official-qr');
  assert.equal(requests.at(-1).data.path,'/rain/qr/start');
  assert.equal(requests.at(-1).data.token,'a'.repeat(64));
});

test('environment quota exhaustion makes one attempt, stops other requests and stays concise',async()=>{
  const config={apiBase:'https://service.example.invalid',cloudEnv:'env-test',cloudService:'rain-backend',cloudAuthFunction:'rain-auth',cloudTransport:'function'};
  const values=new Map([['backend-id',config.apiBase+':'+config.cloudEnv],['app-token','a'.repeat(64)]]);
  let invocations=0;const module={exports:{}};
  vm.runInNewContext(readFileSync(new URL('../miniprogram/utils/api.js',import.meta.url),'utf8'),{
    module,setTimeout,clearTimeout,require:()=>config,
    wx:{getStorageSync:k=>values.get(k),setStorageSync:(k,v)=>values.set(k,v),removeStorageSync:k=>values.delete(k),
      cloud:{callFunction:async()=>{invocations++;throw {errCode:-1,errMsg:'cloud.callFunction:fail Error: errCode: -501003 exceed request limit | errMsg: Request exceeded the limit https://docs.cloudbase.net/error-code/basic/EXCEED_REQUEST_LIMIT'};}}},
  });
  await assert.rejects(module.exports.call('/rain/accounts'),e=>e.code==='ENV_QUOTA_EXCEEDED'&&e.message.length<100);
  assert.equal(invocations,1,'quota errors must never trigger an immediate retry');
  await assert.rejects(module.exports.call('/bb/status'),e=>e.code==='ENV_QUOTA_EXCEEDED');
  assert.equal(invocations,1,'another page must respect the same circuit breaker');
  assert.equal(module.exports.canAutoRefresh(),false);
});

test('relay derives identity from WXContext, overwrites auth assertions, and has a fixed route allowlist',async()=>{
  let request;
  const fetcher=async(url,options)=>{request={url,options};return Response.json({token:'own-session'});};
  const reply=await handle({mode:'request',path:'/auth/cloudbase',url:'http://127.0.0.1',data:{assertion:'forged',openid:'victim'}},identity,env,fetcher);
  assert.equal(reply.statusCode,200);
  assert.equal(verifyCloudIdentity(JSON.parse(request.options.body).assertion,env.CLOUD_AUTH_SECRET,env.WX_APP_ID),'wx:owner');
  assert.match(request.url,/^https:\/\/rain-backend-[^/]+\/auth\/cloudbase$/);
  assert.equal(verifyCloudIdentity(request.options.headers['X-Rain-Identity'],env.CLOUD_AUTH_SECRET,env.WX_APP_ID),'wx:owner');
  let fetched=false;
  for(const path of ['/internal/bb/tick','https://attacker.invalid','/../internal/bb/tick','/health?dump=headers']) {
    const r=await handle({mode:'request',path},identity,env,async()=>{fetched=true;});
    assert.equal(r.statusCode,400);
  }
  assert.equal(fetched,false);
  await assert.rejects(handle({mode:'request',path:'/config',openid:'owner'},{},env,fetcher),/仅允许/);
});

test('relay preserves application failures, rejects non-JSON responses, and never exposes upstream secrets',async()=>{
  const reply=await handle({mode:'request',path:'/bb/status'},identity,env,async()=>Response.json({error:{code:'AUTH_REQUIRED',message:'请重新登录'}},{status:401}));
  assert.equal(reply.statusCode,401);assert.equal(reply.data.error.code,'AUTH_REQUIRED');
  const html=await handle({mode:'request',path:'/config'},identity,env,async()=>new Response('<html>private deployment details</html>',{status:502}));
  assert.equal(html.data.error.code,'UPSTREAM_FORMAT');assert.ok(!JSON.stringify(html).includes('private'));
  const unreachable=await handle({mode:'request',path:'/config'},identity,env,async()=>{throw Error('private secret-bearing error');});
  assert.equal(unreachable.data.error.code,'BACKEND_UNAVAILABLE');assert.ok(!JSON.stringify(unreachable).includes('secret-bearing'));
});
