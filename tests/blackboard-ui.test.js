import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

function pageWith(call, wx = {}) {
  let page;
  vm.runInNewContext(readFileSync(new URL('../miniprogram/pages/blackboard/index.js',import.meta.url),'utf8'),{
    Page:value=>{page=value;},setTimeout,clearTimeout,wx:{stopPullDownRefresh(){},...wx},
    require:name=>name.endsWith('/theme')?{withTheme:x=>x}:({call,error:(target,error)=>target.setData({error:error.message})}),
  });
  page.data={...page.data,configured:true,verifiedEmail:true,hasSchoolLogin:true};
  page.setData=value=>Object.assign(page.data,value);
  return page;
}
const event=(field,value)=>({currentTarget:{dataset:{field}},detail:{value}});

test('reminder switch persists immediately, waits for acknowledgement and preserves other form drafts',async()=>{
  const requests=[];let acknowledge;
  const page=pageWith((path,data)=>{requests.push({path,data});return new Promise(resolve=>{acknowledge=resolve;});});
  page.data.mailTo='unsaved@example.invalid';page.data.smtpPassword='unsaved-private-draft';
  const pending=page.toggle(event('enabled',true));
  assert.equal(requests.length,1);
  assert.equal(requests[0].path,'/bb/reminders');
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].data)),{enabled:true});
  assert.equal(page.data.enabled,false);
  acknowledge({enabled:true,enableGrades:false});await pending;
  assert.equal(page.data.enabled,true);
  assert.equal(page.data.mailTo,'unsaved@example.invalid');
  assert.equal(page.data.smtpPassword,'unsaved-private-draft');
});

test('failed immediate save restores confirmed switch state and exposes the reason',async()=>{
  const page=pageWith(async()=>{throw Error('请先验证收件邮箱再开启提醒');});
  await page.toggle(event('enabled',true));
  assert.equal(page.data.enabled,false);assert.match(page.data.error,/验证收件邮箱/);
  assert.equal(page.data.switching,false);
});

test('grades switch saves only its own flag and cannot overlap another switch request',async()=>{
  let requests=0,finish;
  const page=pageWith((path,data)=>{requests++;assert.equal(data.enableGrades,true);assert.equal(data.enabled,undefined);return new Promise(resolve=>{finish=resolve;});});
  page.data.enabled=true;
  const pending=page.toggle(event('enableGrades',true));
  await page.toggle(event('enabled',false));assert.equal(requests,1);
  finish({enabled:true,enableGrades:true});await pending;
  assert.equal(page.data.enableGrades,true);assert.equal(page.data.enabled,true);
});

const status=()=>({configured:true,tiers:[48,24,12],smtpPort:465,items:[],history:[],syncing:false,mailTo:'saved@example.invalid',sid:'12345678'});
test('opening Blackboard queues silent sync, preserves unsaved fields and pull-down forces refresh',async()=>{
  const calls=[];
  const page=pageWith(async(path,data)=>{calls.push({path,data});return path==='/bb/status'?status():{queued:true};});
  page.visible=true;
  await page.refresh(false);
  assert.equal(calls.filter(x=>x.path==='/bb/sync').length,1);
  assert.equal(calls.find(x=>x.path==='/bb/sync').data.force,false);
  page.data.mailTo='draft@example.invalid';page.data.schoolPassword='private-unsaved';
  await page.onPullDownRefresh();
  assert.equal(calls.filter(x=>x.path==='/bb/sync').at(-1).data.force,true);
  assert.equal(page.data.mailTo,'draft@example.invalid');
  assert.equal(page.data.schoolPassword,'private-unsaved');
  assert.equal(page.data.busy,false);assert.equal(page.data.message,'');
});
test('failed refresh clears progress and leaving Blackboard cancels status polling',async()=>{
  const page=pageWith(async(path)=>{if(path==='/bb/status')return status();throw Error('network unavailable');});
  page.visible=true;page.data.message='正在获取';
  await page.refresh();
  assert.equal(page.data.refreshing,false);assert.equal(page.data.busy,false);
  assert.equal(page.data.message,'');assert.equal(page.data.error,'network unavailable');
  page.data.syncing=true;page.schedulePoll();assert.ok(page.poll);
  page.onHide();assert.equal(page.visible,false);
});

test('queued work remains distinct from an executing sync and does not conceal the last source failure',async()=>{
  const page=pageWith(async(path)=>path==='/bb/status'?{...status(),syncQueued:true,syncing:false,mailPaused:true,schoolMessage:'部分课程未能读取'}:{queued:true});
  page.visible=true;await page.refresh(false);
  assert.equal(page.data.syncing,false);assert.equal(page.data.syncQueued,true);
  assert.equal(page.data.mailPaused,true);assert.ok(page.poll);
  page.onHide();
});

test('verified mailbox re-locks after changing and verifying the draft address', async () => {
  const calls = [];
  const page = pageWith(async (path, data) => {
    calls.push(path);
    return { mailTo:data.mailTo };
  });
  page.data.mailTo='old@example.invalid';
  page.editEmail();
  page.field(event('emailDraft','new@example.invalid'));
  await page.verify();
  assert.equal(page.data.mailTo,'old@example.invalid');
  assert.equal(page.data.codeTarget,'new@example.invalid');
  page.field(event('code','123456'));
  await page.confirm();
  assert.equal(page.data.mailTo,'new@example.invalid');
  assert.equal(page.data.editingEmail,false);
  assert.equal(page.data.codeTarget,'');
  assert.deepEqual(calls,['/bb/verify/send','/bb/verify/confirm']);
});

test('blurring a reminder setting saves only that field and does not submit mail drafts', async () => {
  const calls = [];
  const page = pageWith(async (path,data) => { calls.push([path,JSON.parse(JSON.stringify(data))]);return {tiers:[36,12]}; });
  page.data.emailDraft='new@example.invalid';
  page.data.smtpPassword='unsaved';
  await page.blurReminder(event('tierText','36，12'));
  assert.deepEqual(calls,[['/bb/reminders',{tiers:[36,12]}]]);
  assert.equal(page.data.tierText,'36,12');
  assert.equal(page.data.smtpPassword,'unsaved');
  assert.equal(page.data.emailDraft,'new@example.invalid');
});

test('assignment archive requires confirmation, keeps the other item, and can be restored', async () => {
  let confirm = false;
  const requests = [];
  const a = {id:'archived',title:'An assignment',due:'2026-11-20T20:00:00+08:00'};
  const b = {...a,id:'kept'};
  const page = pageWith(async (path,data) => {
    requests.push({path,data});
    return {archivedAssignments:data.archived?[a]:[]};
  }, {showModal: opts => opts.success({confirm})});
  page.setData(page.assignmentLists([a,b]));
  const swipe = {detail:{courseId:a.id}};
  await page.archiveAssignment(swipe);
  assert.equal(requests.length,0);
  assert.equal(page.data.items.length,2);
  confirm=true;
  await page.archiveAssignment(swipe);
  assert.equal(requests[0].path,'/bb/assignments/archive');
  assert.equal(page.data.items.length,1);
  assert.equal(page.data.items[0].id,'kept');
  assert.equal(page.data.archivedItems[0].id,a.id);
  await page.restoreAssignment(swipe);
  assert.equal(requests[1].data.archived,false);
  assert.equal(page.data.items.length,2);
});

test('assignment list puts the nearest future deadlines first and keeps overdue and completed work visible', () => {
  const page = pageWith(async () => {});
  const now = Date.now();
  const items = [
    {id:'completed', due:now + 1000, submitted:true},
    {id:'later', due:now + 240000, submitted:false},
    {id:'older-overdue', due:now - 240000, submitted:false},
    {id:'sooner', due:now + 60000, submitted:null},
    {id:'recently-overdue', due:now - 60000, submitted:false},
    {id:'archived', due:now + 6000, submitted:false},
  ];
  const result = page.assignmentLists(items, [{id:'archived'}]);
  assert.deepEqual(Array.from(result.items, item => item.id),
    ['sooner', 'later', 'recently-overdue', 'older-overdue', 'completed']);
  assert.equal(result.archivedItems[0].id, 'archived');
  assert.equal(items[0].id, 'completed');
});
