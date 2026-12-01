const motion = require('../../utils/motion');
const { withTheme } = require("../../utils/theme");
const api = require("../../utils/api");
const { createCourseArchive } = require("../../utils/course-archive");
const { groups, formatTime } = require("../../utils/course-list");
Page(
  withTheme({
    data: {
      courses: [],
      ranges: ["最近30天", "本学期（2月/8月起）", "全部已记录"],
      range: 0,
      accounts: [],
      accountIndex: 0,
      loading: false,
      error: "",
      catalogError: "",
      coverage: "",
      accountId: "",
      catalogAt: "",
      ready: false,
      showNotes: false,
      courseCount: 0,
      lessonCount: 0,
      archivedCourses: [],
      archivedCount: 0,
      archivedOpen: false,
      closingCourses: {},
      swipeOpenId: "",
    },
    onShow() {
      this.visible = true;
      this.courseArchive = this.courseArchive || createCourseArchive(wx);
      this.expanded = this.expanded || {};
      this.signature = null;
      const monitor = getApp().rain;
      if (!monitor) return;
      this.unsubscribe?.();
      let previous;
      this.unsubscribe = monitor.subscribe((state) => {
        if (!this.visible) return;
        const liveChanged = this.live !== state.lessons;
        this.live = state.lessons;
        const changed = this.data.accountId !== state.accountId;
        if (changed || previous?.accounts !== state.accounts) {
          this.setData({
            accountId: state.accountId,
            accounts: state.accounts,
            accountIndex: Math.max(0, state.accounts.findIndex(account => account.id === state.accountId)),
          });
        }
        previous = state;
        if (changed) {
          this.history = null;
          this.expanded = {};
          this.clearClosingCourses();
          this.setData({
            courses: [],
            courseCount: 0,
            lessonCount: 0,
            archivedCourses: [],
            archivedCount: 0,
            archivedOpen: false,
            swipeOpenId: "",
            ready: false,
            coverage: "",
            catalogError: "",
            error: "",
          });
        }
        if (!changed && !liveChanged && this.signature !== null) return;
        if (liveChanged && !changed) this.render();
        const signature =
          state.accountId +
          JSON.stringify(
            state.lessons.map((x) => [
              x.id,
              x.appCheckin?.state,
              x.appCheckin?.at,
            ]),
          );
        if (signature !== this.signature && state.accountId) {
          this.signature = signature;
          this.load();
        }
      });
    },
    onHide() {
      this.visible = false;
      this.clearClosingCourses();
      this.setData({swipeOpenId:""});
      this.unsubscribe?.();
      this.unsubscribe = null;
    },
    onUnload() {
      this.onHide();
    },
    async load() {
      const accountId = this.data.accountId;
      if (!accountId) return;
      if (this.loadingAccount) {
        this.loadAgain = true;
        return;
      }
      this.loadingAccount = accountId;
      this.setData({ loading: true, error: "" });
      try {
        const result = await api.call("/rain/history", {
          accountId,
          refreshCatalog: true,
        });
        if (!this.visible || accountId !== this.data.accountId) return;
        this.history = result;
        this.setData({
          ready: true,
          catalogError: result.catalogError || "",
          coverage: result.since
            ? "本应用记录自 " + formatTime(result.since) + " 起"
            : "尚无本应用课次记录",
          catalogAt: result.catalogAt ? formatTime(result.catalogAt) : "",
        });
        this.render();
      } catch (error) {
        if (this.visible && accountId === this.data.accountId)
          api.error(this, error);
      } finally {
        this.loadingAccount = null;
        this.setData({ loading: false });
        if (this.loadAgain && this.visible) {
          this.loadAgain = false;
          this.load();
        }
      }
    },
    render() {
      if (this.history) {
        const courses = groups(
          this.history,
          this.live || [],
          this.data.range,
          this.expanded,
        );
        const hidden = new Set(this.courseArchive.ids(this.data.accountId));
        const visible = courses.filter(course => !hidden.has(course.id));
        const archivedCourses = courses.filter(course => hidden.has(course.id));
        const patch = {};
        if (JSON.stringify(visible) !== JSON.stringify(this.data.courses)) {
          patch.courses = visible;
          patch.courseCount = visible.length;
          patch.lessonCount = visible.reduce((total, course) => total + course.count, 0);
        }
        if (JSON.stringify(archivedCourses) !== JSON.stringify(this.data.archivedCourses)) {
          patch.archivedCourses = archivedCourses;
          patch.archivedCount = archivedCourses.length;
        }
        if (Object.keys(patch).length) this.setData(patch);
      }
    },
    toggleNotes() {
      this.setData({ showNotes: !this.data.showNotes });
    },
    toggleArchived() { this.setData({ archivedOpen: !this.data.archivedOpen }); },
    revealCourse(e) { this.setData({ swipeOpenId: e.detail.courseId }); },
    archiveCourse(e) { this.setCourseArchived(e.detail.courseId, true); },
    restoreCourse(e) { this.setCourseArchived(e.detail.courseId, false); },
    setCourseArchived(id, hidden) {
      try {
        this.courseArchive.set(this.data.accountId, id, hidden);
        this.setData({swipeOpenId:''});this.render();
      } catch { this.setData({error:'课程显示设置未保存，请重试'}); }
    },
    range(e) {
      this.setData({ range: Number(e.detail.value) });
      this.render();
    },
    toggle(e) {
      const id = e.currentTarget.dataset.id;
      const list = this.data.courses.some(course => course.id === id) ? 'courses' : 'archivedCourses';
      const index = this.data[list].findIndex(course => course.id === id);
      if (index < 0) return;
      const expanded = !this.data[list][index].expanded;
      this.expanded[id] = expanded;
      this.closeTimers ||= new Map();
      clearTimeout(this.closeTimers.get(id));
      this.closeTimers.delete(id);
      const closingCourses = { ...this.data.closingCourses };
      delete closingCourses[id];
      if (!expanded && !this.data.reducedMotion) {
        closingCourses[id] = true;
        this.closeTimers.set(id, setTimeout(() => {
          this.closeTimers.delete(id);
          const remaining = { ...this.data.closingCourses };
          delete remaining[id];
          this.setData({ closingCourses:remaining });
        }, 180));
      }
      this.setData({ [list + '[' + index + '].expanded']:expanded, closingCourses });
    },
    clearClosingCourses() {
      if (!this.closeTimers?.size) return;
      for (const timer of this.closeTimers.values()) clearTimeout(timer);
      this.closeTimers.clear();
      this.setData({ closingCourses:{} });
    },
    chooseAccount(e) {
      getApp().rain.selectAccount(
        this.data.accounts[Number(e.detail.value)].id,
      );
    },
    async enter(e) {
      if (this.entering) return;
      this.entering = true;
      const id = e.currentTarget.dataset.id,
        accountId = this.data.accountId;
      try {
        const outcome = await getApp().rain.sign(id,{ feedback:'classroom',refreshSession:true });
        if (this.visible && accountId === this.data.accountId) {
          if (outcome?.entered === true && !outcome.cached && !outcome.reentered) motion.stageCheckin(accountId,id);
          await new Promise((resolve,reject)=>wx.navigateTo({
            url: "/pages/classroom/index?lessonId=" + encodeURIComponent(id),
            success:resolve,
            fail:()=>reject(new Error("无法打开课堂页面，请返回首页后重试")),
          }));
        }
      } catch (error) {
        api.error(this, error);
      } finally {
        this.entering = false;
        this.load();
      }
    },
    async onPullDownRefresh() {
      if (api.resumeRequests) api.resumeRequests();
      try {
        await getApp().rain.refresh({ accounts: true, force: true });
        await this.load();
      } finally {
        wx.stopPullDownRefresh();
      }
    },
  }),
);
