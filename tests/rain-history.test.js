import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/store.js";
import { Rain } from "../server/rain.js";
import { createApplication } from "../server/index.js";
const env = {
  DEV_AUTH: "true",
  HOST: "127.0.0.1",
  SESSION_MASTER_KEY: "c".repeat(64),
  DATABASE_PATH: ":memory:",
};
function setup() {
  const store = new Store(":memory:", env.SESSION_MASTER_KEY),
    calls = [],
    control = {failReentry:false};
  const rain = new Rain(store, {
    request: async (url, options) => {
      const path = new URL(url).pathname;
      calls.push(path);
      let json;
      if (path === "/api/v3/classroom/on-lesson")
        json = {
          code: 0,
          data: {
            onLessonClassrooms: [
              {
                lessonId: "a",
                classroomId: 22,
                name: "电路分析",
                teacherName: "老师",
                startTime: 1794400000,
              },
              { lessonId: "b", classroomId: 33, name: "信号与系统" },
            ],
          },
        };
      else if (path === "/api/v3/lesson/checkin")
        json =
          JSON.parse(options.body).lessonId === "b"
            ? { code: 50070 }
            : control.failReentry
              ? { code: 50070 }
              : { code: 0, data: { lessonToken: "private-token-"+calls.filter(call=>call===path).length } };
      else if (path === "/v2/api/web/courses/list")
        json = {
          errcode: 0,
          data: {
            list: [
              {
                classroom_id: 22,
                course: { name: "电路分析" },
                teacher: { name: "老师" },
                term: 20261,
              },
            ],
          },
        };
      else throw Error(path);
      return {
        status: 200,
        headers: {},
        bytes: Buffer.from(JSON.stringify(json)),
      };
    },
  });
  store.put("u", "accounts", [
    {
      id: "account",
      node: "yuketang",
      cookie: "private-cookie",
      userId: "123",
      profile: { name: "自己" },
    },
  ]);
  return { store, rain, calls, control };
}
test("history persists detection and checkin outcomes, deduplicates entries and never invents official attendance", async () => {
  const { store, rain, calls } = setup();
  try {
    await rain.lessons("u", "account");
    let history = await rain.history("u", "account", true);
    assert.equal(history.courses[0].id, "22");
    assert.equal(history.records.length, 2);
    assert.equal(history.records[0].officialAttendance, null);
    await Promise.all([
      rain.checkin("u", "account", "a"),
      rain.checkin("u", "account", "a"),
    ]);
    await rain.checkin("u", "account", "a");
    assert.equal(calls.filter((x) => x === "/api/v3/lesson/checkin").length, 1);
    await assert.rejects(
      rain.checkin("u", "account", "b"),
      (e) => e.code === "DYNAMIC_QR_REQUIRED",
    );
    history = await rain.history("u", "account", true);
    assert.equal(
      calls.filter((x) => x === "/v2/api/web/courses/list").length,
      1,
    );
    assert.equal(
      history.records.find((x) => x.id === "a").appCheckin.state,
      "success",
    );
    assert.equal(
      history.records.find((x) => x.id === "b").appCheckin.state,
      "dynamic",
    );
    assert.equal(history.officialHistoryAvailable, false);
    assert.ok(!JSON.stringify(history).includes("private-"));
    await assert.rejects(
      rain.history("someone-else", "account", true),
      (e) => e.code === "RAIN_AUTH_REQUIRED",
    );
  } finally {
    store.close();
  }
});
test("history HTTP derives ownership from session, ignores forged UID, and account deletion clears only own history", async () => {
  const { store, rain } = setup();
  const app = createApplication(env, { store, rain });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + app.server.address().port;
  const post = async (path, token, data) => {
    const r = await fetch(origin + path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify(data),
    });
    return { status: r.status, data: await r.json() };
  };
  try {
    await rain.lessons("u", "account");
    const own = store.session("u"),
      other = store.session("other");
    assert.equal(
      (await post("/rain/history", own, { accountId: "account" })).status,
      200,
    );
    assert.equal(
      (await post("/rain/history", other, { accountId: "account", uid: "u" }))
        .status,
      401,
    );
    await post("/rain/account/delete", other, {
      accountId: "account",
      uid: "u",
    });
    assert.ok(store.get("u", "rain-history:account"));
    await post("/rain/account/delete", own, { accountId: "account" });
    assert.equal(store.get("u", "rain-history:account"), null);
  } finally {
    app.liveRelay.close();
    await new Promise((r) => app.server.close(r));
    store.close();
  }
});


test("explicit reentry renews the classroom session and preserves the initial entry and questions", async () => {
  const { store, rain, calls, control } = setup();
  try {
    const opts={refreshSession:true},key="lesson:account:a";
    await rain.checkin("u", "account", "a", opts);
    const first=store.get("u",key);
    first.questions={q1:{id:"q1",submitted:true}};
    store.put("u",key,first);
    const result=await rain.checkin("u", "account", "a", opts);
    assert.equal(result.reentered,true);
    assert.equal(calls.filter(path=>path==="/api/v3/lesson/checkin").length,2);
    const lesson=store.get("u",key);
    assert.notEqual(lesson.token,first.token);
    assert.deepEqual(lesson.questions,first.questions);
    assert.equal(lesson.firstEnteredAt,first.enteredAt);
    control.failReentry=true;
    await assert.rejects(rain.checkin("u","account","a",opts),{code:"DYNAMIC_QR_REQUIRED"});
    assert.equal(store.get("u",key).token,lesson.token);
    const entry=store.get("u","rain-history:account").records.find(row=>row.id==="a");
    assert.deepEqual(entry.appCheckin,{state:"success",at:first.enteredAt});
  } finally {store.close();}
});
