import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

function harness(intercept){
  let definition,sequence=0;const timers=new Map(),storage=new Map(),calls=[];
  const state={platform:'teachermate',bound:true,revision:'r1',identity:{id:'101',name:'Student'},courses:[{id:'8:9',title:'Course'}],activities:
    ['normal','qr','location','official'].map((kind,index)=>({id:String(index+1),courseId:'8:9',kind,state:''})),history:[]};
  let nativeCalls=0;const copied=[];
  const wx={env:{USER_DATA_PATH:'/synthetic'},getFileSystemManager:()=>({writeFileSync(){},unlinkSync(){}}),getStorageSync:key=>storage.get(key),setStorageSync:(key,value)=>storage.set(key,value),removeStorageSync:key=>storage.delete(key),setClipboardData({data,success}){copied.push(data);success({});},setNavigationBarTitle(){},stopPullDownRefresh(){},
    getLocation({fail}){nativeCalls++;fail({errMsg:'getLocation:fail auth deny'});},scanCode({fail}){nativeCalls++;fail({errMsg:'scanCode:fail cancel'});}};
  const api={canAutoRefresh:()=>true,error:(page,error)=>page.setData({error:error.message||String(error)}),call:async(path,data)=>{
    calls.push({path,data});
    if(intercept){const result=intercept(path,data,calls.length);if(result!==undefined)return result;}
    if(path==='/platform/checkin'){
      state.activities=state.activities.map(a=>a.id===data.activityId?{...a,state:'success'}:a);
      return {state:'success',message:'success',status:structuredClone(state)};
    }
    return structuredClone(state);
  }};
  vm.runInNewContext(readFileSync(new URL('../miniprogram/pages/platform/index.js',import.meta.url),'utf8'),{
    Page:value=>{definition=value;},require:name=>name.includes('theme')?{withTheme:x=>x}:api,wx,
    setTimeout:fn=>{timers.set(++sequence,fn);return sequence;},clearTimeout:id=>timers.delete(id),Set,Date,Promise,
  });
  const page={...definition,data:structuredClone(definition.data),setData(values){Object.assign(this.data,values);}};
  page.visible=true;page.epoch=1;
  return {page,state,calls,storage,timers,nativeCalls:()=>nativeCalls,copied};
}

test('foreground automatic mode submits only ordinary activities once and never opens QR or location prompts',async()=>{
  const {page,calls,storage,timers,nativeCalls}=harness();
  storage.set('platform-auto:teachermate:101',true);
  await page.refresh();
  assert.deepEqual(calls.filter(c=>c.path==='/platform/checkin').map(c=>c.data.activityId),['1']);
  await page.refresh();assert.equal(calls.filter(c=>c.path==='/platform/checkin').length,1);
  assert.equal(nativeCalls(),0);assert.equal(timers.size,1);
  page.onHide();const previous=calls.length;await page.refresh();assert.equal(calls.length,previous);assert.equal(timers.size,0);
});

test('hiding during an account request ignores late account data and clears unsaved credentials',async()=>{
  let release;
  const pending=new Promise(resolve=>{release=resolve;});
  const {page,state,calls}=harness((path,_data,count)=>count===1?pending:undefined);
  page.setData({officialLink:'synthetic-link'});
  const flight=page.refresh();page.onHide();release(state);await flight;
  assert.equal(page.data.bound,false);assert.equal(page.data.officialLink,'');
  assert.equal(calls.length,1);
});

test('cancelled QR or denied location never sends a sign-in request',async()=>{
  const {page,calls}=harness();await page.refresh();
  await page.submitActivity(page.data.activities.find(a=>a.kind==='qr'),false);
  assert.equal(calls.filter(c=>c.path==='/platform/checkin').length,0);
  await page.submitActivity(page.data.activities.find(a=>a.kind==='location'),false);
  assert.equal(calls.filter(c=>c.path==='/platform/checkin').length,0);
  assert.match(page.data.error,/位置/);page.onHide();
});


test('an empty activity response keeps the account and courses usable, scopes the failure and never signs stale activities',async()=>{
  let failure=true;
  const {page,state,calls}=harness(path=>path==='/platform/activities'&&failure?Promise.reject(Object.assign(new Error('微助教活动接口暂未返回数据'),{code:'PLATFORM_EMPTY'})):undefined);
  await page.refresh();
  assert.equal(page.data.bound,true);assert.equal(page.data.courses.length,1);assert.equal(page.data.needsLogin,false);
  assert.match(page.data.activityError,/活动/);assert.equal(page.data.error,'');assert.equal(page.data.activities.length,0);
  page.changeTab({currentTarget:{dataset:{tab:'courses'}}});const before=calls.filter(c=>c.path==='/platform/activities').length;await page.refresh();
  assert.equal(calls.filter(c=>c.path==='/platform/activities').length,before);
  failure=false;page.changeTab({currentTarget:{dataset:{tab:'signs'}}});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(page.data.activityError,'');assert.equal(page.data.activities.length,state.activities.length);page.onHide();
});


test('failed account binding preserves feedback and does not immediately refresh it away',async()=>{
  const {page,calls}=harness(path=>path==='/platform/bind'?Promise.reject(new Error('绑定未通过，请检查链接')):undefined);
  page.setData({officialLink:'https://v18.teachermate.cn/wechat-pro-ssr/?openid=synthetic-open-id'});
  await page.bind();await new Promise(resolve=>setImmediate(resolve));
  assert.match(page.data.error,/绑定未通过/);assert.equal(page.data.busy,false);assert.equal(calls.length,1);
});

test('one binding action prefers pasted input, reads clipboard only when empty and blocks duplicate clipboard reads',async()=>{
  let reads=0,resolveClipboard;
  const {page,calls}=harness();
  page.setData({officialLink:'https://v18.teachermate.cn/wechat-pro-ssr/?openid=synthetic-open-id'});
  await page.bindPlatform();assert.equal(calls.filter(c=>c.path==='/platform/bind').length,1);
  page.setData({officialLink:'',busy:false});
  page.readClipboard=()=>{reads++;return new Promise(resolve=>{resolveClipboard=resolve;});};
  const pending=page.bindPlatform();await page.bindPlatform();assert.equal(reads,1);
  resolveClipboard('https://v18.teachermate.cn/wechat-pro-ssr/?openid=synthetic-second-id');await pending;
  const binds=calls.filter(c=>c.path==='/platform/bind');assert.equal(binds.length,2);assert.match(binds[1].data.officialLink,/synthetic-second-id/);page.onHide();
});


test('official course metadata renders without active signs and selection filters signs without restricting automatic mode',async()=>{
  const {page,state}=harness();
  state.courses=[{id:'701',title:'当前课程',code:'123',startYear:'2026',term:'秋季'},{id:'702',title:'另一课程',code:'456'}];
  state.activities=[{id:'1',courseId:'701',kind:'normal'},{id:'2',courseId:'702',kind:'normal'}];state.coursesObservedOnly=false;
  await page.refresh();assert.equal(page.data.courses.length,2);assert.equal(page.data.courseChoices.length,3);assert.match(page.data.courses[0].periodLabel,/2026年/);
  page.chooseCourseCard({currentTarget:{dataset:{id:'702'}}});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(page.data.selectedCourseId,'702');assert.equal(page.data.activities.length,1);assert.equal(page.data.activities[0].courseId,'702');assert.equal(page.data.allActivities.length,2);
  page.setData({autoNormal:true});await page.autoSign(page.epoch);
  assert.equal(state.activities.filter(a=>a.state==='success').length,2);page.onHide();
});


test('Teachermate QR actions copy an official link without using the camera and resume bounded result checking after hiding',async()=>{
  let success=false;
  const watch={id:'sign-watch',activityId:'2',courseId:'8:9',title:'QR activity',state:'ready',expiresAt:Date.now()+240000};
  const {page,state,calls,storage,copied,nativeCalls,timers}=harness(path=>{
    if(path==='/platform/sign-link/start')return watch;
    if(path==='/platform/sign-link/poll')return success?{...watch,state:'success',status:state}:watch;
    if(path==='/platform/sign-link/copy')return {...watch,url:'https://v18.teachermate.cn/api/v1/wechat/r?m=s_qr_sign&extra=synthetic-rotating-code'};
  });
  await page.refresh();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.filter(c=>c.path==='/platform/sign-link/start').length,1);
  assert.equal(nativeCalls(),0);assert.equal(calls.filter(c=>c.path==='/platform/checkin').length,0);assert.equal(page.data.signWatch.canCopy,true);
  await page.copySignWatch();assert.equal(copied.length,1);assert.doesNotMatch(JSON.stringify(page.data.signWatch),/synthetic-rotating-code/);assert.doesNotMatch(JSON.stringify([...storage.values()]),/synthetic-rotating-code/);
  page.onHide();assert.equal(timers.size,0);assert.ok(calls.some(c=>c.path==='/platform/sign-link/leave'));
  success=true;await page.onShow();await new Promise(resolve=>setImmediate(resolve));assert.equal(page.data.signWatch.state,'success');
  page.stopSignWatch();assert.equal(page.data.signWatch,null);assert.equal(storage.has('tm-sign-watch:101'),false);page.onHide();
});

test('expired QR watches lose their saved task and disable copying',async()=>{
  const {page,storage}=harness(path=>path==='/platform/sign-link/poll'?Promise.reject(Object.assign(new Error('expired'),{code:'QR_WATCH_EXPIRED'})):undefined);
  await page.refresh();
  page.applySignWatch({id:'expired-watch',activityId:'2',courseId:'8:9',state:'waiting',expiresAt:Date.now()+20000});await page.pollSignWatch();
  assert.equal(page.data.signWatch.state,'expired');assert.equal(storage.has('tm-sign-watch:101'),false);page.onHide();
});
