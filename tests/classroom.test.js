import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mergeCookies, normalizePresentation, Rain } from '../server/rain.js';
import { ingestEvent } from '../server/events.js';
import { Store } from '../server/store.js';
const require = createRequire(import.meta.url),
  logic = require('../miniprogram/utils/classroom.js');
test('timeline catch-up preserves publication, server timestamps and close state', () => {
  const l = { questions: {} };
  ingestEvent(l, {
    op: 'hello',
    timeline: [
      { type: 'problem', prob: 'q1', dt: 1700000000, limit: 60 },
      { op: 'extendtime', prob: 'q1', extend: 30 },
      { op: 'problemfinished', prob: 'q1' },
    ],
  });
  assert.equal(l.questions.q1.published, true);
  assert.equal(l.questions.q1.dt, 1700000000);
  assert.equal(l.questions.q1.limit, 90);
  assert.equal(l.questions.q1.closed, true);
});
test('event reduction never mutates manually chosen answers', () => {
  const state = {
    questions: [{ id: 'q1', published: false, limit: 20 }],
    selected: ['B'],
    text: 'my answer',
  };
  const next = logic.reduceEvent(state, {
    op: 'unlockproblem',
    problem: { id: 'q1', dt: 1700000000 },
  });
  assert.equal(next.questions[0].published, true);
  assert.deepEqual(next.selected, ['B']);
  assert.equal(next.text, 'my answer');
  assert.equal(state.questions[0].published, false);
  assert.equal(
    logic.status({ published: true, dt: 1700000000, limit: 10 }, 1700000020000),
    '已超时',
  );
  assert.notEqual(logic.draftKey('user-a', 'lesson', 'q'), logic.draftKey('user-b', 'lesson', 'q'));
});
test('cookie refresh preserves equals and handles deletion', () => {
  assert.equal(
    mergeCookies('sessionid=a; csrftoken=old', ['csrftoken=new; Path=/', 'token=a=b==; Secure']),
    'sessionid=a; csrftoken=new; token=a=b==',
  );
  assert.equal(mergeCookies('sessionid=a', ['sessionid=; Max-Age=0']), '');
});
test('real APK cover_url, embedded question and option formats normalize', () => {
  const p = normalizePresentation({
    Title: 'lecture',
    slides: [
      {
        id: 1,
        cover_url: 'one.jpg',
        problem: { prob: 'q', type: 2, body: '<p>题目</p>', options: { A: '甲', B: '乙' } },
      },
    ],
  });
  assert.equal(p.slides[0].cover, 'https://qn-scd1.yuketang.cn/one.jpg');
  assert.equal(p.slides[0].problem.id, 'q');
  assert.deepEqual(p.slides[0].problem.options, [
    { key: 'A', text: '甲' },
    { key: 'B', text: '乙' },
  ]);
});
test('dynamic QR response is an explicit fallback, never a successful checkin', () => {
  const r = new Rain(null);
  assert.throws(
    () => r.ok({ code: 50070 }),
    (e) => e.code === 'DYNAMIC_QR_REQUIRED',
  );
  assert.throws(
    () => r.ok({ code: 50028 }),
    (e) => e.code === 'RAIN_50028',
  );
});
test('QR login can recover a successful authorization after a foreground response was lost', async () => {
  const store = new Store(':memory:', 'c'.repeat(64));
  try {
    const rain = new Rain(store);
    store.put('u', 'flow:f', { token: 'qr-token', node: 'yuketang', expires: Date.now() + 60000 });
    let upstreamCalls = 0;
    rain.call = async () => { upstreamCalls++; return { json: { code: 0 } }; };
    rain.finishLogin = async () => ({ id: 'yuketang:user', profile: { name: 'Test' } });
    const first = await rain.qrPoll('u', 'f');
    const recovered = await rain.qrPoll('u', 'f');
    assert.deepEqual(recovered, first);
    assert.equal(upstreamCalls, 1);
    await assert.rejects(rain.flow('other-user', 'f'), e => e.code === 'FLOW_EXPIRED');
  } finally { store.close(); }
});

test('official HTTP 400 / 50400 is QR expiry rather than a backend connection failure',async()=>{
  const store=new Store(':memory:','c'.repeat(64));
  try {
    store.put('owner','flow:expired',{token:'anonymous',node:'yuketang',expires:Date.now()+60000});
    const rain=new Rain(store,{request:async()=>({status:400,headers:{},bytes:Buffer.from('{"code":50400,"msg":"BAD_REQUEST","data":null}')})});
    await assert.rejects(rain.qrPoll('owner','expired'),e=>e.code==='FLOW_EXPIRED');
  } finally {store.close();}
});

test('closed and expired questions and legacy overtime requests never reach the official answer endpoint', async () => {
  const rain = new Rain(null);
  let question = { id:'q', published:true, type:1, dt:Math.floor(Date.now()/1000)-120, limit:30 };
  rain.question = async () => ({a:{},q:question});
  const calls = [];
  rain.call = async (_a,path,options) => { calls.push({path,options});return {json:{code:0,data:{accepted:true}}}; };
  const answer = {lessonId:'lesson',questionId:'q',result:['B']};
  await assert.rejects(rain.answer('owner','account',answer), {code:'QUESTION_CLOSED'});
  question = {...question,dt:Date.now(),closed:true};
  await assert.rejects(rain.answer('owner','account',answer), {code:'QUESTION_CLOSED'});
  question = {...question,closed:false};
  await assert.rejects(rain.answer('owner','account',{...answer,retry:true}), {code:'QUESTION_CLOSED'});
  assert.equal(calls.length,0);
  assert.deepEqual(await rain.answer('owner','account',answer),{accepted:true});
  assert.equal(calls[0].path,'/api/v3/lesson/problem/answer');
  assert.deepEqual(calls[0].options.body.result,['B']);
});
