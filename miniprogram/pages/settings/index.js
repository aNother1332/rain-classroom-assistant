const { withTheme } = require("../../utils/theme");
const appearance = require("../../utils/theme");
const api = require("../../utils/api");
const config = require("../../config");
Page(
  withTheme({
    data: {
      appearanceThemes: ["深色", "浅色"],
      buildVersion: config.buildVersion || "0.1.1",
      busy: false,
      error: "",
      message: "",
      accounts: [],
      diagnostics: null,
      advancedOpen: false,
    },
    async onShow() {
      try {
        const { accounts } = await api.call("/rain/accounts");
        this.setData({ accounts });
      } catch (e) {
        api.error(this, e);
      }
    },
    toggleAdvanced() { this.setData({ advancedOpen: !this.data.advancedOpen }); },
    changeAppearanceTheme(e) {
      appearance.update({
        theme: Number(e.detail.value) === 1 ? "light" : "dark",
      });
    },
    addAccount() { wx.navigateTo({ url: '/pages/login/index' }); },
    changeReducedMotion(e) {
      appearance.update({ reducedMotion: !!e.detail.value });
    },
    async diagnose() {
      if (api.resumeRequests) api.resumeRequests();
      this.setData({ busy: true, error: "" });
      const local = api.connectionInfo();
      this.setData({
        diagnostics: {
          gateway: false,
          official: false,
          node: "",
          message: "正在检查连接",
          ...local,
        },
      });
      try {
        const r = api.account()
          ? await api.call("/diagnostics", { accountId: api.account() })
          : (await api.call("/config"),
            {
              gateway: true,
              message: "服务已连接；绑定雨课堂后可检查官方账号接口",
            });
        this.setData({ diagnostics: { ...r, ...api.connectionInfo() } });
      } catch (e) {
        this.setData({
          diagnostics: {
            gateway: false,
            official: false,
            message: e.message,
            ...api.connectionInfo(),
          },
        });
        api.error(this, e);
      } finally {
        this.setData({ busy: false });
      }
    },
    async deleteAccount(e) {
      const id = e.currentTarget.dataset.id;
      const r = await new Promise((resolve) =>
        wx.showModal({
          title: "解除账号绑定？",
          content: "删除此账号的服务端登录会话和课堂凭据。",
          success: resolve,
        }),
      );
      if (!r.confirm) return;
      try {
        const a = await api.call("/rain/account/delete", { accountId: id });
        this.setData({ accounts: a.accounts });
        if (api.account() === id)
          wx.setStorageSync("active-account", a.accounts[0]?.id || "");
        const keys = wx.getStorageInfoSync().keys;
        keys
          .filter(
            (k) =>
              k.startsWith("draft:" + id + ":") ||
              k.startsWith("marks:" + id + ":") ||
              k.startsWith("entered:" + id + ":"),
          )
          .forEach((k) => wx.removeStorageSync(k));
      } catch (e) {
        api.error(this, e);
      }
    },
    clearDrafts() {
      const keys = wx.getStorageInfoSync().keys;
      keys
        .filter((k) => k.startsWith("draft:") || k.startsWith("marks:"))
        .forEach((k) => wx.removeStorageSync(k));
      wx.showToast({ title: "已清理本地草稿和标记" });
    },
  }),
);
