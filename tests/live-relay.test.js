import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createRequire } from 'node:module';
import { LiveRelay } from '../server/live-relay.js';
import { createApplication } from '../server/index.js';
import { Store } from '../server/store.js';
const {handle}=createRequire(import.meta.url)('../cloudfunctions/rain-auth/bridge.js');
const createRelaySocket=createRequire(import.meta.url)('../miniprogram/utils/live-relay.js');
const preferredLive=createRequire(import.meta.url)('../miniprogram/utils/preferred-live.js');
const flush=()=>new Promise(resolve=>setImmediate(resolve));

test('a working native classroom socket requires no function polling',async()=>{
  const handlers={};let polls=0,sends=0,closes=0;
  const native={onOpen:f=>{handlers.open=f;},onMessage:f=>{handlers.message=f;},onError:f=>{handlers.error=f;},onClose:f=>{handlers.close=f;},send:()=>{sends++;},close:()=>{closes++;}};
  const socket=preferredLive(async()=>{polls++;},async()=>native,e=>e);
  socket.onOpen(()=>socket.send({data:'own-auth'}));
  await flush();handlers.open();assert.equal(sends,1);assert.equal(polls,0);
  socket.close();assert.equal(closes,1);
});

test('native connection failure falls back once, while quota exhaustion does not switch channels',async()=>{
  let starts=0,finishPoll;
  const socket=preferredLive(async path=>{
    if(path==='/live/start'){starts++;return {stream:'own'};}
    if(path==='/live/poll')return new Promise(resolve=>{finishPoll=resolve;});
    return {closed:true};
  },async()=>{throw Error('native unavailable');},e=>e);
  socket.onOpen(()=>socket.send({data:JSON.stringify({accountId:'own',lessonId:'one'})}));
  await flush();assert.equal(starts,1);socket.close();finishPoll({closed:true,frames:[]});await flush();
  let fallbackCalls=0,quotaErrors=0;
  const limited=preferredLive(async()=>{fallbackCalls++;},async()=>{throw {code:'ENV_QUOTA_EXCEEDED'};},e=>e);
  limited.onError(e=>{if(e.code==='ENV_QUOTA_EXCEEDED')quotaErrors++;});
  await flush();assert.equal(quotaErrors,1);assert.equal(fallbackCalls,0);
});

test('leaving the classroom during relay startup closes the eventual server stream',async()=>{
  let finishStart,stops=0;
  const socket=createRelaySocket(async(path)=>{
    if(path==='/live/start')return new Promise(resolve=>{finishStart=resolve;});
    if(path==='/live/stop'){stops++;return {closed:true};}
    throw Error('polling must not start after page hide');
  });
  const pending=socket.send({data:JSON.stringify({accountId:'own',lessonId:'one'})});
  socket.close();finishStart({stream:'late-stream'});await pending;
  assert.equal(stops,1);
});

test('relay replays missed frames, isolates users, wakes long polls and cleans idle upstreams',async()=>{
  let socket,closes=0;
  const relay=new LiveRelay(s=>{socket=s;s.on('close',()=>closes++);},{waitMs:20});
  try {
    const {stream}=relay.start('owner',{requestId:'one'},'token');
    assert.equal(relay.start('owner',{requestId:'one'},'token').stream,stream);
    await assert.rejects(relay.poll('other',stream),e=>e.code==='LIVE_GONE');
    assert.throws(()=>relay.stop('other',stream),e=>e.code==='LIVE_GONE');
    const pending=relay.poll('owner',stream,0);
    socket.send('{"type":"ready"}');
    assert.equal((await pending).frames[0].seq,1);
    assert.equal((await relay.poll('owner',stream,0)).frames[0].seq,1,'lost responses can be replayed');
    for(let i=0;i<150;i++)socket.send(JSON.stringify({type:'event',i}));
    const caughtUp=await relay.poll('owner',stream,1);
    assert.equal(caughtUp.resync,true);assert.ok(caughtUp.frames.length<=128);
    relay.stop('owner',stream);assert.equal(closes,1);
    assert.equal((await relay.poll('owner',stream,151)).closed,true);
  } finally {relay.close();}
});

test('real HTTP relay preserves classroom events and rejects a different caller using another user token',async()=>{
  const store=new Store(':memory:','a'.repeat(64));
  const env={WX_APP_ID:'wx-test',CLOUD_AUTH_SECRET:'test-bridge-secret-'.repeat(3)};
  let upstream;
  const lesson={token:'official-class-token',questions:{}};
  store.put('wx:owner','lesson:a:one',lesson);
  const app=createApplication(env,{store,liveRelayOptions:{waitMs:10},rain:{lesson:async(uid)=>{
    if(uid!=='wx:owner')throw Error('wrong caller');
    return {a:{node:'yuketang',cookie:'private-cookie',userId:'own-id',profile:{}},l:lesson};
  }},openUpstream:()=>{
    upstream=new EventEmitter();upstream.readyState=1;
    upstream.send=raw=>{if(JSON.parse(raw).op==='hello')queueMicrotask(()=>upstream.emit('message',Buffer.from('{"op":"hello","status":true,"timeline":[{"type":"problem","prob":"q","dt":100,"body":"已发布题干"}]}')));};
    upstream.close=()=>{if(upstream.readyState!==3){upstream.readyState=3;upstream.emit('close');}};
    queueMicrotask(()=>upstream.emit('open'));return upstream;
  }});
  app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
  const base='http://127.0.0.1:'+app.server.address().port;
  const owner=store.session('wx:owner');
  const victim=store.session('wx:victim');
  const relay=(data,OPENID='owner',token=owner)=>handle({mode:'request',...data,token},{OPENID,APPID:'wx-test'},env,
    (url,options)=>fetch(base+new URL(url).pathname,options));
  try {
    const denied=await relay({path:'/live/start',data:{accountId:'a',lessonId:'one'}},'owner',victim);
    assert.equal(denied.statusCode,401);assert.equal(denied.data.error.code,'AUTH_REQUIRED');
    const started=await relay({path:'/live/start',data:{accountId:'a',lessonId:'one',requestId:'stable'}});
    assert.equal(started.statusCode,200);const stream=started.data.stream;
    let cursor=0,ready=false;
    for(let i=0;i<5&&!ready;i++){
      const polled=await relay({path:'/live/poll',data:{stream,cursor}});
      for(const f of polled.data.frames){cursor=f.seq;ready ||= JSON.parse(f.data).type==='ready';}
    }
    assert.equal(ready,true);
    assert.equal(store.get('wx:owner','lesson:a:one').questions.q.text,'已发布题干');
    assert.equal(store.get('wx:owner','lesson:a:one').questions.q.published,true);
    upstream.emit('message',Buffer.from('{"op":"slide","page":7}'));
    const event=await relay({path:'/live/poll',data:{stream,cursor}});
    assert.ok(event.data.frames.some(f=>JSON.parse(f.data).event?.page===7));
    const cross=await relay({path:'/live/poll',data:{stream,cursor}},'victim',victim);
    assert.equal(cross.statusCode,410);
    assert.equal((await relay({path:'/live/stop',data:{stream}})).statusCode,200);
  } finally {app.liveRelay.close();app.server.closeAllConnections();await new Promise(resolve=>app.server.close(resolve));store.close();}
});
