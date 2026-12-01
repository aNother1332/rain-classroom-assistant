import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { Rain } from '../server/rain.js';
import { Store } from '../server/store.js';
import { ingestEvent } from '../server/events.js';

function classroomHarness(call, clock = Date) {
  let definition;
  const requirePage = createRequire(new URL('../miniprogram/pages/classroom/index.js',import.meta.url));
  const calls=[], patches=[], timers=new Map();let seq=0;
  const api={account:()=> 'yuketang:owner',id:()=>String(++seq),call:async(path,data)=>{calls.push(path);return call(path,data);},error:(p,e)=>p.setData({error:e.message})};
  vm.runInNewContext(readFileSync(new URL('../miniprogram/pages/classroom/index.js',import.meta.url),'utf8'),{
    Page:d=>{definition=d;},Date:clock,
    require:n=>n.includes('theme')?{withTheme:x=>x}:n.endsWith('/api')?api:requirePage(n),
    wx:{getStorageSync:()=>null,showToast(){}},setTimeout:f=>{timers.set(++seq,f);return seq;},clearTimeout:i=>timers.delete(i),
    setInterval:f=>{timers.set(++seq,f);return seq;},clearInterval:i=>timers.delete(i),
  });
  const page={...definition,data:structuredClone(definition.data),visible:true,setData(patch){
    patches.push(patch);
    for (const [key, value] of Object.entries(patch)) {
      const path = key.replace(/\[(\d+)\]/g, '.$1').split('.');
      const property = path.pop();
      const target = path.reduce((current, part) => current[part], page.data);
      target[property] = value;
    }
  }};
  let connections=0;page.connect=()=>{connections++;};
  return {page,calls,patches,timers,connections:()=>connections};
}
test('classroom initializes published questions and live connection without calling the broken PPT endpoints',async()=>{
  const h=classroomHarness(path=>{
    if(path==='/rain/questions')return {questions:[{id:'q',text:'老师发布的题目',published:true,options:[]}]};
    throw Error('PPT unavailable');
  });
  await h.page.initialize();
  assert.equal(h.page.data.questions.length,1);
  assert.equal(h.page.data.tab,'questions');
  assert.equal(h.page.initialized,true);
  assert.equal(h.connections(),1);
  assert.ok(!h.calls.includes('/rain/info')&&!h.calls.includes('/rain/presentation'));
});
test('probleminfo hydrates a published placeholder while preserving server timing, closing and manual state',()=>{
  const lesson={questions:{}};
  ingestEvent(lesson,{op:'unlockproblem',prob:'q',dt:1700000000,limit:60});
  ingestEvent(lesson,{op:'closeproblem',prob:'q'});
  ingestEvent(lesson,{op:'probleminfo',problem:{id:'q',type:2,body:'选出正确选项',options:{A:'甲',B:'乙'}}});
  assert.equal(lesson.questions.q.text,'选出正确选项');
  assert.equal(lesson.questions.q.options.length,2);
  assert.equal(lesson.questions.q.dt,1700000000);
  assert.equal(lesson.questions.q.published,true);
  assert.equal(lesson.questions.q.closed,true);
});
test('published questions hydrate server-side across multiple presentations, isolate a failed deck and keep newer live state',async()=>{
  const store=new Store(':memory:','b'.repeat(64));
  try {
    store.put('owner','accounts',[{id:'yuketang:owner',node:'yuketang'}]);
    store.put('owner','lesson:yuketang:owner:l',{id:'l',bearer:'private',questions:{q:{id:'q',published:true,closed:false,dt:10,limit:60}}});
    const rain=new Rain(store);let infoCalls=0,deckCalls=0;
    rain.info=async()=>{infoCalls++;return {presentationList:[{id:'broken'},{id:'valid'}]};};
    rain.call=async(_a,path)=>{
      deckCalls++;
      if(path.includes('broken'))throw Error('PPT unavailable');
      // A teacher close message arrives while the official request is in flight.
      const l=store.get('owner','lesson:yuketang:owner:l');ingestEvent(l,{op:'closeproblem',prob:'q'});store.put('owner','lesson:yuketang:owner:l',l);
      return {json:{code:0,data:{slides:[{problem:{id:'q',body:'正式题干',options:{A:'甲'}}},{problem:{id:'unpublished',body:'未发布题'}}]}}};
    };
    const result=await rain.questions('owner','yuketang:owner','l');
    assert.equal(result.questions.length,1);assert.equal(result.questions[0].text,'正式题干');assert.equal(result.questions[0].closed,true);
    assert.equal(result.syncPending,false);assert.equal(deckCalls,2);
    await rain.questions('owner','yuketang:owner','l');assert.equal(infoCalls,1);assert.equal(deckCalls,2);
    await assert.rejects(rain.questions('other','yuketang:owner','l'),e=>e.code==='RAIN_AUTH_REQUIRED');
  }finally{store.close();}
});
test('question metadata arriving before publication stays hidden until a real unlock event',async()=>{
  const store=new Store(':memory:','b'.repeat(64));
  try {
    const l={id:'l',questions:{}};
    ingestEvent(l,{op:'probleminfo',problem:{id:'q',body:'提前到达的题干',options:{A:'甲'}}});
    store.put('owner','accounts',[{id:'yuketang:owner'}]);store.put('owner','lesson:yuketang:owner:l',l);
    const rain=new Rain(store);rain.info=async()=>{throw Error('must not need PPT');};
    assert.equal((await rain.questions('owner','yuketang:owner','l')).questions.length,0);
    ingestEvent(l,{op:'unlockproblem',prob:'q',dt:100,limit:60});store.put('owner','lesson:yuketang:owner:l',l);
    const result=await rain.questions('owner','yuketang:owner','l');
    assert.equal(result.questions[0].text,'提前到达的题干');assert.equal(result.syncPending,false);
    await rain.question('owner','yuketang:owner','l','q');
  }finally{store.close();}
});
test('official metadata outage retains the published placeholder, reports pending and throttles retries',async()=>{
  const store=new Store(':memory:','b'.repeat(64));
  try {
    store.put('owner','accounts',[{id:'yuketang:owner'}]);
    store.put('owner','lesson:yuketang:owner:l',{id:'l',questions:{q:{id:'q',published:true,text:'',images:[],options:[]}}});
    const rain=new Rain(store);let calls=0;rain.info=async()=>{calls++;throw Error('HTTP 500');};
    const first=await rain.questions('owner','yuketang:owner','l');
    assert.equal(first.questions[0].contentReady,false);assert.equal(first.syncPending,true);assert.match(first.syncError,/重试/);
    await rain.questions('owner','yuketang:owner','l');assert.equal(calls,1);
    await assert.rejects(rain.question('owner','yuketang:owner','l','q'),/尚未同步/);
    const l=store.get('owner','lesson:yuketang:owner:l');l.questionSync.at=0;store.put('owner','lesson:yuketang:owner:l',l);
    await rain.questions('owner','yuketang:owner','l');assert.equal(calls,2);
  }finally{store.close();}
});
test('hiding the classroom ignores an in-flight refresh and stops the question retry timer',async()=>{
  let resolve;const pending=new Promise(r=>{resolve=r;});
  const h=classroomHarness(()=>pending);const request=h.page.syncQuestions();
  h.page.onHide();resolve({questions:[{id:'q',published:true,text:'late'}]});await request;
  assert.equal(h.page.data.questions.length,0);assert.equal(h.timers.size,0);
});
test('concurrent refresh requests coalesce and preserve manually selected answers',async()=>{
  let resolve;const pending=new Promise(r=>{resolve=r;});
  const h=classroomHarness(()=>pending);h.page.data.selected=['B'];h.page.data.text='本人答案';
  const first=h.page.syncQuestions(),second=h.page.syncQuestions();
  resolve({questions:[{id:'q',published:true,text:'题干',options:[{key:'A',text:'甲'},{key:'B',text:'乙'}]}]});await Promise.all([first,second]);
  assert.equal(h.calls.length,1);assert.deepEqual(h.page.data.selected,['B']);assert.equal(h.page.data.text,'本人答案');
  h.page.onHide();assert.equal(h.timers.size,0);
});
import { updateLesson } from '../server/lesson-state.js';
test('asynchronous lesson persistence serializes live close events with question hydration',async()=>{
  let value={questions:{q:{id:'q',published:true}}};
  const store={get:async()=>structuredClone(value),put:async(_u,_k,l)=>{await new Promise(r=>setTimeout(r,5));value=structuredClone(l);}};
  await Promise.all([
    updateLesson(store,'owner','lesson',l=>{l.questions.q.text='完整题干';}),
    updateLesson(store,'owner','lesson',l=>ingestEvent(l,{op:'closeproblem',prob:'q'})),
  ]);
  assert.equal(value.questions.q.text,'完整题干');assert.equal(value.questions.q.closed,true);
});
test('large lesson catalogs bound metadata work per refresh and rotate failed decks on retry',async()=>{
  const store=new Store(':memory:','b'.repeat(64));
  try {
    store.put('owner','accounts',[{id:'yuketang:owner'}]);
    store.put('owner','lesson:yuketang:owner:l',{id:'l',questions:{q:{id:'q',published:true}}});
    const rain=new Rain(store);const calls=[];
    rain.info=async()=>({presentationList:Array.from({length:10},(_,id)=>({id:String(id+1)}))});
    rain.call=async(_a,path)=>{calls.push(new URL(path,'https://example.com').searchParams.get('presentation_id'));throw Error('unavailable');};
    await rain.questions('owner','yuketang:owner','l');assert.deepEqual(calls,['1','2','3','4']);
    const l=store.get('owner','lesson:yuketang:owner:l');l.questionSync.at=0;store.put('owner','lesson:yuketang:owner:l',l);
    await rain.questions('owner','yuketang:owner','l');assert.deepEqual(calls,['1','2','3','4','5','6','7','8']);
  }finally{store.close();}
});

test('question sheet short drag springs back and deliberate dismissal saves the draft', () => {
  let now = 1000;
  const h = classroomHarness(()=>{}, {now:()=>now});
  const p = h.page;
  p.data.active = {id:'q'};
  p.data.sheetOpen = true;
  let saved = 0;
  p.saveDraft = () => {saved++;};
  const point = clientY => ({touches:[{clientY}]});
  p.startSheetDrag(point(10));
  now += 45;
  p.moveSheetDrag(point(32));
  p.endSheetDrag();
  assert.equal(p.data.sheetOpen,true);
  assert.equal(p.sheetSpring.target,0);
  assert.equal(saved,0);
  p.startSheetDrag(point(32));
  now += 45;
  p.moveSheetDrag(point(172));
  p.endSheetDrag();
  assert.equal(p.data.sheetOpen,false);
  assert.equal(saved,1);
  assert.equal(p.sheetSpring.running,false);
});

test('classroom only sends changed countdown labels and skips unchanged question refreshes', async () => {
  let now = 1700000000000;
  const h = classroomHarness(() => ({
    questions: [{id:'q', type:1, text:'题目', published:true, dt:1700000000, limit:10,
      options:[{key:'A', text:'甲'},{key:'B',text:'乙'}]}],
  }), {now: () => now});
  await h.page.syncQuestions();
  h.page.openQuestion({currentTarget:{dataset:{id:'q'}}});
  h.page.saveDraft = () => {};
  h.page.select({currentTarget:{dataset:{key:'B'}}});
  h.patches.length = 0;

  await h.page.syncQuestions();
  assert.equal(h.patches.length, 0);
  now += 1000;
  h.page.updateStatuses();
  assert.equal(h.patches.length, 1);
  assert.deepEqual(Object.keys(h.patches[0]).sort(), ['active.status', 'questions[0].status']);
  assert.equal(h.page.data.active.status, '作答中 · 9秒');
  assert.equal(h.page.data.active.options[1].chosen, true);

  now += 10000;
  h.page.updateStatuses();
  assert.equal(h.page.data.active.status, '已超时');
  h.patches.length = 0;
  for (let i=0; i<60; i++) h.page.updateStatuses();
  assert.equal(h.patches.length, 0);
});

test('classroom buffers off-screen activity and publishes it on opening the activity tab', () => {
  const h = classroomHarness(() => { throw Error('unexpected request'); });
  h.page.receive({op:'danmu', text:'第一条'});
  h.page.receive({op:'danmu', text:'第二条'});
  assert.equal(h.patches.length, 0);
  h.page.tab({currentTarget:{dataset:{tab:'events'}}});
  assert.equal(h.patches.length, 1);
  assert.equal(h.page.data.events.map(item => item.text).join(','), '第二条,第一条');
  h.page.receive({op:'danmu', text:'第三条'});
  h.page.receive({op:'danmu', text:'第四条'});
  assert.equal(h.patches.length, 1);
  [...h.timers.values()][0]();
  assert.equal(h.patches.length, 2);
  assert.equal(h.page.data.events[0].text, '第四条');
});
