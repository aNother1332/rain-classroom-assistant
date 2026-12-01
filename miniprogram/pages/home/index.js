const motion = require('../../utils/motion');
const { withTheme } = require("../../utils/theme");
const api = require("../../utils/api");
const config = require("../../config");
const { MODES, LABELS } = require("../../utils/rain-monitor");
Page(
  withTheme({
    data: {
      displayVersion: config.displayVersion,
      watchStatus: null,
      addingWatchNotice: false,
      accounts: [],
      accountsLoaded: false,
      accountIndex: 0,
      lessons: [],
      planetLeaving: false,
      leavingLessons: [],
      busy: false,
      enteringLessonId: "",
      error: "",
      message: "",
      modes: LABELS,
      modeIndex: 0,
      modeLabel: LABELS[0],
    },
    onShow() {
      this.visible = true;
      const monitor = getApp().rain;
      if (!monitor) {
        this.setData({
          error:
            getApp().globalData.startupError || "应用尚未初始化，请重新进入",
        });
        return;
      }
      this.unsubscribe?.();
      let previous;
      this.unsubscribe = monitor.subscribe((state) => {
        if (!this.visible) return;
        const patch = {};
        for (const key of ['accounts', 'accountsLoaded', 'lessons', 'busy', 'error', 'message']) {
          if (state[key] !== previous?.[key]) patch[key] = state[key];
        }
        if (state.accounts !== previous?.accounts || state.accountId !== previous?.accountId) {
          patch.accountIndex = Math.max(0, state.accounts.findIndex(account => account.id === state.accountId));
        }
        if (state.mode !== previous?.mode) {
          patch.modeIndex = Math.max(0, MODES.indexOf(state.mode));
          patch.modeLabel = LABELS[patch.modeIndex];
        }
        const accountChanged = previous && previous.accountId !== state.accountId;
        const stageChanged = previous && Boolean(previous.lessons.length) !== Boolean(state.lessons.length);
        if (accountChanged || stageChanged) {
          clearTimeout(this.heroTimer);
          patch.planetLeaving = false;
          patch.leavingLessons = [];
          if (!accountChanged && !state.error && !this.data.reducedMotion) {
            if (state.lessons.length) {
              patch.planetLeaving = true;
              this.heroTimer = setTimeout(() => this.setData({ planetLeaving:false }), 180);
            } else {
              patch.leavingLessons = previous.lessons;
              this.heroTimer = setTimeout(() => this.setData({ leavingLessons:[] }), 225);
            }
          }
        }
        previous = state;
        if (Object.keys(patch).length) this.setData(patch);
      });
      monitor.refresh({ accounts: true, force: true });
      this.loadWatchStatus();
    },
    onHide() {
      this.visible = false;
      clearTimeout(this.heroTimer);
      if (this.data.planetLeaving || this.data.leavingLessons.length) {
        this.setData({ planetLeaving:false, leavingLessons:[] });
      }
      this.unsubscribe?.();
      this.unsubscribe = null;
    },
    onUnload() {
      this.onHide();
    },
    async onPullDownRefresh() {
      if (api.resumeRequests) api.resumeRequests();
      try {
        await Promise.all([
          getApp().rain.refresh({ accounts: true, force: true }),
          api.call("/bb/sync", { force: true }),
          this.loadWatchStatus(),
        ]);
      } catch (e) {
        api.error(this, e);
      } finally {
        wx.stopPullDownRefresh();
      }
    },
    async enter(e) {
      if (this.entering) return;
      const id = e.currentTarget.dataset.id;
      const accountId = api.account();
      this.entering = true;
      this.setData({ enteringLessonId:id });
      try {
        const outcome = await getApp().rain.sign(id,{ feedback:'classroom',refreshSession:true });
        if (this.visible && api.account() === accountId) {
          if (outcome?.entered === true && !outcome.cached && !outcome.reentered) motion.stageCheckin(accountId,id);
          await new Promise((resolve,reject)=>wx.navigateTo({
            url: "/pages/classroom/index?lessonId=" + encodeURIComponent(id),
            success:resolve,
            fail:()=>reject(new Error("无法打开课堂页面，请返回首页后重试")),
          }));
        }
      } catch (e) {
        api.error(this, e);
      } finally {
        this.entering = false;
        this.setData({ enteringLessonId:"" });
      }
    },
    chooseAccount(e) {
      getApp().rain.selectAccount(
        this.data.accounts[Number(e.detail.value)].id,
      );
    },
    chooseMode(e) {
      getApp().rain.setMode(MODES[Number(e.detail.value)]);
    },
    async loadWatchStatus() {
      const request=this.watchRequest=(this.watchRequest||0)+1;
      try {
        const status=await api.call('/watch/status');
        if(this.visible&&request===this.watchRequest)this.setData({watchStatus:status});
      } catch {
        if(this.visible&&request===this.watchRequest)this.setData({watchStatus:null});
      }
    },
    addWatchNotice() {
      const status=this.data.watchStatus;
      if(!status?.configured||!status.hasSchedule||!status.templateId||
        status.wechatAvailable>=status.wechatLimit||this.data.addingWatchNotice)return;
      this.setData({addingWatchNotice:true});
      const finish=()=>this.setData({addingWatchNotice:false});
      const toast=(title)=>wx.showToast({title,icon:'none'});
      wx.requestSubscribeMessage({
        tmplIds:[status.templateId],
        success:async result=>{
          try {
            if(!['accept','acceptWithAudio'].includes(result[status.templateId])){
              toast('请允许微信通知');return;
            }
            const {available}=await api.call('/watch/consent');
            this.watchRequest++;
            if(this.visible)this.setData({watchStatus:{...status,wechatAvailable:available}});
            toast('已添加，剩余 '+available+' 次');
          } catch {toast('暂时无法添加通知');}
          finally {finish();}
        },
        fail:()=>{finish();toast('微信订阅授权暂不可用');},
      });
    },
    openClassWatch() { wx.navigateTo({ url:"/pages/class-watch/index" }); },
    openPlatform() {
      wx.navigateTo({url:'/pages/platform/index?platform=teachermate'});
    },
    login() {
      wx.navigateTo({ url: "/pages/login/index" });
    },
  }),
);
