import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {Store} from '../server/store.js';
import {ClassWatch} from '../server/class-watch.js';
import {getWeek,teachingDay,windows,nextWindow,nextPollTime} from '../server/class-watch-calendar.js';
import {parseMeetings} from '../server/class-watch-tis.js';

const date=(day,time)=>Date.parse(day+'T'+time+(time.length===5?':00':'')+'+08:00');
test('small-period start and end windows merge and full mode includes the break',()=>{
  const day='2026-11-30';
  assert.deepEqual(windows(day,0,'edges'),[['07:50','08:10'],['08:40','09:10'],['09:40','10:00']]
    .map(pair=>pair.map(time=>date(day,time))));
  assert.deepEqual(windows(day,0,'full'),[[date(day,'07:50'),date(day,'10:00')]]);
  assert.equal(nextWindow(date(day,'08:11'),null,{'manual:1:0':'edges'}),date(day,'08:40'));
  assert.equal(getWeek(day,null,{}).rows.length,5);
});
test('TIS rule follows its week bitmap and official makeup dates',()=>{
  const meetings=parseMeetings([{KEY:'xq5_1',KSJC:'1',JSJC:'2',ZC:'0001',RWH:'example',SKSJ:'电路\n教室'}]);
  const schedule={term:'2026-fall',meetings};
  assert.deepEqual(teachingDay('2026-09-20'),{week:3,weekday:5});
  assert.equal(teachingDay('2026-09-25'),null);
  const makeup=getWeek('2026-09-20',schedule,{}).rows[0].cells[6];
  assert.deepEqual(makeup.courses,['电路']);
  assert.equal(getWeek('2026-09-25',schedule,{[makeup.keys[0]]:'full'}).rows[0].cells[4].mode,'off');
});
test('term week navigation uses calendar Mondays and stays within the teaching term',()=>{
  const first=getWeek('2026-09-03',null,{});
  const last=getWeek('2027-01-04',null,{});
  assert.equal(first.weekNumber,1);
  assert.equal(first.hasPrevious,false);
  assert.equal(getWeek('2026-11-28',null,{}).weekNumber,12);
  assert.equal(last.weekNumber,16);
  assert.equal(last.hasNext,false);
});

test('setup requires school timetable, an owned Rain account, a successful test, and a separate notice consent',async()=>{
  const store=new Store(':memory:','b'.repeat(64));
  try {
    const uid='wx:owner', sent=[];
    const rain={summaries:async()=>[{id:'rain-account'}],account:async(_uid,id)=>{
      if(id!=='rain-account')throw Error('unknown account');
    }};
    const wechat={ready:true,id:'template',send:async(_uid,_title,_at,test)=>{
      sent.push(test);
      return 'wechat';
    }};
    const watch=new ClassWatch(store,rain,{}, {wechat});
    await assert.rejects(watch.testWechat(uid,'rain-account'),/同步学校课表/);
    assert.deepEqual((await watch.view(uid)).days,[]);
    store.put(uid,'bb:profile',{sid:'student',schoolPassword:'fixture'});
    store.put(uid,'class-watch:timetable',{sid:'student',attemptedAt:Date.now(),schedule:{term:'2026-fall',meetings:[]}});
    assert.throws(()=>watch.addConsent(uid),/测试通知/);
    await assert.rejects(watch.testWechat(uid,'foreign'),/unknown account/);
    await watch.testWechat(uid,'rain-account');
    const tested=await watch.view(uid);
    assert.deepEqual(sent,[true]);
    assert.equal(tested.tested,true);
    assert.equal(tested.wechatAvailable,0);
    assert.deepEqual(tested.days,[]);
    watch.addConsent(uid);
    const configured=await watch.view(uid);
    assert.equal(configured.days.length,7);
    assert.equal(configured.configured,true);
    store.put(uid,'bb:profile',{sid:'student'});
    assert.deepEqual((await watch.view(uid)).days,[]);
  } finally {store.close();}
});

test('worker stops without consent and does not create a second notification for an already processed lesson',async()=>{
  const store=new Store(':memory:','b'.repeat(64));
  try {
    const looked=[],sent=[];
    const rain={lessons:async(uid,id)=>{looked.push([uid,id]);return [{id:'lesson',title:'电路'},{id:'already',officialJoined:true}];}};
    const wechat={ready:true,id:'template',send:async(_uid,title)=>{sent.push(title);return 'wechat';}};
    const watch=new ClassWatch(store,rain,{}, {wechat});
    const uid='wx:owner',at=date('2026-11-30','08:00');
    store.put(uid,'class-watch:state',{term:'2026-fall',accountId:'rain-account',tested:true,configured:true,rules:{'manual:1:0':'edges'}});
    store.put(uid,'bb:profile',{sid:'student',schoolPassword:'fixture'});
    store.put(uid,'class-watch:timetable',{sid:'student',schedule:{term:'2026-fall',meetings:[]}});
    watch.reschedule(uid,at);
    await watch.tick(at);
    assert.deepEqual(looked,[]);
    watch.addConsent(uid);
    watch.reschedule(uid,at);
    await watch.tick(at);
    await watch.tick(at+30000);
    assert.deepEqual(looked,[[uid,'rain-account']]);
    assert.deepEqual(sent,['电路']);
    assert.equal(store.db.prepare('SELECT state FROM class_watch_notice').get().state,'wechat');
    watch.addConsent(uid);
    watch.reschedule(uid,at+30000);
    await watch.tick(at+30000);
    assert.equal(looked.length,2);
    assert.equal(sent.length,1);
  } finally {store.close();}
});

test('full scans use 90 seconds between edges and resume 30 seconds at the next edge',()=>{
  const day='2026-11-30';
  const rules={'manual:1:0':'full'};
  const expectNext=(from,to)=>assert.equal(nextPollTime(date(day,from),null,rules),date(day,to));
  expectNext('08:05:00','08:05:30');
  expectNext('08:09:30','08:11:00');
  expectNext('08:20:00','08:21:30');
  expectNext('08:39:20','08:40:00');
  expectNext('08:52:00','08:52:30');
  expectNext('09:38:40','09:40:00');
  assert.equal(nextPollTime(date(day,'08:09:30'),null,{'manual:1:0':'edges'}),date(day,'08:40'));
});

test('home status verifies the configured account, and applies the four-notification limit',async()=>{
  const store=new Store(':memory:','b'.repeat(64));
  try {
    const uid='wx:owner',sent=[];
    let accounts=[];
    const rain={summaries:async()=>accounts};
    const wechat={ready:true,id:'class-template',send:async(_uid,title)=>{sent.push(title);return 'wechat';}};
    const watch=new ClassWatch(store,rain,{}, {wechat});
    assert.equal((await watch.homeStatus(uid)).configured,false);
    store.put(uid,'class-watch:state',{term:'2026-fall',accountId:'rain-account',tested:true,configured:true,rules:{}});
    store.put(uid,'bb:profile',{sid:'student',schoolPassword:'fixture'});
    store.put(uid,'class-watch:timetable',{sid:'student',schedule:{term:'2026-fall',meetings:[]}});
    assert.equal((await watch.homeStatus(uid)).configured,false);
    accounts=[{id:'rain-account'}];
    for(let i=0;i<6;i++)watch.addConsent(uid);
    assert.deepEqual(await watch.homeStatus(uid),{
      configured:true,tested:true,hasSchedule:true,wechatAvailable:4,wechatLimit:4,templateId:'class-template',
    });
    assert.equal((await watch.homeStatus('wx:other')).configured,false);
    store.put(uid,watch.consentKey,12);
    assert.equal((await watch.homeStatus(uid)).wechatAvailable,4);
    for(let i=0;i<5;i++)await watch.deliver(uid,{title:'电路'});
    assert.deepEqual(sent,['电路','电路','电路','电路']);
    assert.equal((await watch.homeStatus(uid)).wechatAvailable,0);
    store.put(uid,'bb:profile',{sid:'student'});
    assert.equal((await watch.homeStatus(uid)).hasSchedule,false);
  } finally {store.close();}
});

test('definitely rejected notices restore credit and unknown outcomes consume one credit',async()=>{
  const store=new Store(':memory:','b'.repeat(64));
  try {
    const uid='wx:owner',sent=[];
    let output;
    const wechat={send:async(_uid,title)=>{sent.push(title);return output;}};
    const watch=new ClassWatch(store,{}, {}, {wechat});
    for(const [outcome,balance] of [['rejected',4],['unknown',3],['unsubscribed',0]]){
      output=outcome;
      sent.length=0;
      store.put(uid,watch.consentKey,4);
      assert.equal(await watch.deliver(uid,{title:'电路'}),outcome);
      assert.equal(store.get(uid,watch.consentKey),balance);
      assert.deepEqual(sent,['电路']);
    }
  } finally {store.close();}
});

test('unlink stops the reminder job, keeps course choices, and blocks a pending test from rebinding',async()=>{
  const store=new Store(':memory:','b'.repeat(64));
  try {
    const uid='wx:owner', at=date('2026-11-30','08:00'), rules={'manual:1:0':'edges'};
    let acceptTest;
    const wechat={ready:true,id:'class-template',send:()=>new Promise(resolve=>{acceptTest=resolve;})};
    const rain={account:async()=>{},summaries:async()=>[{id:'rain-account'}]};
    const watch=new ClassWatch(store,rain,{}, {wechat});
    store.put(uid,'class-watch:state',{term:'2026-fall',accountId:'rain-account',tested:true,configured:true,rules});
    store.put(uid,'bb:profile',{sid:'student',schoolPassword:'fixture'});
    store.put(uid,'class-watch:timetable',{sid:'student',schedule:{term:'2026-fall',meetings:[]}});
    watch.addConsent(uid);
    watch.reschedule(uid,at);
    assert.ok(store.db.prepare('SELECT due FROM class_watch_due WHERE uid=?').get(uid));
    const pending=watch.testWechat(uid,'rain-account');
    await Promise.resolve();
    assert.throws(()=>watch.unbind(uid,'different-account'),/检测账号已变更/);
    assert.deepEqual(watch.unbind(uid,'rain-account'),{ok:true});
    acceptTest('wechat');
    await assert.rejects(pending,/已解除绑定/);
    assert.equal((await watch.homeStatus(uid)).configured,false);
    assert.equal(watch.read(uid).accountId,'');
    assert.deepEqual(watch.read(uid).rules,rules);
    assert.equal(store.db.prepare('SELECT due FROM class_watch_due WHERE uid=?').get(uid),undefined);
  } finally {store.close();}
});

test('week gestures always center the rendered grid on release or cancellation before a week request',()=>{
  const module={exports:{}};
  runInNewContext(readFileSync(new URL('../miniprogram/pages/class-watch/week-gesture.wxs',import.meta.url),'utf8'),{module});
  const gesture=module.exports, state={}, dataset={next:true,previous:false,busy:false,reduced:false};
  const node={getState:()=>state,getDataset:()=>dataset};
  const paints=[],calls=[];
  const owner={
    selectComponent:(selector)=>selector==='.watch-scroll'?node:{setStyle:style=>paints.push(style)},
    callMethod:(name,value)=>calls.push([name,value.amount,paints.at(-1).transform]),
  };
  const event=(clientX,clientY)=>({instance:node,touches:[{clientX,clientY}],changedTouches:[{clientX,clientY}]});
  gesture.start(event(180,120),owner);
  gesture.move(event(152,122),owner);
  assert.equal(paints.at(-1).transform,'translate3d(-11px,0,0)');
  assert.equal(paints.at(-1).transition,'none');
  gesture.move(event(110,125),owner);
  assert.deepEqual(calls,[]);
  gesture.end(event(110,125),owner);
  assert.deepEqual(calls,[['commitWeekSwipe',7,'translate3d(0px,0,0)']]);
  assert.match(paints.at(-1).transition,/140ms/);
  assert.equal(paints.at(-1).transform,'translate3d(0px,0,0)');
  gesture.start(event(180,120),owner);
  gesture.move(event(240,122),owner);
  assert.equal(paints.at(-1).transform,'translate3d(11px,0,0)');
  gesture.end(event(240,122),owner);
  assert.equal(paints.at(-1).transform,'translate3d(0px,0,0)');
  assert.match(paints.at(-1).transition,/140ms/);
  assert.equal(calls.length,1);
  gesture.start(event(180,120),owner);
  gesture.move(event(133,122),owner);
  assert.equal(paints.at(-1).transform,'translate3d(-19px,0,0)');
  gesture.end(event(133,122),owner);
  assert.equal(paints.at(-1).transform,'translate3d(0px,0,0)');
  assert.equal(calls.length,1);
  const before=paints.length;
  gesture.start(event(180,120),owner);
  gesture.move(event(174,175),owner);
  gesture.end(event(174,175),owner);
  assert.equal(paints.length,before);
  gesture.start(event(180,120),owner);
  gesture.move(event(110,125),owner);
  gesture.cancel(event(110,125),owner);
  assert.equal(paints.at(-1).transform,'translate3d(0px,0,0)');
  assert.equal(calls.length,1);
  gesture.start(event(180,120),owner);
  gesture.move(event(110,125),owner);
  gesture.end({...event(110,125),changedTouches:[]},owner);
  assert.equal(paints.at(-1).transform,'translate3d(0px,0,0)');
  assert.equal(calls.length,1);
});


test('replacing a WeChat template preserves rules without carrying over its old grants',()=>{
  const store=new Store(':memory:','b'.repeat(64));
  try {
    const uid='wx:owner',rules={'manual:1:0':'edges'};
    store.put(uid,'class-watch:state',{term:'2026-fall',accountId:'rain-account',tested:true,configured:true,rules});
    store.put(uid,'bb:profile',{sid:'student',schoolPassword:'fixture'});
    store.put(uid,'class-watch:timetable',{sid:'student',schedule:{term:'2026-fall',meetings:[]}});
    store.put(uid,'class-watch:wechat',3);
    const previous=new ClassWatch(store,{}, {}, {wechat:{ready:true,id:'previous-template'}});
    assert.equal(previous.balance(uid),0);
    previous.addConsent(uid);
    const next=new ClassWatch(store,{}, {}, {wechat:{ready:true,id:'replacement-template'}});
    assert.equal(next.balance(uid),0);
    assert.deepEqual(next.read(uid).rules,rules);
    next.addConsent(uid);
    next.addConsent(uid);
    assert.equal(next.balance(uid),2);
    assert.equal(previous.balance(uid),1);
  } finally {store.close();}
});
