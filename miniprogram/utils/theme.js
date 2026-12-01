const motion = require('./motion');
const TABS = [
  "pages/home/index",
  "pages/courses/index",
  "pages/blackboard/index",
  "pages/settings/index",
];
function createAppearance(wx) {
  const listeners = new Set();
  let saved = {};
  try {
    saved = wx?.getStorageSync("ui-preferences") || {};
  } catch {
    /* Rendering can proceed without storage. */
  }
  let preferences = {
    version: 5,
    theme: (saved.version === 4 || saved.version === 5) && saved.theme === "dark" ? "dark" : "light",
    reducedMotion: !!saved.reducedMotion,
  };
  const state = () => ({
    ...preferences,
    accentColor: preferences.theme === 'dark' ? '#30d158' : '#34c759',
  });
  function chrome() {
    const dark = preferences.theme === "dark";
    const background = dark ? '#192330' : '#eef4fb';
    const top = dark ? '#283b52' : '#dceaf8';
    wx?.setNavigationBarColor?.({
      frontColor: dark ? "#ffffff" : "#000000",
      backgroundColor: top,
    });
    wx?.setBackgroundTextStyle?.({textStyle:dark?'light':'dark'});
    wx?.setBackgroundColor?.({
      backgroundColor: background,
      backgroundColorTop: top,
      backgroundColorBottom: background,
    });
  }
  function update(patch) {
    preferences = {
      version: 5,
      theme:
        patch.theme === "light"
          ? "light"
          : patch.theme === "dark"
            ? "dark"
            : preferences.theme,
      reducedMotion:
        typeof patch.reducedMotion === "boolean"
          ? patch.reducedMotion
          : preferences.reducedMotion,
    };
    try {
      wx?.setStorageSync?.("ui-preferences", preferences);
    } catch {
      /* Preference still applies in memory. */
    }
    chrome();
    for (const listener of listeners) listener(state());
  }
  function subscribe(listener) {
    listeners.add(listener);
    listener(state());
    return () => listeners.delete(listener);
  }
  function withTheme(definition) {
    const original = {
      onShow: definition.onShow,
      onHide: definition.onHide,
      onUnload: definition.onUnload,
    };
    return {
      ...definition,
      data: { ...state(), isForeground: true, checkinFeedback: false, ...definition.data },
      motionCelebrate(kind) {
        if (!this.data.isForeground) return;
        if (kind === 'checkin') {
          if (this.data.checkinFeedback) return;
          this.setData({ checkinFeedback: true });
          this.checkinTimer = setTimeout(() => this.setData({ checkinFeedback: false }), 1450);
        }
        try {
          if (!this.data.reducedMotion) wx?.vibrateShort?.({ type: 'light', fail() {} });
        } catch { /* Vibration is optional. */ }
      },
      onShow(...args) {
        this.motionUnsubscribe?.();
        this.motionUnsubscribe = motion.subscribe(kind => this.motionCelebrate(kind));
        this.appearanceUnsubscribe?.();
        this.appearanceUnsubscribe = subscribe((value) => {
          const patch = {};
          for (const [key, next] of Object.entries({ ...value, isForeground: true })) {
            if (this.data[key] !== next) patch[key] = next;
          }
          if (Object.keys(patch).length) this.setData(patch);
        });
        chrome();
        const bar = this.getTabBar?.();
        if (bar) {
          const selected = Math.max(0, TABS.indexOf(this.route));
          const prefs = state();
          if (bar.syncSelection) bar.syncSelection(selected, prefs);
          else bar.setData({ selected, ...prefs });
        }
        return original.onShow?.apply(this, args);
      },
      onHide(...args) {
        clearTimeout(this.checkinTimer);
        this.motionUnsubscribe?.();
        this.motionUnsubscribe = null;
        this.appearanceUnsubscribe?.();
        this.appearanceUnsubscribe = null;
        this.setData({ isForeground: false, checkinFeedback: false });
        return original.onHide?.apply(this, args);
      },
      onUnload(...args) {
        clearTimeout(this.checkinTimer);
        this.motionUnsubscribe?.();
        this.motionUnsubscribe = null;
        this.appearanceUnsubscribe?.();
        this.appearanceUnsubscribe = null;
        return original.onUnload?.apply(this, args);
      },
    };
  }
  function initialize() {
    // System fonts are available without remote requests.
    chrome();
  }
  return { state, update, subscribe, withTheme, initialize };
}
let singleton;
function current() {
  return (
    singleton ||
    (singleton = createAppearance(typeof wx === "undefined" ? null : wx))
  );
}
module.exports = {
  TABS,
  createAppearance,
  withTheme: (definition) => current().withTheme(definition),
  state: () => current().state(),
  update: (patch) => current().update(patch),
  subscribe: (listener) => current().subscribe(listener),
  initialize: () => current().initialize(),
};
