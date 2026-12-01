import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {PgStore} from '../server/store-pg.js';
import {Blackboard,calendarURL,pythonRun} from '../server/bb.js';
import {createApplication} from '../server/index.js';
import vm from 'node:vm';
import {spawnSync} from 'node:child_process';

async function fixture(run) {
  const pg=new PGlite();
  await pg.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
  for(const file of ['20261030170000_rain_backend.sql','20261031130000_blackboard_jobs.sql','20261101013000_blackboard_async_sync.sql'])
    await pg.exec(readFileSync(new URL('../cloudbase/migrations/'+file,import.meta.url),'utf8'));
  const rdb={rpc:async(name,args)=>{
    const values=Object.values(args);
    const {rows}=await pg.query('SELECT public.'+name+'('+values.map((_,i)=>'$'+(i+1)).join(',')+') AS result',values);
    return {data:rows[0].result,error:null};
  }};
  const store=new PgStore({SESSION_MASTER_KEY:'b'.repeat(64)},rdb);
  await store.put('__blackboard_system__','default-smtp',{host:'smtp.qq.com',port:465,user:'default@example.invalid',password:'private-default-secret'});
  const bb=new Blackboard(store,{}, {run:input=>input.op==='auth-check'?Promise.resolve({authenticated:true,session:{}}):run(input),resolve:async()=>({address:{address:'8.8.8.8',family:4}}),request:async()=>({status:200,bytes:Buffer.from('BEGIN:VCALENDAR\nEND:VCALENDAR')})});
  return {pg,store,bb};
}
const profile={icsUrl:'https://bb.example.invalid/calendar/feed/private',mailTo:'student@example.invalid',enabled:false};

test('calendar input is restricted to school HTTPS and never becomes an arbitrary network proxy',()=>{
  assert.match(calendarURL('webcal://bb.example.invalid/calendar/feed/private'),/^https:/);
  for(const url of ['https://127.0.0.1/','https://example.com/','https://bb.example.invalid.evil.test/','https://name:pass@bb.example.invalid/','http://bb.example.invalid/'])
    assert.throws(()=>calendarURL(url));
});

test('progress polling uses just the schedule query, and database quota errors remain identifiable',async()=>{
  let reads=0,rpcs=0,limited=false;
  const store={get(){reads++;throw Error('progress must not load profiles or history');},rdb:{rpc:async()=>{rpcs++;return limited?{error:{code:'EXCEED_REQUEST_LIMIT'}}:{data:{running:true,queued:false}};}}};
  const bb=new Blackboard(store);
  assert.deepEqual(await bb.progress('own'),{syncing:true,syncQueued:false});
  assert.equal(reads,0);assert.equal(rpcs,1);
  limited=true;await assert.rejects(bb.progress('own'),e=>e.code==='ENV_QUOTA_EXCEEDED');
});

test('verification mail runs original MIME construction with adapter defaults and a fake SMTP transport',()=>{
  const script=String.raw`
import sys,json,email
from unittest.mock import patch
sys.path.insert(0,'server/blackboard')
import runner,checker
sent=[]
class FakeSMTP:
 def __init__(self,*args,**kwargs):pass
 def __enter__(self):return self
 def __exit__(self,*args):pass
 def login(self,user,password):assert user=='sender@example.invalid'
 def sendmail(self,sender,recipients,message):sent.append((sender,recipients,message))
cfg={'SMTP_HOST':'smtp.example.invalid','SMTP_PORT':'465','SMTP_USER':'sender@example.invalid','SMTP_PASS':'synthetic','MAIL_TO':'recipient@example.invalid','FROM_NAME':'学习提醒','ADDRESS':'8.8.8.8'}
with patch.object(checker.smtplib,'SMTP_SSL',FakeSMTP):
 result=runner.run({'op':'send','smtp':cfg,'mail':{'subject':'邮箱验证','html':'<p>123456</p>','plain':'123456'}})
assert result['accepted'] and len(sent)==1
assert sent[0][0]=='sender@example.invalid' and sent[0][1]==['recipient@example.invalid']
message=email.message_from_string(sent[0][2])
assert email.utils.parseaddr(message['From'])[1]=='sender@example.invalid'
assert message.get_content_type()=='multipart/alternative'
print(json.dumps({'mimeConstructed':True,'emailSent':False}))
`;
  const result=spawnSync(process.platform==='win32'?'python':'python3',['-c',script],{
    cwd:new URL('..',import.meta.url),encoding:'utf8',windowsHide:true,env:{...process.env,PYTHONIOENCODING:'utf-8'},
  });
  assert.equal(result.status,0,result.stderr);
  assert.equal(JSON.parse(result.stdout).mimeConstructed,true);
});

test('school adapter verifies through credential environment and returns only a safe rejection code',()=>{
  const script=String.raw`
import sys,json,subprocess
from unittest.mock import patch
sys.path.insert(0,'server/blackboard')
import runner,checker
def reject(args,**kwargs):
 assert args[1:4]==['auth','check','--service']
 assert kwargs['env']['CAMPUS_SID']=='12345678'
 assert kwargs['env']['CAMPUS_PASSWORD']=='synthetic-private'
 assert 'synthetic-private' not in args
 return subprocess.CompletedProcess(args,2,stdout=json.dumps({'ok':False,'error':{'code':'AUTHENTICATION_FAILED','message':'must not escape'}}),stderr='')
with patch.object(checker.shutil,'which',return_value='/fake/campus-cli'),patch.object(checker.subprocess,'run',side_effect=reject):
 result=runner.run({'op':'auth-check','config':{'CAMPUS_SID':'12345678','SCHOOL_PASSWORD':'synthetic-private'}})
assert result=={'authenticated':False,'reason':'AUTHENTICATION_FAILED','session':{}}
print(json.dumps({'safeRejection':True}))
`;
  const result=spawnSync(process.platform==='win32'?'python':'python3',['-c',script],{cwd:new URL('..',import.meta.url),encoding:'utf8',windowsHide:true,env:{...process.env,PYTHONIOENCODING:'utf-8'}});
  assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).safeRejection,true);
});

test('original Python engine merges simultaneous reminders and digest while preserving source IDs without network or mail',async()=>{
  const result=await pythonRun({op:'sync',icsText:'BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:one\nSUMMARY:HW1\nDTSTART:20261101T000000Z\nEND:VEVENT\nBEGIN:VEVENT\nUID:two\nSUMMARY:HW1\nDTSTART:20261101T000000Z\nEND:VEVENT\nEND:VCALENDAR',enabled:true,digestTime:'08:00',config:{ICS_URL:profile.icsUrl,TEST_NOW:'2026-10-31T09:00:00+08:00'}});
  assert.equal(result.items.length,2);
  assert.equal(result.degraded,true);
  assert.equal(result.mails.length,1);
  assert.equal(result.mails[0].kind,'combined');
  assert.ok(result.mails[0].id.includes('dig:2026-10-31'));
  assert.equal(Object.keys(result.state.sent).filter(key=>key.startsWith('esc:')).length,2);
  assert.notEqual(result.items[0].id,result.items[1].id);
});

test('Blackboard settings, verified recipients, jobs, snapshots and SMTP credentials are scoped by user',async()=>{
  let code,sendCount=0;
  const {pg,store,bb}=await fixture(async input=>{
    if(input.op==='send'){sendCount++;code=input.mail.plain.match(/\d{6}/)?.[0];return {accepted:true};}
    return {items:[{id:'own',title:'own assignment',due:'2026-11-01T08:00:00+08:00'}],degraded:false,state:{sent:{}},session:{},
      mails:[{id:'notice-once',kind:'escalate',subject:'deadline',plain:'body',html:'<p>body</p>'}]};
  });
  try {
    const first=await bb.save('alice',{...profile,schoolPassword:'school-private',sid:'12345678'});
    assert.equal(first.enabled,false);
    assert.ok(!JSON.stringify(first).includes('private'));
    assert.ok(!JSON.stringify(first).includes('calendar/feed'));
    assert.equal((await bb.profile('bob')).configured,false);
    await assert.rejects(bb.save('alice',{...profile,enabled:true}),/验证收件邮箱/);
    await bb.verifyStart('alice');assert.match(code,/^\d{6}$/);
    await assert.rejects(bb.verifyFinish('bob',code),/验证码/);
    await bb.verifyFinish('alice',code);
    await bb.save('alice',{...profile,enabled:true});
    await bb.sync('alice');await bb.background;
    await bb.jobs('enroll','alice');await bb.tick();
    assert.equal(sendCount,2,'one verification message plus one deduplicated reminder');
    assert.equal((await bb.profile('bob')).items.length,0);
    assert.equal((await bb.profile('bob')).history.length,0);
    assert.equal((await bb.profile('alice')).history[0].state,'accepted');
    await bb.remove('bob');assert.equal((await bb.profile('alice')).configured,true);
    const claim=await bb.jobs('claim','alice','lease-one','','',Date.now()+7200000);
    assert.equal(claim.uid,'alice');
    assert.equal((await bb.jobs('claim','alice','lease-two','','',Date.now()+7200001)).uid,undefined);
    await bb.jobs('finish','alice','wrong-lease','','',Date.now());
    assert.equal((await bb.jobs('claim','alice','lease-three','','',Date.now()+7200002)).uid,undefined);
    await pg.exec('SET ROLE authenticated');
    await assert.rejects(pg.query('SELECT * FROM public.bb_outbox'),/permission denied/);
    await pg.exec('RESET ROLE');
  } finally {await pg.close();}
});

test('uncertain SMTP deliveries are recorded and never automatically resent',async()=>{
  let sends=0;
  const {pg,store,bb}=await fixture(async input=>{
    if(input.op==='send'){sends++;throw Error('synthetic disconnect after DATA');}
    return {items:[],degraded:true,state:{sent:{}},session:{},mails:[{id:'same',kind:'digest',subject:'s',html:'h',plain:'p'}]};
  });
  try {
    await bb.save('a',profile);
    await store.put('a','bb:email',{email:profile.mailTo,verified:true});
    await bb.save('a',{...profile,enabled:true});
    await bb.jobs('enroll','a');await bb.tick();await bb.jobs('enroll','a');await bb.tick();
    assert.equal(sends,1);assert.equal((await bb.profile('a')).history[0].state,'unknown');
  } finally {await pg.close();}
});

test('HTTP routes ignore forged UID fields and scheduler requires a server-only credential',async()=>{
  const {pg,store,bb}=await fixture(async()=>({}));
  const app=createApplication({SESSION_MASTER_KEY:'b'.repeat(64)},{store,blackboard:bb});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const token=await store.session('bob');
  const post=async(path,data={})=>{const response=await fetch('http://127.0.0.1:'+app.server.address().port+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(data)});return {status:response.status,data:await response.json()};};
  try {
    await bb.save('alice',profile);
    assert.equal((await post('/bb/status',{uid:'alice'})).data.configured,false);
    await post('/bb/remove',{uid:'alice'});
    assert.equal((await bb.profile('alice')).configured,true);
    assert.equal((await post('/internal/bb/tick',{uid:'alice'})).status,401);
  } finally {
    await new Promise(resolve=>app.wss.close(resolve));await new Promise(resolve=>app.server.close(resolve));await pg.close();
  }
});

test('immediate reminder updates preserve saved binding and enforce verification and school-login requirements',async()=>{
  const {pg,store,bb}=await fixture(async()=>({}));
  try {
    await bb.save('alice',profile);
    await assert.rejects(bb.reminders('alice',{enabled:true}),/验证收件邮箱/);
    assert.equal((await bb.profile('alice')).enabled,false);
    await store.put('alice','bb:email',{email:profile.mailTo,verified:true});
    const enabled=await bb.reminders('alice',{enabled:true});
    assert.equal(enabled.enabled,true);
    await assert.rejects(bb.reminders('alice',{enableGrades:true}),/学校登录/);
    assert.equal((await bb.profile('alice')).enabled,true);
    await bb.save('alice',{sid:'12345678',schoolPassword:'synthetic-password'});
    const before=await store.get('alice','bb:profile');
    const grades=await bb.reminders('alice',{enableGrades:true});
    const after=await store.get('alice','bb:profile');
    assert.equal(grades.enabled,true);assert.equal(grades.enableGrades,true);
    for(const key of ['mailTo','icsUrl','sid','schoolPassword','digestTime','senderMode'])assert.equal(after[key],before[key]);
    const disabled=await bb.reminders('alice',{enabled:false});
    assert.equal(disabled.enabled,false);assert.equal(disabled.enableGrades,true);
    await assert.rejects(bb.reminders('bob',{enabled:false}),/绑定设置/);
    await assert.rejects(bb.reminders('alice',{enabled:'true'}),/格式/);
    await assert.rejects(bb.reminders('alice',{enabled:false,mailTo:'other@example.invalid'}),/仅支持/);
  } finally {await pg.close();}
});

test('scheduler uses platform PG identity, skips idle container calls, and rejects mini-program callers',async()=>{
  let openid='',due=false,fetches=0;
  const module={exports:{}};
  vm.runInNewContext(readFileSync(new URL('../cloudfunctions/bb-scheduler/index.js',import.meta.url),'utf8'),{
    exports:module.exports,module,Date,AbortSignal,
    process:{env:{BB_ENDPOINT:'https://service.example.invalid',BB_CRON_SECRET:'server-only'}},
    require:name=>name==='wx-server-sdk'?{init(){},getWXContext:()=>({OPENID:openid})}:
      {init:()=>({rdb:()=>({rpc:async()=>({data:{due},error:null})})})},
    fetch:async()=>{fetches++;return {ok:true,json:async()=>({processed:0})};},
  });
  const result=await module.exports.main({Type:'Timer'});
  assert.equal(result.idle,true);assert.equal(fetches,0);
  due=true;await module.exports.main({Type:'Timer'});assert.equal(fetches,1);
  openid='a-real-mini-program-user';
  await assert.rejects(module.exports.main({Type:'Timer'}),/仅允许云端/);
});

test('school verification clears stale backoff and failed full sync pauses calendar mail without falsifying its source',async()=>{
  let sends=0;
  const {pg,store,bb}=await fixture(async input=>{
    if(input.op==='send'){sends++;return {accepted:true};}
    return {items:[],degraded:true,schoolReason:'AUTHENTICATION_FAILED',mailPaused:true,state:{auth:{failures:1,until:'',reason:'AUTHENTICATION_FAILED'}},session:{},
      mails:[{id:'must-not-send-calendar',kind:'escalate',subject:'s',html:'h',plain:'p'}]};
  });
  try {
    await bb.save('a',profile);
    await store.put('a','bb:state',{sent:{previous:'2026-11-01'},auth:{failures:3,until:'2099-01-01T00:00:00Z'}});
    await bb.save('a',{sid:'12345678',schoolPassword:'synthetic'});
    assert.equal((await store.get('a','bb:state')).auth.failures,0);
    assert.equal((await store.get('a','bb:state')).sent.previous,'2026-11-01');
    await store.put('a','bb:email',{email:profile.mailTo,verified:true});
    await bb.reminders('a',{enabled:true});
    await bb.jobs('enroll','a');await bb.tick();
    const status=await bb.profile('a');
    assert.equal(sends,0);assert.equal(status.degraded,true);assert.equal(status.mailPaused,true);
    assert.equal(status.schoolVerified,false);assert.match(status.schoolMessage,/未接受/);
    bb.run=async()=>({authenticated:false,reason:'AUTHENTICATION_FAILED'});
    await assert.rejects(bb.save('a',{schoolPassword:'candidate-rejected'}),/学校未接受/);
    assert.equal((await store.get('a','bb:profile')).schoolPassword,'synthetic');
  } finally {await pg.close();}
});


test('foreground sync acknowledges a durable request while school acquisition is still blocked',async()=>{
  let release;const blocked=new Promise(resolve=>{release=resolve;});
  const {pg,bb}=await fixture(async()=>{await blocked;return {items:[],degraded:true,state:{sent:{}},session:{},mails:[]};});
  let pending;
  try {
    await bb.save('slow',profile);
    const queued=await bb.profile('slow');
    assert.equal(queued.syncing,false,'scheduled work is not an executing worker');
    assert.equal(queued.syncQueued,true);
    pending=bb.sync('slow');
    const result=await Promise.race([pending,new Promise(resolve=>setTimeout(()=>resolve({timedOut:true}),250))]);
    assert.equal(result.timedOut,undefined,'foreground request must not wait for school acquisition');
    assert.equal(result.queued,true);
  } finally {release();await pending;if(bb.background)await bb.background;await pg.close();}
});

test('whole-worker timeout preserves verified login and reminder history while pausing fallback mail',async()=>{
  let fallbacks=0;
  const {pg,store,bb}=await fixture(async input=>{
    if(input.config.SCHOOL_PASSWORD){const error=new Error('synthetic timeout');error.code='BB_TIMEOUT';throw error;}
    fallbacks++;assert.equal(input.enabled,false);
    return {items:[],degraded:true,state:{sent:{accidental:'must-not-be-saved'}},session:{},mails:[]};
  });
  try {
    await bb.save('timeout',{...profile,sid:'12345678',schoolPassword:'synthetic'});
    await store.put('timeout','bb:state',{sent:{prior:'2026-11-01'},auth:{failures:0,until:''}});
    await bb.jobs('enroll','timeout');await bb.tick('timeout');
    const p=await bb.profile('timeout');const state=await store.get('timeout','bb:state');
    assert.equal(fallbacks,1);assert.equal(p.schoolVerified,true);
    assert.equal(p.mailPaused,true);assert.match(p.schoolMessage,/超时/);
    assert.equal(state.sent.prior,'2026-11-01');assert.equal(state.sent.accidental,undefined);
    assert.equal((await store.get('timeout','bb:snapshot')).mailPaused,true);
  } finally {await pg.close();}
});

test('full adapter obtains all submission states and grades from one authenticated scan',()=>{
  const script=String.raw`
import sys,json,subprocess
from unittest.mock import patch
sys.path.insert(0,'server/blackboard')
import runner,checker
calls=[]
def scan(args,**kwargs):
 calls.append(args)
 assert args[1:]==['bb','assignments','--with-attempts','--json']
 assert kwargs['timeout']==120
 records=[]
 for index,state in enumerate(['not_attempted','in_progress','submitted','completed','mixed']):
  records.append({'courseCode':'EE101','courseName':'电路分析基础','assignment':{'id':str(index),'title':'HW'+str(index),'grading':{'due':'2026-11-02T23:59:00+08:00'}},'attemptSummary':{'state':state,'latestDisplayGradeText':'95' if state=='completed' else ''}})
 return subprocess.CompletedProcess(args,0,stdout=json.dumps({'ok':True,'data':{'partial':False,'assignments':records}}),stderr='')
with patch.object(checker.shutil,'which',return_value='/fake/campus-cli'),patch.object(checker.subprocess,'run',side_effect=scan):
 result=runner.run({'op':'sync','state':{'auth':{'failures':3,'until':'2099-01-01T00:00:00+08:00','reason':'NETWORK_TIMEOUT'}},'icsText':'BEGIN:VCALENDAR\nEND:VCALENDAR','enabled':False,'config':{'SCHOOL_PASSWORD':'synthetic','CAMPUS_SID':'12345678','ICS_URL':'https://bb.example.invalid/calendar/feed/fake','ENABLE_GRADES':'1','TEST_NOW':'2026-11-01T01:00:00+08:00'}})
assert len(calls)==1
assert not result['degraded'] and not result['mailPaused']
assert [i['submitted'] for i in result['items']]==[False,False,True,True,None]
assert all(i['course']=='EE101 电路分析基础' for i in result['items'])
assert result['state']['grades']['EE101 电路分析基础|HW3']=='95'
try:
 checker._native_assignments(json.dumps({'ok':True,'data':{'partial':True,'assignments':[]}}))
 raise AssertionError('partial source must not be accepted as full')
except checker.FullModeError:pass
print(json.dumps({'scans':len(calls),'records':len(result['items'])}))
`;
  const result=spawnSync(process.platform==='win32'?'python':'python3',['-c',script],{cwd:new URL('..',import.meta.url),encoding:'utf8',windowsHide:true,env:{...process.env,PYTHONIOENCODING:'utf-8'}});
  assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).scans,1);
});

test('historical attempt 404s cannot discard verified upcoming assignments or trigger historical grade mail',()=>{
  const script=String.raw`
import sys,json,subprocess
from unittest.mock import patch
sys.path.insert(0,'server/blackboard')
import runner,checker
records=[
 {'courseCode':'SME105','courseName':'电路分析基础','assignment':{'id':'426985','title':'HW6','grading':{'due':'2026-11-01T23:59:00+08:00'}},'attemptSummary':{'state':'not_attempted'}},
 {'courseCode':'OLD','courseName':'旧课程','assignment':{'id':'424083','title':'Old exam','grading':{'due':'2026-05-01T23:59:00+08:00'}}},
 {'courseCode':'OLD','courseName':'旧课程','assignment':{'id':'42','title':'Old graded work','grading':{'due':'2026-05-01T23:59:00+08:00'}},'attemptSummary':{'state':'completed','latestDisplayGradeText':'95'}}]
failures=[{'stage':'attempts','status':404,'code':'SERVICE_HTTP_ERROR','columnId':'424083'}]
def scan(*args,**kwargs):return subprocess.CompletedProcess(args,0,stdout=json.dumps({'ok':True,'data':{'partial':True,'coursesScanned':18,'assignments':records,'failures':failures}}),stderr='')
input={'op':'sync','icsText':'BEGIN:VCALENDAR\nEND:VCALENDAR','enabled':True,'config':{'SCHOOL_PASSWORD':'synthetic','CAMPUS_SID':'12345678','ICS_URL':'https://bb.example.invalid/calendar/feed/fake','ENABLE_GRADES':'1','TEST_NOW':'2026-11-01T17:00:00+08:00'}}
with patch.object(checker.shutil,'which',return_value='/fake/campus-cli'),patch.object(checker.subprocess,'run',side_effect=scan):
 result=runner.run(input)
assert not result['degraded'] and not result['mailPaused']
assert len(result['items'])==1 and result['items'][0]['title']=='HW6'
assert result['items'][0]['submitted'] is False and result['items'][0]['course']=='SME105 电路分析基础'
assert result['state']['grades']['OLD 旧课程|Old graded work']=='95'
assert not any(mail['kind']=='grades' for mail in result['mails'])
assert any(mail['kind'] in ('escalate','combined') and 'HW6' in mail['plain'] and '未提交' in mail['plain'] for mail in result['mails'])
failures.append({'stage':'attempts','status':404,'columnId':'426985'})
records[0].pop('attemptSummary')
with patch.object(checker.shutil,'which',return_value='/fake/campus-cli'),patch.object(checker.subprocess,'run',side_effect=scan):
 failed=runner.run(input)
assert failed['degraded'] and failed['mailPaused'] and not failed['mails']
print(json.dumps({'currentWindowRecovered':True,'currentFailureStillPauses':True}))
`;
  const result=spawnSync(process.platform==='win32'?'python':'python3',['-c',script],{cwd:new URL('..',import.meta.url),encoding:'utf8',windowsHide:true,env:{...process.env,PYTHONIOENCODING:'utf-8'}});
  assert.equal(result.status,0,result.stderr);
});

test('changing a recipient keeps the verified address active until the new code is confirmed', async () => {
  let code;
  const changed = 'next@example.invalid';
  const { pg, store, bb } = await fixture(async input => {
    assert.equal(input.smtp.MAIL_TO, changed);
    code = input.mail.plain.match(/\d{6}/)[0];
    return { accepted:true };
  });
  try {
    await bb.save('owner', profile);
    await store.put('owner','bb:email',{verified:true,email:profile.mailTo});
    await bb.reminders('owner',{enabled:true});
    await bb.verifyStart('owner',changed);
    const prior = await bb.profile('owner');
    assert.equal(prior.mailTo,profile.mailTo);
    assert.equal(prior.verifiedEmail,true);
    assert.equal(prior.enabled,true);
    await assert.rejects(bb.verifyFinish('owner',code,profile.mailTo),/当前填写的邮箱/);
    assert.deepEqual(await bb.verifyFinish('owner',code,changed),{verified:true,mailTo:changed});
    const saved = await bb.profile('owner');
    assert.equal(saved.mailTo,changed);
    assert.equal(saved.verifiedEmail,true);
    assert.equal(saved.enabled,true);
  } finally { await pg.close(); }
});

test('custom SMTP tests use the saved sender and only the verified recipient', async () => {
  const deliveries = [];
  const { pg, store, bb } = await fixture(async input => {deliveries.push(input);return {accepted:true};});
  const sender = {senderMode:'own',replaceSmtp:true,smtpHost:'smtp.example.invalid',smtpUser:'sender@example.invalid',smtpPort:465,smtpPassword:'test-secret'};
  try {
    await bb.save('owner',profile);
    await assert.rejects(bb.smtpCheck('owner',true),/先保存自己的 SMTP/);
    await assert.rejects(bb.save('owner',{...sender,smtpPassword:''}),/授权码/);
    const saved = await bb.save('owner',sender);
    assert.equal(saved.hasOwnSmtp,true);
    assert.ok(!JSON.stringify(saved).includes(sender.smtpPassword));
    await assert.rejects(bb.smtpCheck('owner',true),/先验证接收邮箱/);
    await store.put('owner','bb:email',{verified:true,email:profile.mailTo});
    const result = await bb.smtpCheck('owner',true);
    assert.equal(result.accepted,true);
    assert.equal(deliveries.length,1);
    assert.equal(deliveries[0].op,'send');
    assert.equal(deliveries[0].smtp.MAIL_TO,profile.mailTo);
    assert.equal(deliveries[0].smtp.SMTP_USER,sender.smtpUser);
    assert.match(deliveries[0].mail.subject,/测试邮件/);
    const updated=await bb.reminders('owner',{digestTime:'09:30',tiers:[24,12],lookaheadDays:5});
    assert.equal(updated.digestTime,'09:30');
    assert.deepEqual(updated.tiers,[24,12]);
    assert.equal(updated.lookaheadDays,5);
    assert.equal(updated.senderMode,'own');
  } finally { await pg.close(); }
});
