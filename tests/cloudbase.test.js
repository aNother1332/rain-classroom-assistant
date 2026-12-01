import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { PgStore, createPgGateway } from '../server/store-pg.js';
import { verifyCloudIdentity } from '../server/cloud-identity.js';
import { createApplication } from '../server/index.js';
import WebSocket from 'ws';

const secret='d'.repeat(64), appId='wx-test-app';
const migration=readFileSync(new URL('../cloudbase/migrations/20261030170000_rain_backend.sql',import.meta.url),'utf8');
test('official PG client constructs the gateway RPC with a server-only credential', async () => {
  let request;
  const client = createPgGateway({ TCB_ENV: 'environment-test', CLOUDBASE_APIKEY: 'server-secret' }, async (url, options) => {
    request = { url: String(url), options };
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const result = await client.rpc('rain_store', { p_op: 'health' });
  assert.equal(result.error, null);assert.deepEqual(result.data, { ok: true });
  assert.equal(request.url, 'https://environment-test.api.tcloudbasegateway.com/v1/rdb/rest/rpc/rain_store');
  assert.equal(request.options.headers.get('Authorization'), 'Bearer server-secret');
  assert.equal(request.options.redirect, 'error');
});
async function fixture(){
  const pg=new PGlite();
  await pg.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
  await pg.exec(migration);
  const rdb={rpc:async (_name,args)=>{
    const {rows}=await pg.query('SELECT public.rain_store($1,$2,$3,$4,$5,$6,$7,$8) AS result',Object.values(args));
    return {data:rows[0].result,error:null};
  }};
  return {pg,store:new PgStore({SESSION_MASTER_KEY:secret},rdb),rdb};
}
test('cloud identity assertions require the signed app, freshness and verified signature',()=>{
  const iat=Date.now(), identity={openid:'openid',appid:appId,iat};
  const payload=Buffer.from(JSON.stringify(identity)).toString('base64url');
  const signature=createHmac('sha256',secret).update(payload).digest('base64url');
  const token=`${payload}.${signature}`;
  assert.equal(verifyCloudIdentity(token,secret,appId,iat),'wx:openid');
  assert.throws(()=>verifyCloudIdentity(token,secret,'other-app',iat),e=>e.code==='INVALID_ASSERTION');
  assert.throws(()=>verifyCloudIdentity(token,secret,appId,iat+121000),e=>e.code==='INVALID_ASSERTION');
  assert.throws(()=>verifyCloudIdentity(token,secret+'other',appId,iat),e=>e.code==='INVALID_ASSERTION');
});
test('PostgreSQL quota is atomic, capped at ten even if caller requests more, and shared by store instances',async()=>{
  const {pg,store,rdb}=await fixture();
  try{
    const second=new PgStore({SESSION_MASTER_KEY:secret},rdb);
    const reservations=await Promise.allSettled(Array.from({length:12},(_,i)=>(i%2?store:second).reserve('u','job-'+i,999)));
    assert.equal(reservations.filter(x=>x.status==='fulfilled').length,10);
    assert.equal(await second.used('u'),10);
    await store.finish('u','job-0',{answer:'preserved'});
    assert.equal((await second.reserve('u','job-0',10)).cached.answer,'preserved');
    await store.refund('u','job-1');assert.equal(await second.used('u'),9);
    await second.reserve('u','retry-after-refund',10);
    assert.equal(await store.used('other-user'),0);
    await store.reserve('u','nextday',10,'2099-01-01');assert.equal(await store.used('u','2099-01-01'),1);
  }finally{await pg.close();}
});
test('PostgreSQL vault survives service instance changes; client roles cannot read secrets or invoke server RPC',async()=>{
  const {pg,store,rdb}=await fixture();
  try{
    await store.put('a','lesson:one',{cookie:'private-cookie'});
    await store.put('a','lesson:two',{value:2});await store.put('b','lesson:one',{value:3});
    const next=new PgStore({SESSION_MASTER_KEY:secret},rdb);
    assert.deepEqual(await next.get('a','lesson:one'),{cookie:'private-cookie'});
    assert.equal(await next.get('other','lesson:one'),null);
    const token=await store.session('a');assert.equal(await next.identify(token),'a');await next.logout(token);
    await assert.rejects(store.identify(token),e=>e.code==='AUTH_REQUIRED');
    const {rows}=await pg.query('SELECT value FROM public.rain_vault');assert.ok(!JSON.stringify(rows).includes('private-cookie'));
    await next.deletePrefix('a','lesson:');assert.equal(await store.get('a','lesson:two'),null);assert.deepEqual(await store.get('b','lesson:one'),{value:3});
    await pg.exec('SET ROLE anon');
    await assert.rejects(pg.query('SELECT * FROM public.rain_vault'),/permission denied/);
    await assert.rejects(pg.query("SELECT public.rain_store('health','','','','','',10,0)"),/permission denied/);
    await pg.exec('RESET ROLE');
  }finally{await pg.close();}
});
test('deployed HTTP contracts await PG persistence, use canonical questions and never expose platform headers',async()=>{
  const {pg,store}=await fixture();
  const env={SESSION_MASTER_KEY:secret,WX_APP_ID:appId,CLOUD_AUTH_SECRET:secret};
  const app=createApplication(env,{store});
  await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
  const base=`http://127.0.0.1:${app.server.address().port}`;
  const token=await store.session('wx:student');
  const post=async(path,data={},credential=token)=>{
    const response=await fetch(base+path,{method:'POST',headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json','x-cloudbase-context':'platform-secret-context'},body:JSON.stringify(data)});
    return {status:response.status,data:await response.json()};
  };
  try{
    await store.put('wx:student','accounts',[{id:'yuketang:student',node:'yuketang',userId:'student',cookie:'private',profile:{name:'Student'}}]);
    await store.put('wx:student','lesson:yuketang:student:lesson',{id:'lesson',questions:{q:{id:'q',published:true,text:'canonical',options:[],images:[]}}});
    const accounts=await post('/rain/accounts');assert.equal(accounts.data.accounts[0].profile.name,'Student');assert.ok(!JSON.stringify(accounts).includes('private'));
    const questions=await post('/rain/questions',{accountId:'yuketang:student',lessonId:'lesson'});assert.equal(questions.data.questions[0].text,'canonical');
    const payload=Buffer.from(JSON.stringify({appid:appId,openid:'native-user',iat:Date.now()})).toString('base64url');
    const assertion=payload+'.'+createHmac('sha256',secret).update(payload).digest('base64url');
    const auth=await post('/auth/cloudbase',{assertion},'');assert.equal(auth.status,200);assert.equal(await store.identify(auth.data.token),'wx:native-user');
    assert.equal((await post('/auth/cloudbase',{openid:'forged'},'')).status,401);
    const health=await fetch(base+'/health',{headers:{'x-cloudbase-context':'platform-secret-context'}});assert.deepEqual(await health.json(),{ok:true});
  }finally{await new Promise(r=>app.wss.close(r));await new Promise(r=>app.server.close(r));await pg.close();}
});

test('different WeChat users cannot list, read, delete, poll or open each other’s rain accounts', async () => {
  const {pg,store}=await fixture();
  const app=createApplication({SESSION_MASTER_KEY:secret,WX_APP_ID:appId,CLOUD_AUTH_SECRET:secret},{store});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${app.server.address().port}`;
  const post=async(path,token,data={})=>{
    const response=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(data)});
    return {status:response.status,data:await response.json()};
  };
  const login=async(openid)=>{
    const payload=Buffer.from(JSON.stringify({appid:appId,openid,iat:Date.now()})).toString('base64url');
    const assertion=payload+'.'+createHmac('sha256',secret).update(payload).digest('base64url');
    const result=await post('/auth/cloudbase','',{assertion,openid:'ignored-client-identity',uid:'wx:alice'});
    assert.equal(result.status,200);
    return result.data.token;
  };
  try {
    const alice=await login('alice'),bob=await login('bob'),newUser=await login('new-user');
    assert.equal(await store.identify(bob),'wx:bob');
    for(const name of ['alice','bob']) {
      await store.put('wx:'+name,'accounts',[{id:'yuketang:'+name,node:'yuketang',userId:name,cookie:name+'-secret-cookie',profile:{name}}]);
      await store.put('wx:'+name,'lesson:yuketang:'+name+':shared-lesson',{id:'shared-lesson',questions:{q:{id:'q',published:true,text:name+'-question'}}});
    }
    await store.put('wx:alice','flow:alice-flow',{node:'yuketang',token:'private-login-ticket',expires:Date.now()+60000});
    assert.deepEqual((await post('/rain/accounts',newUser)).data.accounts,[]);
    const aliceAccounts=await post('/rain/accounts',alice);
    const bobAccounts=await post('/rain/accounts',bob,{uid:'wx:alice',openid:'alice'});
    assert.equal(aliceAccounts.data.accounts[0].profile.name,'alice');
    assert.equal(bobAccounts.data.accounts[0].profile.name,'bob');
    assert.ok(!JSON.stringify(bobAccounts).includes('alice'));
    assert.ok(!JSON.stringify(aliceAccounts).includes('secret-cookie'));
    const stolen={accountId:'yuketang:alice',lessonId:'shared-lesson',uid:'wx:alice'};
    const forbidden=await post('/rain/questions',bob,stolen);
    assert.equal(forbidden.status,401);
    assert.equal(forbidden.data.error.code,'RAIN_AUTH_REQUIRED');
    const own=await post('/rain/questions',bob,{...stolen,accountId:'yuketang:bob'});
    assert.equal(own.data.questions[0].text,'bob-question');
    assert.equal((await post('/rain/qr/poll',bob,{flow:'alice-flow'})).data.error.code,'FLOW_EXPIRED');
    await post('/rain/account/delete',bob,{accountId:'yuketang:alice',uid:'wx:alice'});
    assert.equal((await post('/rain/accounts',alice)).data.accounts.length,1);
    assert.equal((await post('/rain/accounts',bob)).data.accounts.length,1);
    const ws=new WebSocket(base.replace('http:','ws:')+'/live');
    const socketError=await new Promise((resolve,reject)=>{
      const timeout=setTimeout(()=>{ws.terminate();reject(new Error('Cross-user WebSocket rejection timed out'));},3000);
      ws.on('open',()=>ws.send(JSON.stringify({...stolen,token:bob})));
      ws.on('message',data=>{clearTimeout(timeout);resolve(JSON.parse(data.toString()));});
      ws.on('error',reject);
    });
    assert.equal(socketError.type,'error');
    assert.match(socketError.message,/绑定雨课堂/);
    ws.close();
  } finally {
    for(const client of app.wss.clients) client.terminate();
    await new Promise(resolve=>app.wss.close(resolve));
    await new Promise(resolve=>app.server.close(resolve));
    await pg.close();
  }
});
