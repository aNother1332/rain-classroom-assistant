import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.js';
import {Blackboard} from '../server/bb.js';
import {startDispatcher} from '../server/dispatcher.js';

test('standalone task leases and user isolation survive a process restart',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'rain-standalone-'));
  let store=new Store(join(dir,'rain.sqlite'),'b'.repeat(64));
  try {
    let bb=new Blackboard(store);
    await bb.jobs('enroll','alice','','','',1000);
    await bb.jobs('enroll','bob','','','',1000);
    assert.deepEqual(await bb.jobs('claim','alice','lease-a','','',1001),{uid:'alice'});
    assert.deepEqual(await bb.jobs('claim','alice','competing','','',1002),{});
    await bb.jobs('finish','alice','wrong-owner','','',2000);
    assert.equal((await bb.jobs('status','alice','','','',2001)).running,true);
    store.close();store=new Store(join(dir,'rain.sqlite'),'b'.repeat(64));bb=new Blackboard(store);
    assert.equal((await bb.jobs('status','alice','','','',2001)).running,true);
    assert.equal((await bb.jobs('status','bob','','','',2001)).queued,true);
    await bb.jobs('finish','alice','lease-a','','',5000);
    assert.deepEqual(await bb.jobs('status','alice','','','',4000),{running:false,queued:false});
    assert.deepEqual(await bb.jobs('claim','alice','recovered','','',5001),{uid:'alice'});
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

test('standalone mail delivery claims deduplicate and uncertain sends never resend',async()=>{
  const store=new Store(':memory:','b'.repeat(64));const bb=new Blackboard(store);
  try {
    const payload=store.encrypt({subject:'HW6',recipient:'alice@example.invalid'});
    await bb.jobs('enqueue','alice','hw6',payload,'reminder',1000);
    await bb.jobs('enqueue','alice','hw6',payload,'reminder',1001);
    assert.deepEqual(await bb.jobs('mail_claim','bob','','','',1002),{});
    assert.equal((await bb.jobs('mail_claim','alice','','','',1002)).payload,payload);
    assert.deepEqual(await bb.jobs('mail_claim','alice','','','',1003),{});
    assert.deepEqual(await bb.jobs('mail_claim','alice','','','',242000),{});
    const messages=(await bb.jobs('history','alice')).messages;
    assert.equal(messages.length,1);assert.equal(messages[0].state,'unknown');
    assert.equal(JSON.stringify(messages).includes('recipient'),false);
    await bb.jobs('remove','bob');
    assert.equal((await bb.jobs('history','alice')).messages.length,1);
  } finally {store.close();}
});

test('local dispatcher skips idle schedules and never overlaps an active worker',async()=>{
  let due=false,reads=0,runs=0,release;
  const bb={store:{rdb:{rpc:async()=>{reads++;return {data:{due},error:null};}}},
    async tick(){runs++;await new Promise(resolve=>{release=resolve;});due=false;return {processed:1};}};
  const worker=startDispatcher(bb,{intervalMs:3600000});
  try {
    await worker.run();assert.equal(runs,0);
    bb.running=true;await worker.run();assert.equal(reads,1);
    bb.running=false;due=true;
    const first=worker.run();await new Promise(resolve=>setImmediate(resolve));
    const second=worker.run();assert.equal(runs,1);
    release();await Promise.all([first,second]);assert.equal(runs,1);
  } finally {if(release)release();await worker.stop();}
});
