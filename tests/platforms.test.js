import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../server/store.js';
import {Platforms} from '../server/platforms.js';
import {PlatformClient} from '../server/platforms/client.js';
import {createApplication} from '../server/index.js';

function fixture(){
  const counts={posts:0,ordinary:0,active:0,login:0,microCourses:0};
  const settings={reply:'success',microReply:{studentRank:3},face:false,failLogin:false,timeout:false,microCourses:[{id:701,name:'官方课程一',code:'A1',startYear:2026,term:'秋季'},{id:702,name:'没有进行中签到的课程',code:'B2',startYear:2025,term:'春季'}],microCourseFailure:false};
  const response=(value,status=200,headers={})=>({status,headers,bytes:Buffer.from(typeof value==='string'?value:JSON.stringify(value))});
  const request=async(input,options={})=>{
    const url=new URL(input);
    if(url.hostname.endsWith('teachermate.cn')){
      if(options.headers.openId!=='synthetic-open-id')return response({},401);
      if(url.pathname.endsWith('/students/role'))return response([{student_id:77}]);
      if(url.pathname.endsWith('/v2/students'))return response([[{item_name:'name',item_value:'Test Student'}]]);
      if(url.pathname.endsWith('/student/courses')){counts.microCourses++;return settings.microCourseFailure?response({},503):response(settings.microCourses);}
      if(url.pathname.endsWith('/active_signs'))return response([{signId:501,courseId:701,name:'微助教测试',isQR:0,isGPS:0},{signId:502,courseId:701,name:'二维码',isQR:1,isGPS:1}]);
      if(url.pathname.endsWith('/student-sign-in')){counts.posts++;if(settings.timeout)throw Error('timeout');return response(settings.microReply);}
    }
    throw Error('unexpected synthetic route '+url.pathname);
  };
  const store=new Store(':memory:','c'.repeat(64)),platforms=new Platforms(store,{request});
  return {store,platforms,request,counts,settings};
}

test('provider bindings, refresh and removal cannot read or replace another owner or platform',async()=>{
  const {store,platforms}=fixture();
  try{
    await platforms.bind('alice','teachermate',{officialLink:'https://v18.teachermate.cn/wechat-pro-ssr/?openid=synthetic-open-id'});
    assert.equal((await platforms.status('bob','teachermate')).bound,false);
    await assert.rejects(platforms.checkin('bob','teachermate',{uid:'alice',courseId:'8:9',activityId:'123'}),{code:'PLATFORM_UNBOUND'});
    await platforms.remove('bob','teachermate');assert.equal((await platforms.status('alice','teachermate')).bound,true);
    await assert.rejects(platforms.status('alice','__proto__'));
  }finally{store.close();}
});

test('check-in is scoped to the active course and official QR verification',async()=>{
  const {store,platforms,counts}=fixture();
  try{
    await platforms.bind('alice','teachermate',{officialLink:'synthetic-open-id'});
    await assert.rejects(platforms.checkin('alice','teachermate',{courseId:'999',activityId:'501'}),{code:'SIGN_NOT_ACTIVE'});
    await assert.rejects(platforms.checkin('alice','teachermate',{activityId:'502'}),{code:'OFFICIAL_REQUIRED'});
    assert.equal(counts.posts,0);
  }finally{store.close();}
});

test('ambiguous writes and empty HTTP-success responses never become successful attendance or get retried',async()=>{
  const {store,platforms,counts,settings}=fixture();
  try{
    await platforms.bind('alice','teachermate',{officialLink:'synthetic-open-id'});
    settings.microReply={};
    const result=await platforms.checkin('alice','teachermate',{activityId:'501'});
    assert.equal(result.state,'unknown');assert.equal(counts.posts,1);
    await assert.rejects(platforms.checkin('alice','teachermate',{activityId:'501'}),{code:'SIGN_UNKNOWN'});
    assert.equal(counts.posts,1);

  }finally{store.close();}
});

test('imported credentials and redirects stay on allowlisted providers, QR evidence must match the active lesson',async()=>{
  const {store,platforms,counts}=fixture();
  try{
    await assert.rejects(platforms.bind('alice','teachermate',{officialLink:'https://127.0.0.1/?openid=synthetic-open-id'}));
    let requests=0;
    const client=new PlatformClient({hosts:new Set(['v18.teachermate.cn']),request:async()=>{requests++;return {status:302,headers:{location:'https://evil.invalid/steal'},bytes:Buffer.alloc(0)};}});
    await assert.rejects(client.text('https://v18.teachermate.cn/test'),{code:'PLATFORM_REDIRECT'});assert.equal(requests,1);
  }finally{store.close();}
});

test('HTTP platform routes derive ownership from the session rather than caller uid fields',async()=>{
  const {store,request}=fixture();const app=createApplication({DEV_AUTH:'true',HOST:'127.0.0.1'},{store,platformDependencies:{request}});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+app.server.address().port;
  const alice=store.session('alice'),bob=store.session('bob');
  async function call(path,token,data){const r=await fetch(url+path,{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(data)});return {status:r.status,data:await r.json()};}
  try{
    assert.equal((await call('/platform/status','',{platform:'teachermate',uid:'alice'})).status,401);
    assert.equal((await call('/platform/bind',alice,{platform:'teachermate',officialLink:'synthetic-open-id'})).status,200);
    const result=await call('/platform/status',bob,{platform:'teachermate',uid:'alice'});
    assert.equal(result.status,200);assert.equal(result.data.bound,false);
  }finally{app.liveRelay.close();app.wss.close();await new Promise(resolve=>app.server.close(resolve));store.close();}
});


test('empty upstream JSON is a temporary empty response, not a changed schema or expired login',async()=>{
  const client=new PlatformClient({hosts:new Set(['v18.teachermate.cn']),request:async()=>({status:200,headers:{},bytes:Buffer.alloc(0)})});
  await assert.rejects(client.json('https://v18.teachermate.cn/test'),{code:'PLATFORM_EMPTY'});
});


test('Teachermate loads official courses without active signs, replaces removed courses and never overwrites names with activity titles',async()=>{
  const {store,platforms,settings,counts}=fixture();
  try{
    let status=await platforms.bind('alice','teachermate',{officialLink:'synthetic-open-id'});
    assert.equal(status.courses.length,2);assert.equal(status.coursesObservedOnly,false);assert.equal(status.courses[0].title,'官方课程一');assert.equal(status.courses[1].code,'B2');
    status=await platforms.activities('alice','teachermate',undefined,true);
    assert.equal(status.courses[0].title,'官方课程一');assert.equal(status.courses[1].title,'没有进行中签到的课程');
    await platforms.refresh('alice','teachermate');assert.equal(counts.microCourses,1);
    settings.microCourses=[{id:702,name:'更新后的课程',code:'B2',startYear:2026,term:'秋季'}];
    status=await platforms.refresh('alice','teachermate',true);assert.equal(status.courses.length,1);assert.equal(status.courses[0].title,'更新后的课程');
    assert.equal((await platforms.status('bob','teachermate')).courses.length,0);
    settings.microCourseFailure=true;await assert.rejects(platforms.refresh('alice','teachermate',true));
    assert.equal((await platforms.status('alice','teachermate')).courses[0].title,'更新后的课程');
    settings.microCourseFailure=false;settings.microCourses=[];
    assert.equal((await platforms.refresh('alice','teachermate',true)).courses.length,0);
  }finally{store.close();}
});

test('legacy observed course caches upgrade immediately and malformed official lists never silently erase a good catalog',async()=>{
  const {store,platforms,settings,counts}=fixture();
  try{
    await platforms.bind('alice','teachermate',{officialLink:'synthetic-open-id'});
    const value=store.get('alice','platform:teachermate');delete value.coursesSource;value.courses=[{id:'701',title:'旧活动标题'}];store.put('alice','platform:teachermate',value);
    assert.equal((await platforms.refresh('alice','teachermate')).courses[0].title,'官方课程一');assert.equal(counts.microCourses,2);
    settings.microCourses=[{id:701}];await assert.rejects(platforms.refresh('alice','teachermate',true),{code:'PLATFORM_FORMAT'});
    assert.equal((await platforms.status('alice','teachermate')).courses.length,2);
  }finally{store.close();}
});
