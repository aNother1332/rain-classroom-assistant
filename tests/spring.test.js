import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
const {createSpring,project,rubberband}=require('../miniprogram/utils/spring.js');
function fixture(value=0){
  const frames=new Map();let at=0,id=0;const values=[];
  const spring=createSpring({value,now:()=>at,schedule:fn=>{frames.set(++id,fn);return id;},cancel:id=>frames.delete(id),onUpdate:x=>values.push(x)});
  const step=()=>{at+=16;const work=[...frames.values()];frames.clear();for(const fn of work)fn();};
  const finish=()=>{for(let i=0;i<120&&frames.size;i++)step();assert.equal(frames.size,0);};
  return {spring,frames,values,step,finish};
}
test('course spring settles without overshoot and can be grabbed or reversed at its current position',()=>{
  const f=fixture();f.spring.to(-78);for(let i=0;i<6;i++)f.step();
  const current=f.spring.value;assert.ok(current<0&&current>-78);assert.ok(f.spring.velocity<0);
  f.spring.to(0);assert.equal(f.spring.value,current);assert.ok(f.spring.velocity<0);
  f.finish();assert.equal(f.spring.value,0);
  const g=fixture();g.spring.to(-78);g.finish();assert.equal(g.spring.value,-78);assert.ok(g.values.every(x=>x>=-78&&x<=0));
  g.spring.to(0);g.step();const grabbed=g.spring.value;g.spring.stop();g.step();assert.equal(g.spring.value,grabbed);assert.equal(g.frames.size,0);
});
test('course flick projection respects direction, drag boundaries resist smoothly, and cancellation removes frames',()=>{
  assert.ok(project(-15,-600)<-39);assert.ok(project(-60,600)>-39);
  assert.equal(rubberband(-40),-40);assert.ok(rubberband(40)>0&&rubberband(40)<40);assert.ok(rubberband(-120)<-78&&rubberband(-120)>-120);
  const f=fixture(-30);f.spring.to(-78,-500);f.step();assert.ok(f.spring.value<-30);f.spring.jump(-20);f.step();assert.equal(f.spring.value,-20);assert.equal(f.frames.size,0);
});
