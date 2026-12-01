import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {Store} from '../server/store.js';
import {Blackboard} from '../server/bb.js';

test('dispatcher wakes for the earliest known future notification instead of drifting another hour',async()=>{
  const store=new Store(':memory:','b'.repeat(64));
  const next=Date.now()+120000;
  store.put('owner','bb:profile',{icsUrl:'https://bb.example.invalid/calendar/fake',revision:'1',enabled:true,digestTime:'08:00',tiers:[48,24,12],lookaheadDays:14});
  const board=new Blackboard(store,{}, {
    request:async()=>({status:200,bytes:Buffer.from('BEGIN:VCALENDAR\nEND:VCALENDAR')}),
    run:async()=>({items:[],degraded:true,state:{sent:{}},session:{},mails:[],nextMailAt:new Date(next).toISOString()}),
  });
  try {
    await board.jobs('enroll','owner');assert.equal((await board.tick()).ok,true);
    const row=store.db.prepare('SELECT due FROM bb_schedule WHERE uid=?').get('owner');
    assert.ok(Math.abs(row.due-next)<1000,'next known trigger must control the durable wake-up');
  }finally{store.close();}
});

test('one-hour batches send at the first trigger, pull forward neighbours and retain per-alert deduplication',()=>{
  const script=String.raw`
import sys,copy,datetime as dt
from unittest.mock import patch
sys.path.insert(0,'server/blackboard')
import runner,checker
def at(s):return dt.datetime.fromisoformat(s)
def item(id,due):return {'id':id,'title':id,'course':'TEST','due':at(due),'submitted':False,'source':'cli'}
rows=[item('A','2026-11-16T07:30:00+08:00'),item('B','2026-11-16T08:10:00+08:00'),item('C','2026-11-16T08:31:00+08:00'),item('D','2026-11-16T08:30:00+08:00')]
def key(i,tier):return f"esc:{i['id']}:{i['due'].isoformat()}:{tier}h"
def scan(rows,state,time,digest='23:00',grades='',archived=()):
 data={'enabled':True,'state':state,'digestTime':digest,'config':{'TEST_NOW':time},'archivedAssignmentIds':list(archived)}
 with patch.object(checker,'acquire_items',return_value=(copy.deepcopy(rows),False,grades)):
  return runner.run(data)
state={'sent':{key(i,48):'2026-11-14' for i in rows}}
r=scan(rows,state,'2026-11-15T07:30:00+08:00')
assert len(r['mails'])==1, 'simultaneous and adjacent notices must be one email'
m=r['mails'][0]
for i in [rows[0],rows[1],rows[3]]:
 assert key(i,24) in m['id'], 'future alert inside the anchor hour was not pulled forward'
 assert key(i,24) in r['state']['sent']
assert key(rows[2],24) not in r['state']['sent'], 'a 61-minute alert was pulled into the batch'
assert m['plain'].count('TEST · A')==1
assert 'TEST · C' not in m['plain']
assert r.get('nextMailAt')=='2026-11-15T08:31:00+08:00'
r2=scan(rows,r['state'],'2026-11-15T08:10:00+08:00')
assert not r2['mails'], 'pulled-forward keys must not send again at their original time'
r3=scan(rows,r2['state'],'2026-11-15T08:31:00+08:00')
assert len(r3['mails'])==1 and key(rows[2],24) in r3['mails'][0]['id']
# No initial trigger: do not send a lone future alert early.
future=[item('F','2026-11-17T08:00:00+08:00')]
r=scan(future,{'sent':{}},'2026-11-15T07:30:00+08:00')
assert not r['mails'] and not r['state']['sent']
assert r['nextMailAt']=='2026-11-15T08:00:00+08:00'
# Daily digest can anchor a future tier; overlapping assignment appears once.
one=[item('E','2026-11-16T08:40:00+08:00')]
r=scan(one,{'sent':{key(one[0],48):'old'}},'2026-11-15T08:00:00+08:00','08:00')
assert len(r['mails'])==1 and r['mails'][0]['kind']=='combined'
assert 'dig:2026-11-15' in r['mails'][0]['id'] and key(one[0],24) in r['mails'][0]['id']
assert r['mails'][0]['plain'].count('TEST · E')==1
assert not scan(one,r['state'],'2026-11-15T08:40:00+08:00','08:00')['mails']
# Merge tomorrow's digest across midnight and consume tomorrow's key, not twice.
one=[item('N','2026-11-16T23:50:00+08:00')]
r=scan(one,{'sent':{key(one[0],48):'old','dig:2026-11-15':'old'}},'2026-11-15T23:50:00+08:00','00:20')
assert len(r['mails'])==1 and 'dig:2026-11-16' in r['mails'][0]['id']
assert not scan(one,r['state'],'2026-11-16T00:20:00+08:00','00:20')['mails']
# Detected grade changes can share the current email; no future grade is invented.
one=[item('G','2026-11-16T09:00:00+08:00')]
r=scan(one,{'sent':{key(one[0],48):'old','dig:2026-11-15':'old'}},'2026-11-15T08:15:00+08:00','08:00','TEST grade 90')
assert len(r['mails'])==1 and 'TEST grade 90' in r['mails'][0]['plain'] and key(one[0],24) in r['mails'][0]['id']
# Muting A before a scan keeps its row visible to the app while excluding it from mail.
r=scan(rows,{'sent':{}},'2026-11-15T07:30:00+08:00',archived=('A',))
assert 'A' in {it['id'] for it in r['items']}
assert all('TEST · A' not in message['plain'] for message in r['mails'])
assert all(key(rows[0],24) not in message['id'] for message in r['mails'])
# Muting A after a batch has been queued removes it from both subject and body.
r=scan(rows,{'sent':{}},'2026-11-15T07:30:00+08:00')
from mail_batch import filter_queued_mail
filtered=filter_queued_mail(r['mails'][0],{'A'})
assert 'TEST · A' not in filtered['plain'] and 'TEST · B' in filtered['plain']
assert 'TEST A' not in filtered['subject'] and 'TEST B' in filtered['subject']
assert filter_queued_mail(r['mails'][0],{'A','B','C','D'}) is None
# A grades note in a merged job survives when all assignment rows are muted.
r=scan(one,{'sent':{key(one[0],48):'old','dig:2026-11-15':'old'}},'2026-11-15T08:15:00+08:00','08:00','TEST grade 90')
filtered=filter_queued_mail(r['mails'][0],{'G'})
assert filtered['subject']=='Blackboard 成绩更新' and 'TEST grade 90' in filtered['plain']
assert 'TEST · G' not in filtered['plain']
print('anchor, boundaries, no chain, dedup, digest, midnight and grades verified')
`;
  const r=spawnSync(process.platform==='win32'?'python':'python3',['-c',script],{cwd:new URL('..',import.meta.url),encoding:'utf8',windowsHide:true,env:{...process.env,PYTHONIOENCODING:'utf-8'}});
  assert.equal(r.status,0,r.stderr);
});

test('assignment archives are scoped by owner and rechecked at delivery time for already queued mail', async () => {
  const store = new Store(':memory:','b'.repeat(64));
  const row = {id:'only-owner',title:'Private assignment',due:'2026-11-20T21:00:00+08:00',submitted:false};
  const inputs=[];
  const board=new Blackboard(store,{}, {
    request:async()=>({status:200,bytes:Buffer.from('BEGIN:VCALENDAR\nEND:VCALENDAR')}),
    resolve:async()=>({address:{address:'8.8.8.8'}}),
    run:async input=>{
      inputs.push(input);
      if(input.op==='send') return {suppressed:true};
      return {items:[row],degraded:true,state:{sent:{}},session:{},mails:[]};
    },
  });
  const profile={icsUrl:'https://bb.example.invalid/calendar/feed/test',mailTo:'student@example.invalid',revision:'v1',enabled:true,tiers:[48,24,12],lookaheadDays:14};
  try {
    store.put('__blackboard_system__','default-smtp',{host:'smtp.example.invalid',port:465,user:'sender@example.invalid',password:'synthetic'});
    store.put('owner','bb:profile',profile);store.put('other','bb:profile',profile);
    store.put('owner','bb:email',{email:profile.mailTo,verified:true});
    store.put('owner','bb:snapshot',{items:[row]});
    await board.jobs('enqueue','owner','pending',store.encrypt({id:'pending',kind:'digest',revision:profile.revision,recipient:profile.mailTo}),'digest');
    await assert.rejects(board.archiveAssignment('other',row.id,true),/作业已更新/);
    assert.equal((await board.archiveAssignment('owner',row.id,true)).archivedAssignments[0].id,row.id);
    assert.equal((await board.profile('other')).archivedAssignments.length,0);
    assert.equal((await board.tick()).ok,true);
    assert.deepEqual(inputs.filter(i=>i.op==='sync')[0].archivedAssignmentIds,[row.id]);
    assert.deepEqual(inputs.filter(i=>i.op==='send')[0].archivedAssignmentIds,[row.id]);
    assert.equal((await board.jobs('history','owner')).messages[0].state,'failed');
    assert.equal((await board.archiveAssignment('owner',row.id,false)).archivedAssignments.length,0);
  } finally {store.close();}
});
