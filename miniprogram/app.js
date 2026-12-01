const config = require('./config');
const appearance = require('./utils/theme');
const api = require('./utils/api');
const { createMonitor } = require('./utils/rain-monitor');
App({
  globalData: { config: null, startupError: '' },
  onLaunch() {
    // Render first; the home page requests auth after its Page instance exists.
    try {
      if (config.cloudEnv) {
        if (!wx.cloud || typeof wx.cloud.init !== 'function') throw new Error('当前微信版本不支持云开发，请更新微信后重试');
        wx.cloud.init({ env: config.cloudEnv });
      }
      this.rain = createMonitor(api, wx);
      appearance.initialize();
    } catch (error) {
      this.globalData.startupError = error.message || String(error);
    }
  },
  onShow() {
    if(this.globalData.startupError)return;
    if (this.rain) this.rain.start();
    if(api.canAutoRefresh&&!api.canAutoRefresh())return;
    if(this.globalData.bbSyncAt&&Date.now()-this.globalData.bbSyncAt<300000)return;
    // School acquisition runs on the server; opening the app only queues it.
    api.call('/bb/sync').then(()=>{this.globalData.bbSyncAt=Date.now();})
      .catch(error=>{this.globalData.backgroundSyncError=error.message;});
  },
  onHide() {
    if (this.rain) this.rain.stop();
  },
  onPageNotFound(options) {
    if (options.path !== 'pages/home/index') {
      wx.switchTab({ url: '/pages/home/index' });
    }
  },
  onError(message) {
    const safe = String(message || '页面运行异常')
      .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
      .replace(/sk-[a-zA-Z0-9_-]+/g, '[密钥已隐藏]')
      .slice(0, 800);
    this.globalData.startupError = safe;
    if (typeof getCurrentPages === 'function') {
      const pages = getCurrentPages();
      const current = pages[pages.length - 1];
      if (current && typeof current.setData === 'function') current.setData({ error: '页面运行异常：' + safe });
    }
  },
});
