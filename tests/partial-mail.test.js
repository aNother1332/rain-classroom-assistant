import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {Store} from '../server/store.js';
import {Blackboard} from '../server/bb.js';

test('backend delivers only the verified partial-scan contract and exposes the partial state truthfully',async()=>{
  const store=new Store(':memory:','d'.repeat(64)),sent=[];
  const profile={icsUrl:'https://bb.example.invalid/calendar/fake',sid:'12345678',schoolPassword:'synthetic',mailTo:'student@example.invalid',enabled:true,revision:'r1',digestTime:'08:00',tiers:[48,24,12],lookaheadDays:14,senderMode:'default'};
  store.put('owner','bb:profile',profile);
  store.put('owner','bb:email',{email:profile.mailTo,verified:true});
  store.put('owner','bb:auth-status',{verified:true});
  store.put('__blackboard_system__','default-smtp',{host:'smtp.example.invalid',port:465,user:'sender@example.invalid',password:'synthetic'});
  const board=new Blackboard(store,{}, {
    request:async()=>({status:200,bytes:Buffer.from('BEGIN:VCALENDAR\nEND:VCALENDAR')}),
    resolve:async()=>({address:{address:'8.8.8.8'}}),
    run:async input=>{
      if(input.op==='send'){sent.push(input.mail);return {accepted:true};}
      return {items:[{id:'valid',submitted:false},{id:'unknown',submitted:null}],degraded:true,partialMail:true,mailPaused:false,
        session:{},schoolReason:'BB_PARTIAL',state:{sent:{'esc:valid:24h':'2026-11-14'}},
        mails:[{id:'esc:valid:24h',kind:'escalate',subject:'已核实作业',plain:'未提交',html:'<p>未提交</p>'}]};
    },
  });
  try {
    await board.jobs('enroll','owner');
    assert.equal((await board.tick()).ok,true);
    assert.equal(sent.length,1);
    const result=await board.profile('owner');
    assert.equal(result.mailPartial,true);assert.equal(result.mailPaused,false);assert.equal(result.degraded,true);
    assert.match(result.lastSource,/学校登录/);
    assert.equal(result.items[1].submitted,null);
    assert.equal(result.history[0].state,'accepted');
    await board.jobs('enroll','owner');await board.tick();assert.equal(sent.length,1);
  } finally {store.close();}
});

test('one upcoming attempt 404 must not suppress reminder mail for other verified assignments',()=>{
  const script=String.raw`
import sys,json,subprocess
from unittest.mock import patch
sys.path.insert(0,'server/blackboard')
import runner,checker
rows=[
 {'courseCode':'SME212','courseName':'集成电路','assignment':{'id':'101','title':'HW2','grading':{'due':'2026-11-14T23:59:00+08:00'}},'attemptSummary':{'state':'submitted'}},
 {'courseCode':'SME105','courseName':'电路分析','assignment':{'id':'102','title':'HW7','grading':{'due':'2026-11-15T23:59:00+08:00'}},'attemptSummary':{'state':'not_attempted'}},
 {'courseCode':'MA212','courseName':'概率论','assignment':{'id':'103','title':'Week10','grading':{'due':'2026-11-16T12:00:00+08:00'}}},
]
report={'ok':True,'data':{'partial':True,'coursesScanned':19,'assignments':rows,'failures':[{'stage':'attempts','columnId':'103','status':404,'code':'SERVICE_HTTP_ERROR'}]}}
def scan(*args,**kwargs):return subprocess.CompletedProcess(args,0,stdout=json.dumps(report),stderr='')
data={'op':'sync','enabled':True,'icsText':'BEGIN:VCALENDAR\nEND:VCALENDAR','config':{'SCHOOL_PASSWORD':'synthetic','CAMPUS_SID':'12345678','ICS_URL':'https://bb.example.invalid/calendar/fake','TEST_NOW':'2026-11-14T00:15:00+08:00'},'state':{'sent':{},'grades':{}}}
with patch.object(checker.shutil,'which',return_value='/fake/campus-cli'),patch.object(checker.subprocess,'run',side_effect=scan):
 result=runner.run(data)
assert result.get('partialMail') is True, 'one failed assignment currently suppresses every valid reminder'
assert result['degraded'] and not result['mailPaused']
assert len(result['items'])==3
assert result['items'][2]['submitted'] is None
assert len(result['mails'])==1
assert all(m['kind']=='escalate' for m in result['mails'])
assert any('HW2' in m['plain'] and '已提交' in m['plain'] for m in result['mails'])
assert any('HW7' in m['plain'] and '未提交' in m['plain'] for m in result['mails'])
assert not any('Week10' in m['plain'] for m in result['mails'])
assert not any('降级' in m['plain'] for m in result['mails'])
assert not any(':103:' in k for k in result['state']['sent'])
# A repeated scan cannot enqueue the same successfully generated reminders again.
data['state']=result['state']
with patch.object(checker.shutil,'which',return_value='/fake/campus-cli'),patch.object(checker.subprocess,'run',side_effect=scan):
 repeated=runner.run(data)
assert not repeated['mails']
# Whole-course errors have unknown scope and must still pause mail.
report['data']['failures'].append({'stage':'assignments','courseCode':'OTHER','status':503})
with patch.object(checker.shutil,'which',return_value='/fake/campus-cli'),patch.object(checker.subprocess,'run',side_effect=scan):
 failed=runner.run(data)
assert failed['mailPaused'] and not failed['mails']
print(json.dumps({'verifiedMailContinues':True,'unknownNeverInvented':True,'deduplicated':True}))
`;
  const r=spawnSync(process.platform==='win32'?'python':'python3',['-c',script],{cwd:new URL('..',import.meta.url),encoding:'utf8',windowsHide:true,env:{...process.env,PYTHONIOENCODING:'utf-8'}});
  assert.equal(r.status,0,r.stderr);
});
