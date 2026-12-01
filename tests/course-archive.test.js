import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const require=createRequire(import.meta.url);
const {createCourseArchive}=require('../miniprogram/utils/course-archive.js');

test('individual course archives survive reload, remain account scoped and can be restored',()=>{
  const values=new Map(),storage={getStorageSync:key=>values.get(key),setStorageSync:(key,value)=>values.set(key,value)};
  const archive=createCourseArchive(storage);
  archive.set('rain:one','old-course',true);archive.set('rain:one','old-course',true);
  assert.deepEqual(createCourseArchive(storage).ids('rain:one'),['old-course']);
  assert.deepEqual(archive.ids('rain:two'),[]);
  archive.set('rain:two','another-course',true);
  archive.set('rain:one','old-course',false);
  assert.deepEqual(archive.ids('rain:one'),[]);assert.deepEqual(archive.ids('rain:two'),['another-course']);
});

test('course swipe preserves vertical gestures and reveals a reversible action only on a horizontal swipe',()=>{
  let definition;const events=[];
  const path=new URL('../miniprogram/components/course-swipe/index.js',import.meta.url);
  vm.runInNewContext(readFileSync(path,'utf8'),{Component:value=>{definition=value;},Date,require:createRequire(path)});
  const component={...definition.methods,data:{...definition.data,courseId:'old-course',open:false,reducedMotion:true},
    setData(patch){Object.assign(this.data,patch);},triggerEvent:(name,value)=>events.push({name,...value})};
  const event=(x,y,end=false)=>({[end?'changedTouches':'touches']:[{clientX:x,clientY:y}]});
  component.start(event(300,100));component.move(event(295,180));component.end(event(295,180,true));
  assert.equal(component.data.offset,0);
  component.start(event(300,100));component.move(event(200,102));component.end(event(200,102,true));
  assert.equal(component.data.offset,-78);assert.equal(events.at(-1).courseId,'old-course');
  component.action();assert.equal(events.at(-1).name,'action');
  component.close();assert.equal(component.data.offset,0);
});

test('a reversal on the release frame closes the flat course action', () => {
  let definition, now = 100;
  const path = new URL('../miniprogram/components/course-swipe/index.js', import.meta.url);
  vm.runInNewContext(readFileSync(path, 'utf8'), {
    Component: value => { definition = value; },
    Date: { now: () => now },
    require: createRequire(path),
  });
  const component = {
    ...definition.methods,
    data: { ...definition.data, reducedMotion: true, courseId: 'course' },
    setData(patch) { Object.assign(this.data, patch); },
    triggerEvent(_name, detail) { this.revealed = detail.courseId; },
  };
  component.start({ touches: [{ clientX: 200, clientY: 80 }] });
  now += 30;
  component.move({ touches: [{ clientX: 135, clientY: 80 }] });
  assert.equal(component.data.offset, -65);
  now += 8;
  component.end({ changedTouches: [{ clientX: 143, clientY: 80 }] });
  assert.equal(component.revealed, '');
  assert.equal(component.data.offset, 0);
});
