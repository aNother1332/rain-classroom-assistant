const motion = require('./motion');
const MODES = ["immediate", "ask", "notify", "off"];
const LABELS = [
  "自动入课",
  "入课前询问",
  "仅提醒",
  "手动入课",
];
function decorate(lesson) {
  const result = lesson.appCheckin;
  const checked = result?.state === "success";
  return {
    ...lesson,
    checked,
    statusLabel: lesson.officialAttendance
      ? "官方：" + lesson.officialAttendance
      : checked
        ? "本机入课成功"
        : lesson.officialJoined
          ? "官方已入课"
          : result?.state === "dynamic"
            ? "需现场扫码"
            : result?.state === "failed"
              ? "签到未成功"
              : "签到状态未知",
    statusMessage: result?.state !== "success" ? result?.message || "" : "",
  };
}
function createMonitor(
  api,
  wx,
  clock = { setTimeout, clearTimeout, now: () => Date.now() },
) {
  const listeners = new Set(),
    handled = new Set(),
    signing = new Map();
  let foreground = false,
    epoch = 0,
    timer,
    flight,
    flightEpoch,
    flightLoadsAccounts,
    rerun = false,
    needAccounts = true,
    failures = 0,
    authLost = false;
  const saved = wx.getStorageSync("enter-mode");
  let state = {
    accounts: [],
    accountsLoaded: false,
    accountId: "",
    lessons: [],
    busy: false,
    error: "",
    message: "",
    updatedAt: 0,
    mode: MODES.includes(saved) ? saved : "immediate",
  };
  function emit(updates) {
    const patch = {};
    for (const [key, value] of Object.entries(updates)) {
      if (value === state[key]) continue;
      if ((key === 'accounts' || key === 'lessons') &&
          JSON.stringify(value) === JSON.stringify(state[key])) continue;
      patch[key] = value;
    }
    if (!Object.keys(patch).length) return;
    state = { ...state, ...patch };
    for (const listener of listeners) listener(state);
  }
  const key = (accountId, id) => accountId + ":" + id;
  function current(run, accountId) {
    return (
      foreground &&
      run === epoch &&
      (!accountId || accountId === state.accountId)
    );
  }
  function schedule(delay) {
    clock.clearTimeout(timer);
    timer = null;
    if (
      foreground &&
      state.accounts.length &&
      !authLost &&
      (!api.canAutoRefresh || api.canAutoRefresh())
    )
      timer = clock.setTimeout(() => refresh(), delay);
  }
  async function sign(id, options = {}) {
    const accountId = state.accountId,
      run = epoch,
      signKey = key(accountId, id);
    if (!foreground || !accountId) throw Error("请在小程序前台选择雨课堂账号");
    const running = signing.get(signKey);
    if (running) {
      const result = await running;
      if (!options.refreshSession || (!result?.cached && !result?.cancelled)) return result;
      if (!current(run, accountId)) throw Error("小程序已切到后台或账号已改变，请重新操作");
      return sign(id,options);
    }
    const pending = Promise.resolve().then(async () => {
      try {
        if (!current(run, accountId))
          throw Error("小程序已切到后台或账号已改变，请重新操作");
        if (options.automatic && !["immediate", "ask"].includes(state.mode))
          return { cancelled: true };
        const result = await api.call("/rain/checkin", {
          accountId,
          lessonId: id,
          ...(options.refreshSession ? { refreshSession: true } : {}),
        });
        if (current(run, accountId)) {
          const at = clock.now();
          emit({
            lessons: state.lessons.map((x) =>
              x.id === id && !x.checked
                ? decorate({ ...x, appCheckin: { state: "success", at } })
                : x,
            ),
            message: result?.reentered ? "已重新入课" : "签到成功",
            error: "",
          });
          wx.setStorageSync("entered:" + signKey, at);
          if (result?.entered === true && !result.cached && !result.reentered && options.feedback !== 'classroom')
            motion.celebrate('checkin');
        }
        return result;
      } catch (error) {
        if (current(run, accountId))
          emit({
            error: error.message,
            lessons: state.lessons.map((x) =>
              x.id === id && !x.checked
                ? decorate({
                    ...x,
                    appCheckin: {
                      state:
                        error.code === "DYNAMIC_QR_REQUIRED"
                          ? "dynamic"
                          : "failed",
                      message: error.message,
                    },
                  })
                : x,
            ),
          });
        throw error;
      } finally {
        signing.delete(signKey);
      }
    });
    signing.set(signKey, pending);
    return pending;
  }
  async function processLessons(run, accountId, lessons) {
    const mode = state.mode;
    if (!["immediate", "ask"].includes(mode)) return;
    for (const lesson of lessons) {
      if (!current(run, accountId) || state.mode !== mode) break;
      const id = key(accountId, lesson.id);
      if (lesson.checked || lesson.officialJoined || handled.has(id)) continue;
      handled.add(id);
      if (mode === "ask") {
        const result = await new Promise((resolve) =>
          wx.showModal({
            title: "雨课堂正在开课",
            content: `${lesson.title}\n是否立即签到进班？`,
            confirmText: "确认签到",
            cancelText: "暂不签到",
            success: resolve,
            fail: () => resolve({ confirm: false }),
          }),
        );
        if (!result.confirm || !current(run, accountId) || state.mode !== mode)
          continue;
      }
      try {
        await sign(lesson.id, { automatic: true });
      } catch {
        /* The row retains its failure; retries require an explicit action or a new foreground session. */
      }
    }
  }
  function refresh(options = {}) {
    clock.clearTimeout(timer);
    timer = null;
    if (options.accounts) needAccounts = true;
    if (options.force) {
      authLost = false;
      failures = 0;
    }
    if (!foreground || (authLost && !options.force)) return Promise.resolve();
    if (flight) {
      if ((options.accounts && !flightLoadsAccounts) || flightEpoch !== epoch)
        rerun = true;
      return flight;
    }
    const run = epoch;
    flightEpoch = run;
    flightLoadsAccounts = needAccounts;
    let delay = 5000;
    const pending = Promise.resolve().then(async () => {
      emit({ busy: true });
      try {
        if (needAccounts) {
          const response = await api.call("/rain/accounts");
          if (!current(run)) return;
          const accounts = response.accounts.map((a) => ({
            ...a,
            label: [a.profile.name, a.profile.school].filter(Boolean).join(" · "),
          }));
          const selected =
            accounts.find((a) => a.id === api.account()) || accounts[0];
          if (selected) wx.setStorageSync("active-account", selected.id);
          needAccounts = false;
          emit({
            accounts,
            accountsLoaded: true,
            accountId: selected?.id || "",
            error: "",
          });
        }
        const accountId = state.accountId;
        if (!accountId) {
          emit({ lessons: [], error: "" });
          return;
        }
        const response = await api.call("/rain/lessons", { accountId });
        if (!current(run, accountId)) return;
        failures = 0;
        const lessons = response.lessons.map(decorate);
        emit({ lessons, updatedAt: clock.now(), error: "" });
        await processLessons(run, accountId, lessons);
      } catch (error) {
        if (current(run)) {
          failures++;
          delay = Math.min(60000, 5000 * 2 ** Math.min(failures, 4));
          authLost = [
            "RAIN_AUTH_REQUIRED",
            "AUTH_REQUIRED",
            "ENV_QUOTA_EXCEEDED",
          ].includes(error.code);
          emit({ error: error.message });
        }
      } finally {
        if (flight === pending) flight = null;
        emit({ busy: false });
        const again = rerun;
        rerun = false;
        schedule(again ? 0 : delay);
      }
    });
    flight = pending;
    return pending;
  }
  return {
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      listener(state);
      return () => listeners.delete(listener);
    },
    start() {
      if (foreground) return refresh();
      foreground = true;
      epoch++;
      handled.clear();
      needAccounts = true;
      authLost = false;
      return refresh({ accounts: true, force: true });
    },
    stop() {
      foreground = false;
      epoch++;
      clock.clearTimeout(timer);
      timer = null;
    },
    refresh,
    sign,
    selectAccount(id) {
      if (!state.accounts.some((a) => a.id === id)) return Promise.resolve();
      epoch++;
      handled.clear();
      wx.setStorageSync("active-account", id);
      emit({ accountId: id, lessons: [], message: "", error: "" });
      return refresh({ force: true });
    },
    setMode(mode) {
      if (!MODES.includes(mode)) return;
      handled.clear();
      wx.setStorageSync("enter-mode", mode);
      emit({ mode, message: "" });
      return refresh({ force: true });
    },
  };
}
module.exports = { createMonitor, MODES, LABELS, decorate };
