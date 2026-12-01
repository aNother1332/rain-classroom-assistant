import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { createMonitor } = require("../miniprogram/utils/rain-monitor.js");
const { groups, rangeStart } = require("../miniprogram/utils/course-list.js");
function setup(mode = "immediate") {
  const storage = new Map([["enter-mode", mode]]),
    requests = [],
    modals = [],
    timers = new Map(),
    checked = new Set();
  let serial = 0;
  const account = { id: "own", profile: { name: "自己" }, node: "yuketang" };
  const control = {
    lessons: [
      { id: "a", title: "电路", courseId: "course" },
      { id: "b", title: "信号", courseId: "signal" },
    ],
    accounts: [account],
    answer: [false, true],
    fail: false,
    wait: null,
  };
  const api = {
    account: () => storage.get("active-account"),
    canAutoRefresh: () => true,
    call: async (path, data) => {
      requests.push({ path, data });
      if (path === "/rain/accounts") return { accounts: control.accounts };
      if (path === "/rain/lessons") {
        if (control.wait) await control.wait;
        if (control.fail) throw Error("网络中断");
        return {
          lessons: control.lessons.map((x) => ({
            ...x,
            appCheckin: checked.has(x.id)
              ? { state: "success", at: 1000 }
              : null,
          })),
        };
      }
      if (path === "/rain/checkin") {
        checked.add(data.lessonId);
        return { entered: true };
      }
      throw Error(path);
    },
  };
  const wx = {
    getStorageSync: (k) => storage.get(k),
    setStorageSync: (k, v) => storage.set(k, v),
    showModal: (options) => {
      modals.push(options);
      if (control.modal) return control.modal(options);
      options.success({ confirm: control.answer.shift() ?? false });
    },
    navigateTo: () => {
      throw Error("Automatic checkin must not navigate");
    },
  };
  const clock = {
    now: () => 100000,
    setTimeout: (fn, delay) => {
      timers.set(++serial, { fn, delay });
      return serial;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  const monitor = createMonitor(api, wx, clock);
  return {
    monitor,
    control,
    requests,
    modals,
    timers,
    checked,
    tick: async () => {
      const [id, timer] = timers.entries().next().value;
      timers.delete(id);
      await timer.fn();
    },
  };
}
test("foreground checks every five seconds, automatically checks all lessons once and never navigates", async () => {
  const s = setup();
  await s.monitor.start();
  assert.deepEqual([...s.checked], ["a", "b"]);
  assert.equal([...s.timers.values()][0].delay, 5000);
  assert.ok(s.monitor.state().lessons.every((x) => x.checked));
  await s.tick();
  assert.equal(s.requests.filter((x) => x.path === "/rain/checkin").length, 2);
  assert.equal(s.requests.filter((x) => x.path === "/rain/accounts").length, 1);
  s.monitor.stop();
  assert.equal(s.timers.size, 0);
  const count = s.requests.length;
  await s.monitor.refresh();
  assert.equal(s.requests.length, count);
});
test("ask confirms each lesson and cancellation is not prompted again every five seconds", async () => {
  const s = setup("ask");
  await s.monitor.start();
  assert.equal(s.modals.length, 2);
  assert.deepEqual([...s.checked], ["b"]);
  await s.tick();
  assert.equal(s.modals.length, 2);
  s.monitor.stop();
  await s.monitor.start();
  assert.equal(s.modals.length, 3);
});
for (const mode of ["notify", "off"])
  test(
    mode + " detects courses without a modal or automatic attendance",
    async () => {
      const s = setup(mode);
      await s.monitor.start();
      await s.tick();
      assert.equal(s.modals.length, 0);
      assert.equal(s.checked.size, 0);
      assert.equal(s.monitor.state().lessons.length, 2);
      if (mode === "notify") {
        await Promise.all([s.monitor.sign("a"), s.monitor.sign("a")]);
        assert.equal(
          s.requests.filter((x) => x.path === "/rain/checkin").length,
          1,
        );
      }
    },
  );
test("hiding during an outstanding detection prevents late checkins and duplicate foreground requests", async () => {
  const s = setup();
  let release;
  s.control.wait = new Promise((r) => (release = r));
  const first = s.monitor.start();
  const duplicate = s.monitor.refresh({ accounts: true, force: true });
  await new Promise((r) => setImmediate(r));
  s.monitor.stop();
  release();
  await Promise.all([first, duplicate]);
  assert.equal(s.checked.size, 0);
  assert.equal(s.timers.size, 0);
  assert.equal(s.requests.filter((x) => x.path === "/rain/lessons").length, 1);
});
test("network failures back off, success restores five seconds, and unbound users do not poll", async () => {
  const s = setup("off");
  s.control.fail = true;
  await s.monitor.start();
  assert.equal([...s.timers.values()][0].delay, 10000);
  s.control.fail = false;
  await s.tick();
  assert.equal([...s.timers.values()][0].delay, 5000);
  const empty = setup();
  empty.control.accounts = [];
  await empty.monitor.start();
  assert.equal(empty.timers.size, 0);
});
test("switching accounts during a pending modal cannot sign for the previous identity", async () => {
  const s = setup("ask");
  s.control.accounts.push({
    id: "other",
    profile: { name: "另一账号" },
    node: "pro",
  });
  let confirm;
  s.control.modal = (options) => {
    confirm = options.success;
  };
  const first = s.monitor.start();
  await new Promise((r) => setImmediate(r));
  const switched = s.monitor.selectAccount("other");
  confirm({ confirm: true });
  await Promise.all([first, switched]);
  assert.equal(s.checked.size, 0);
  s.control.modal = (options) => options.success({ confirm: true });
  await s.tick();
  assert.equal(s.checked.size, 2);
  assert.ok(
    s.requests
      .filter((x) => x.path === "/rain/checkin")
      .every((x) => x.data.accountId === "other"),
  );
});
test("course groups distinguish unknown attendance, app entry and official status, with truthful time coverage", () => {
  const now = Date.UTC(2026, 10, 12),
    recent = now - 86400000;
  const history = {
    courses: [{ id: "c", title: "电路", teacher: "老师" }],
    records: [
      {
        id: "one",
        courseId: "c",
        title: "电路",
        firstSeenAt: recent,
        appCheckin: { state: "success", at: recent },
      },
      { id: "two", courseId: "c", title: "电路", firstSeenAt: recent - 1000 },
      {
        id: "old",
        courseId: "c",
        title: "电路",
        firstSeenAt: now - 40 * 86400000,
        officialAttendance: "缺勤",
      },
    ],
  };
  const list = groups(history, [], 0, {}, now);
  assert.equal(list[0].count, 2);
  assert.deepEqual(
    list[0].lessons.map((x) => x.statusLabel),
    ["本机入课成功", "签到状态未知"],
  );
  assert.equal(list[0].lessons[0].timeSource, "首次发现");
  assert.equal(groups(history, [], 2, {}, now)[0].count, 3);
  assert.equal(
    rangeStart(1, Date.UTC(2026, 0, 10)),
    Date.UTC(2025, 7, 1) - 8 * 3600000,
  );
});

test("unchanged lesson polls retain the list reference and keep the five-second schedule", async () => {
  const s = setup("off");
  await s.monitor.start();
  const list = s.monitor.state().lessons;
  await s.tick();
  assert.strictEqual(s.monitor.state().lessons, list);
  assert.equal([...s.timers.values()][0].delay, 5000);
  s.control.lessons[0].room = "更新的教室";
  await s.tick();
  assert.notStrictEqual(s.monitor.state().lessons, list);
  assert.equal(s.monitor.state().lessons[0].room, "更新的教室");
});


test("each completed manual entry asks to renew the session", async () => {
  const s=setup("off");
  await s.monitor.start();
  await s.monitor.sign("a",{refreshSession:true,feedback:"classroom"});
  await s.monitor.sign("a",{refreshSession:true,feedback:"classroom"});
  assert.deepEqual(s.requests.filter(item=>item.path==="/rain/checkin").map(item=>item.data),[
    {accountId:"own",lessonId:"a",refreshSession:true},
    {accountId:"own",lessonId:"a",refreshSession:true},
  ]);
  s.monitor.stop();
});
