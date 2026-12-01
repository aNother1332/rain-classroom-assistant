import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../server/store.js';
import {Platforms} from '../server/platforms.js';
import {validateSignLink} from '../server/platforms/teachermate-sign-links.js';

function link(extra='rotating-code'){
  const callback='https://v18.teachermate.cn/api/v1/wechat/r?m=s_qr_sign&isTeacher=0&extra='+extra;
  return 'https://open.weixin.qq.com/connect/oauth2/authorize?appid=wxa153455f3ef1d9f9&response_type=code&scope=snsapi_userinfo&redirect_uri='+encodeURIComponent(callback)+'#wechat_redirect';
}
async function fixture(){
  const store=new Store(':memory:','9'.repeat(64)),subscriptions=[];let posts=0,stops=0;
  const state={active:true};
  const request=async(input,options)=>{
    const path=new URL(input).pathname;
    if(options.method==='POST')posts++;
    const response=value=>({status:200,headers:{},bytes:Buffer.from(JSON.stringify(value))});
    if(path.endsWith('/students/role'))return response([{student_id:77,student_number:'12345678'}]);
    if(path.endsWith('/v2/students'))return response([[{item_name:'name',item_value:'Student'}]]);
    if(path.endsWith('/student/courses'))return response([{id:701,name:'Course'}]);
    if(path.endsWith('/active_signs'))return response(state.active?[{courseId:701,signId:501,name:'QR activity',isQR:1,isGPS:1},{courseId:701,signId:502,name:'Normal',isQR:0,isGPS:0}]:[]);
    throw Error('unexpected path');
  };
  const platforms=new Platforms(store,{request,signLinkDependencies:{subscribe:async(channel,receive)=>{subscriptions.push({channel,receive});return ()=>{stops++;};}}});
  await platforms.bind('alice','teachermate',{officialLink:'synthetic-student-session'});
  return {store,platforms,state,subscriptions,posts:()=>posts,stops:()=>stops,close(){platforms.signLinks.close();store.close();}};
}

test('only the authenticated owner’s current QR activity can create and copy a fresh official link',async()=>{
  const f=await fixture();
  try{
    await assert.rejects(f.platforms.startSignLink('bob','teachermate',{activityId:'501'}),{code:'PLATFORM_UNBOUND'});
    await assert.rejects(f.platforms.startSignLink('alice','teachermate',{activityId:'999'}),{code:'SIGN_NOT_ACTIVE'});
    await assert.rejects(f.platforms.startSignLink('alice','teachermate',{activityId:'501',courseId:'999'}),{code:'SIGN_NOT_ACTIVE'});
    await assert.rejects(f.platforms.startSignLink('alice','teachermate',{activityId:'502'}),{code:'OFFICIAL_REQUIRED'});
    const task=await f.platforms.startSignLink('alice','teachermate',{activityId:'501'});
    assert.equal(f.subscriptions[0].channel,'/attendance/701/501/qr');
    assert.doesNotMatch(JSON.stringify(task),/12345678|synthetic|openid|studentNumbers/);
    await assert.rejects(f.platforms.pollSignLink('bob','teachermate',task.id),{code:'QR_WATCH_EXPIRED'});
    await assert.rejects(f.platforms.copySignLink('alice','teachermate',task.id),{code:'QR_LINK_WAITING'});
    await f.subscriptions[0].receive({type:1,qrUrl:'https://invalid.example/'});
    const rejected=await f.platforms.pollSignLink('alice','teachermate',task.id);
    assert.equal(rejected.state,'incompatible');assert.equal(rejected.url,undefined);
    await f.subscriptions[0].receive({type:1,qrUrl:link()});
    const ready=await f.platforms.pollSignLink('alice','teachermate',task.id);assert.equal(ready.state,'ready');assert.equal(ready.url,undefined);
    assert.equal((await f.platforms.copySignLink('alice','teachermate',task.id)).url,link());
    await f.subscriptions[0].receive({type:1,qrUrl:link('new-code')});
    assert.equal((await f.platforms.copySignLink('alice','teachermate',task.id)).url,link('new-code'));
    f.platforms.signLinks.tasks.get('alice').linkAt=Date.now()-31000;
    assert.equal((await f.platforms.pollSignLink('alice','teachermate',task.id)).state,'stale');
    await assert.rejects(f.platforms.copySignLink('alice','teachermate',task.id),{code:'QR_LINK_WAITING'});
    f.state.active=false;
    await assert.rejects(f.platforms.copySignLink('alice','teachermate',task.id),{code:'SIGN_NOT_ACTIVE'});assert.equal(f.stops(),1);assert.equal(f.posts(),0);
  }finally{f.close();}
});

test('only an official result with the verified student number and positive rank confirms attendance',async()=>{
  const f=await fixture();
  try{
    const task=await f.platforms.startSignLink('alice','teachermate',{activityId:'501'}),receive=f.subscriptions[0].receive;
    await receive({type:3,student:{name:'Student',studentNumber:'87654321',rank:1}});
    await receive({type:1,student:{studentNumber:'12345678',rank:1}});
    await receive({type:3,student:{studentNumber:'12345678',rank:0}});
    await receive({type:3,student:{studentNumber:'12345678',rank:1,isOutOfBound:1}});
    assert.equal((await f.platforms.status('alice','teachermate')).history.length,0);
    const account=f.store.get('alice','platform:teachermate');account.needsLogin=true;f.store.put('alice','platform:teachermate',account);
    await receive({type:3,student:{studentNumber:'12345678',rank:2}});
    const result=await f.platforms.pollSignLink('alice','teachermate',task.id);
    assert.equal(result.state,'success');assert.equal(result.status.history[0].source,'official-qr');assert.equal(result.status.needsLogin,true);
    await receive({type:3,student:{studentNumber:'12345678',rank:2}});
    assert.equal((await f.platforms.status('alice','teachermate')).history.length,1);assert.equal(f.posts(),0);
  }finally{f.close();}
});

test('leaving keeps only a bounded result window; expired, cancelled and replaced-account watches cannot save results',async()=>{
  const f=await fixture();
  try{
    let task=await f.platforms.startSignLink('alice','teachermate',{activityId:'501'});
    f.platforms.signLinks.leave('alice',task.id);const internal=f.platforms.signLinks.tasks.get('alice');assert.ok(internal.leaseUntil-Date.now()<=120000);
    internal.leaseUntil=Date.now()-1;
    await assert.rejects(f.platforms.pollSignLink('alice','teachermate',task.id),{code:'QR_WATCH_EXPIRED'});
    task=await f.platforms.startSignLink('alice','teachermate',{activityId:'501'});
    await f.platforms.bind('alice','teachermate',{officialLink:'new-synthetic-session'});
    await f.subscriptions[1].receive({type:3,student:{studentNumber:'12345678',rank:1}});
    assert.equal((await f.platforms.status('alice','teachermate')).history.length,0);
    await assert.rejects(f.platforms.pollSignLink('alice','teachermate',task.id),{code:'QR_WATCH_EXPIRED'});
  }finally{f.close();}
});

test('link validation rejects arbitrary hosts, teacher authorization and foreign callback domains',()=>{
  assert.equal(validateSignLink(link()),link());
  for(const value of ['https://evil.invalid/?sign=1','javascript:alert(1)',link().replace('wxa153455f3ef1d9f9','fake-app'),link().replace('v18.teachermate.cn','evil.invalid'),link().replace('isTeacher%3D0','isTeacher%3D1')])assert.throws(()=>validateSignLink(value));
});
