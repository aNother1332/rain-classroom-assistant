import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function loginPage(call,wx={}) {
  let page;const timers=[];
  vm.runInNewContext(readFileSync(new URL('../miniprogram/pages/login/index.js',import.meta.url),'utf8'),{
    Page:p=>{page=p;},require:name=>name.endsWith('/theme')?{withTheme:x=>x}:({call,error:(p,e)=>p.setData({error:e.message})}),
    setTimeout:(fn,ms)=>{timers.push({fn,ms});return timers.length;},clearTimeout(){},wx,
  });
  page.setData=v=>Object.assign(page.data,v);return {page,timers};
}
test('opening login automatically displays an official QR and waits without manual synchronization',async()=>{
  let starts=0;
  const {page}=loginPage(async(path)=>{
    if(path==='/rain/qr/start'){starts++;return {flow:'own-flow',qrImage:'https://official.invalid/qr.png',qrContent:'own-qr'};}
    return path==='/config'?{}:{waiting:true};
  });
  page.onLoad();await flush();
  assert.equal(starts,1);assert.equal(page.data.busy,false);assert.equal(page.data.error,'');
  assert.equal(page.data.qrContent,'own-qr');assert.match(page.data.status,/等待微信扫码/);
  page.onHide();
});
test('refreshing QR uses a new local image path so WeChat cannot reuse a cached expired image',async()=>{
  let generation=0;const writes=[];
  const {page}=loginPage(async(path)=>{
    if(path==='/rain/qr/start')return {flow:'flow-'+(++generation),qrImage:'data:image/png;base64,AA',qrContent:'qr-'+generation};
    return path==='/config'?{}:{waiting:true};
  },{env:{USER_DATA_PATH:'/app-private'},getFileSystemManager:()=>({readdirSync:()=>[],writeFileSync:path=>writes.push(path)})});
  page.onLoad();await flush();const previous=page.data.qrImage;
  await page.startQr();assert.notEqual(page.data.qrImage,previous);
  assert.equal(writes.length,2);assert.equal(page.data.qrContent,'qr-2');page.onHide();
});
test('QR expiry schedules a quiet refresh and page hide prevents that refresh',async()=>{
  const {page,timers}=loginPage(async(path)=>{
    if(path==='/config')return {};
    if(path==='/rain/qr/start')return {flow:'old',qrImage:'https://official.invalid/qr.png'};
    const error=Error('expired');error.code='FLOW_EXPIRED';throw error;
  });
  page.onLoad();await flush();
  assert.equal(page.data.error,'');assert.equal(page.data.flow,'');
  assert.equal(timers.at(-1).ms,0);
  let refreshed=0;page.startQr=()=>{refreshed++;};page.onHide();timers.at(-1).fn();
  assert.equal(refreshed,0);
});

test('refresh polls the new QR while the previous poll is still outstanding', async () => {
  const polled = [];
  let generation = 0;
  let finishOldPoll;
  const {page} = loginPage(async (path, data) => {
    if (path === '/rain/qr/start') {
      return {flow: 'flow-' + (++generation), qrImage: 'https://official.invalid/qr.png'};
    }
    polled.push(data.flow);
    if (data.flow === 'flow-1') return new Promise(resolve => { finishOldPoll = resolve; });
    return {waiting: true};
  });
  page.onLoad();
  await flush();
  await page.startQr();
  assert.deepEqual(polled, ['flow-1', 'flow-2']);
  finishOldPoll({account: {id: 'old-account'}});
  await flush();
  assert.equal(page.data.flow, 'flow-2');
  assert.equal(page.data.error, '');
  page.onHide();
});
