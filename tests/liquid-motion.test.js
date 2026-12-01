import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const motion=require('../miniprogram/utils/motion.js');
const {createAppearance}=require('../miniprogram/utils/theme.js');
test('success effects are foreground-only, respect reduced motion and cannot throw into business operations',()=>{
  let vibrations=0;
  const appearance=createAppearance({getStorageSync:()=>({}),vibrateShort(){vibrations++;}});
  const definition=appearance.withTheme({});
  const page={...definition,route:'pages/home/index',data:{...definition.data},
    setData(patch){Object.assign(this.data,patch);}};
  page.onShow();motion.celebrate();assert.equal(vibrations,1);
  appearance.update({reducedMotion:true});motion.celebrate();assert.equal(vibrations,1);
  page.onHide();motion.celebrate();assert.equal(vibrations,1);
  page.onUnload();
  const off=motion.subscribe(()=>{throw Error('failed renderer');});
  assert.doesNotThrow(()=>motion.celebrate());off();
});

test('check-in feedback appears once in the foreground and can be handed to the matching classroom',()=>{
  motion.stageCheckin('account-A','room-1');
  assert.equal(motion.takeCheckin('account-B','room-1'),false);
  assert.equal(motion.takeCheckin('account-A','room-2'),false);
  assert.equal(motion.takeCheckin('account-A','room-1'),true);
  assert.equal(motion.takeCheckin('account-A','room-1'),false);

  let vibrations=0;
  const appearance=createAppearance({getStorageSync:()=>({}),vibrateShort(){vibrations++;}});
  const definition=appearance.withTheme({});
  const page={...definition,route:'pages/home/index',data:{...definition.data},
    setData(patch){Object.assign(this.data,patch);}};
  page.onShow();
  motion.celebrate('checkin');
  assert.equal(page.data.checkinFeedback,true);
  motion.celebrate('checkin');
  assert.equal(vibrations,1);
  page.onHide();
  motion.celebrate('checkin');
  assert.equal(page.data.checkinFeedback,false);
});
