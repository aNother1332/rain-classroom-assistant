import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const { createAppearance, TABS } = require("../miniprogram/utils/theme.js");

test("appearance preferences survive navigation and hiding pauses ambient motion without replacing page behavior", () => {
  const storage = new Map(),
    calls = [];
  const wx = {
    getStorageSync: (key) => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    setNavigationBarColor: (value) => calls.push(value),
  };
  const theme = createAppearance(wx);
  let shows = 0,
    hides = 0;
  const definition = theme.withTheme({
    data: { answer: "keep this" },
    onShow() {
      shows++;
    },
    onHide() {
      hides++;
    },
  });
  const bar = {
    setData: (values) => {
      bar.data = values;
    },
  };
  const page = {
    ...definition,
    route: "pages/courses/index",
    data: { ...definition.data },
    getTabBar: () => bar,
    setData(values) {
      Object.assign(this.data, values);
    },
  };
  page.onShow();
  assert.equal(bar.data.selected, 1);
  assert.equal(page.data.theme, "light");
  theme.update({ theme: "light", reducedMotion: true });
  assert.equal(page.data.theme, "light");
  assert.equal(page.data.reducedMotion, true);
  assert.equal(page.data.answer, "keep this");
  assert.equal(shows, 1);
  page.onHide();
  assert.equal(page.data.isForeground, false);
  assert.equal(hides, 1);
  theme.update({ theme: "dark" });
  assert.equal(page.data.theme, "light");
  page.onShow();
  assert.equal(page.data.theme, "dark");
  assert.equal(page.data.isForeground, true);
  assert.equal(createAppearance(wx).state().reducedMotion, true);
  page.onUnload();
  assert.ok(calls.some((x) => x.frontColor === "#000000"));
});
test("a synchronous font setup failure cannot prevent application startup", () => {
  const theme = createAppearance({
    getStorageSync: () => "",
    loadFontFace() {
      throw Error("unsupported font format");
    },
  });
  assert.doesNotThrow(() => theme.initialize());
  assert.equal(theme.state().theme, "light");
});
test("the four tab routes are registered once and use packaged icons for each theme and selection state", () => {
  const app = JSON.parse(
    readFileSync(new URL("../miniprogram/app.json", import.meta.url), "utf8"),
  );
  assert.equal(app.tabBar.custom, true);
  assert.deepEqual(
    app.tabBar.list.map((x) => x.pagePath),
    TABS,
  );
  assert.ok(TABS.every((route) => app.pages.includes(route)));
  for (const icon of ["classroom", "courses", "tasks", "profile"])
    for (const theme of ["dark", "light"])
      for (const state of ["normal", "active"]) {
        const bytes = readFileSync(
          new URL(
            `../miniprogram/assets/icons/${icon}-${theme}-${state}.png`,
            import.meta.url,
          ),
        );
        assert.equal(bytes.subarray(1, 4).toString(), "PNG");
      }
});
test('retired neon preferences preserve theme, motion and business drafts',()=>{
  const storage=new Map([['ui-preferences',{version:5,visualStyle:'neon',theme:'dark',reducedMotion:true}]]),chrome=[];
  const wx={getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),setNavigationBarColor:v=>chrome.push(v)};
  const appearance=createAppearance(wx);
  assert.equal(appearance.state().visualStyle,undefined);
  const definition=appearance.withTheme({data:{selected:['B'],text:'本人草稿'}});
  const page={...definition,data:{...definition.data},setData(v){Object.assign(this.data,v);}};
  page.onShow();
  assert.equal(page.data.visualStyle,undefined);assert.equal(page.data.theme,'dark');assert.equal(page.data.reducedMotion,true);
  assert.deepEqual(page.data.selected,['B']);assert.equal(page.data.text,'本人草稿');assert.equal(page.data.accentColor,'#30d158');
  assert.equal(chrome.at(-1).backgroundColor,'#283b52');assert.equal(createAppearance(wx).state().theme,'dark');
  appearance.update({theme:'light'});assert.equal(page.data.visualStyle,undefined);assert.equal(chrome.at(-1).backgroundColor,'#dceaf8');
  appearance.update({visualStyle:'neon'});assert.equal(page.data.theme,'light');assert.equal(page.data.reducedMotion,true);
  assert.equal(createAppearance(wx).state().visualStyle,undefined);
  page.onUnload();
});
test('system fonts never invoke font downloads',()=>{
  let calls=0;
  const appearance=createAppearance({getStorageSync:()=>({version:4,visualStyle:'flat'}),loadFontFace(){calls++;}});
  appearance.initialize();appearance.update({theme:'dark'});appearance.initialize();assert.equal(calls,0);
});

test("dock follows a horizontal drag and settles before switching pages", async () => {
  const { runInNewContext } = await import("node:vm");
  let definition;
  const switched = [];
  const timers = new Map();
  let now = 1000;
  let timerId = 0;
  const advance = ms => {
    now += ms;
    for (const [id, timer] of timers) {
      if (timer.at > now) continue;
      timers.delete(id);
      timer.run();
    }
  };
  runInNewContext(readFileSync(new URL("../miniprogram/custom-tab-bar/index.js", import.meta.url), "utf8"), {
    Component: value => { definition = value; },
    require: () => ({}),
    wx: { switchTab: ({ url }) => switched.push(url) },
    Date: { now: () => now },
    setTimeout: (run, ms) => { timers.set(++timerId, {run, at:now + ms}); return timerId; },
    clearTimeout: id => timers.delete(id),
  });
  const bar = {
    ...definition.methods,
    data: { ...definition.data, selected: 1 },
    slotWidth: 80,
    setData(patch, done) { Object.assign(this.data, patch); done?.(); },
  };
  const touch = (x, y) => ({ clientX: x, clientY: y });
  bar.startDrag({ touches: [touch(140, 20)] });
  bar.moveDrag({ touches: [touch(152, 60)] });
  bar.endDrag({ changedTouches: [touch(152, 60)] });
  assert.equal(bar.data.dragPosition, -1);
  assert.equal(switched.length, 0);

  bar.startDrag({ touches: [touch(140, 20)] });
  bar.moveDrag({ touches: [touch(192, 21)] });
  assert.equal(bar.data.dragPosition, 1.65);
  assert.equal(switched.length, 0);
  bar.endDrag({ changedTouches: [touch(197, 22)] });
  bar.select({ currentTarget: { dataset: { index: 1 } } });
  assert.equal(bar.data.dragPosition, 2);
  assert.equal(bar.data.selected, 1);
  assert.equal(switched.length, 0);
  advance(170);
  assert.equal(switched.length, 0);
  advance(16);
  assert.deepEqual(switched, ["/pages/blackboard/index"]);
  assert.equal(bar.data.selected, 2);
  assert.equal(bar.data.tracking, false);

  // The destination mounts a different tab-bar instance. It must start at its
  // own selected tab directly, without replaying the previous finger position.
  const destination = {
    ...definition.methods,
    data: { ...definition.data },
    setData(patch) { Object.assign(this.data, patch); },
  };
  destination.syncSelection(2, {theme:'light', reducedMotion:false});
  assert.equal(destination.data.selected, 2);
  assert.equal(destination.data.dragPosition, -1);
  assert.equal(destination.data.tracking, false);
  assert.equal(destination.data.settleDuration, 0);

  bar.select({ currentTarget: { dataset: { index: 0 } } });
  advance(70);
  bar.startDrag({touches:[touch(160, 20)]});
  assert.ok(bar.data.dragPosition > 0 && bar.data.dragPosition < 2);
  bar.endDrag({changedTouches:[touch(160, 20)]});
  bar.select({currentTarget:{dataset:{index:3}}});
  advance(146);
  assert.equal(switched.length, 1);
  advance(70);
  assert.deepEqual(switched, ["/pages/blackboard/index", "/pages/settings/index"]);

  bar.data.reducedMotion = true;
  bar.select({currentTarget:{dataset:{index:1}}});
  assert.equal(switched.at(-1), "/pages/courses/index");
});
