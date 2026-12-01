const config = require('../config');
let authenticating;
let servicePause;
function backendKey(){return base()+':'+(config.cloudEnv||'local');}
function quotaError(){
  const error=new Error('云服务调用额度已达上限，自动刷新已暂停。请联系维护者恢复额度。');
  error.code='ENV_QUOTA_EXCEEDED';return error;
}
function canAutoRefresh(){
  const pause=servicePause===undefined?wx.getStorageSync('service-limit'):servicePause;
  return !(pause&&pause.backend===backendKey()&&pause.until>Date.now());
}
function pauseForQuota(){
  servicePause={backend:backendKey(),until:Date.now()+300000};
  try{wx.setStorageSync('service-limit',servicePause);}catch{servicePause.persisted=false;}
}
function resumeRequests(){
  servicePause=null;
  try{if(wx.removeStorageSync)wx.removeStorageSync('service-limit');}catch{ /* The in-memory reset still allows an explicit probe. */ }
}
function base() {
  return config.apiBase.replace(/\/+$/, '');
}
function usesContainer() {
  return !!(config.cloudEnv && config.cloudService);
}
function usesFunction() {
  return config.cloudTransport === 'function' && usesContainer();
}
function record(path, transport, status, code, started) {
  if (!wx.setStorageSync) return;
  try {
    const prior = wx.getStorageSync('network-events') || [];
    wx.setStorageSync('network-events', [...prior.slice(-19), {
      path: String(path).split('?')[0], transport, status, code: String(code || '').slice(0,80),
      ms: Date.now()-started, at: Date.now(), version: config.buildVersion || '',
    }]);
  } catch { /* Diagnostics must never interrupt a working request. */ }
}
function networkError(failure) {
  const source=String(failure?.errMsg||failure?.message||'');
  if(Number(failure?.errCode)===-501003||/\bEXCEED_REQUEST_LIMIT\b|errCode:\s*-501003|exceed request limit\b/i.test(source)) {
    pauseForQuota();return quotaError();
  }
  const detail = String((failure && (failure.errMsg || failure.message)) || '微信未返回错误原因')
    .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .replace(/sk-[a-zA-Z0-9_-]+/g, '[密钥已隐藏]')
    .replace(/https?:\/\/[^\s"']+/gi, (url) => url.split('?')[0].split('#')[0])
    .slice(0, 500);
  const hint = config.personalDebug && /url not in domain list|合法域名|domain.*list|ssl|certificate|证书/i.test(detail)
    ? '当前为个人调试版，请在手机小程序右上角菜单中开启调试后重新进入；若仍失败，请保留下面的微信错误。'
    : /url not in domain list|合法域名|domain.*list/i.test(detail)
    ? '服务地址未配置到微信小程序的 request 合法域名，请联系开发者。'
    : /timeout/i.test(detail)
      ? '连接服务超时，请稍后重试。'
      : '无法连接服务。';
  const error = new Error(hint + '\n微信错误：' + detail);
  error.code = 'NETWORK_ERROR';
  return error;
}
function raw(path, data, token) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const options = {
      method: 'POST',
      data,
      timeout: 120000,
      header: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      success: (r) => {
        record(path, usesFunction()?'function':usesContainer()?'container':'https',r.statusCode,r.data?.error?.code,started);
        if (r.statusCode >= 200 && r.statusCode < 300) resolve(r.data);
        else {
          const e = new Error((r.data && r.data.error && r.data.error.message) || '服务请求失败');
          e.code = r.data && r.data.error && r.data.error.code;
          e.status = r.statusCode;
          if(['EXCEED_REQUEST_LIMIT','ENV_QUOTA_EXCEEDED'].includes(e.code)){pauseForQuota();reject(quotaError());return;}
          reject(e);
        }
      },
      fail: (failure) => {
        const e=networkError(failure);
        record(path,usesFunction()?'function':usesContainer()?'container':'https',0,e.code==='ENV_QUOTA_EXCEEDED'?e.code:failure.errCode||failure.code,started);
        e.phase=path;reject(e);
      },
    };
    if (usesFunction()) {
      const {success,fail}=options;
      let finished=false;
      const timer=setTimeout(()=>{
        if(!finished){finished=true;fail({errMsg:'cloud.callFunction:fail timeout',code:'FUNCTION_TIMEOUT'});}
      },path==='/rain/qr/poll'?60000:/^\/ai\/(solve|configure)$|^\/bb\/(save|school\/verify|smtp\/check|verify\/send)$/.test(path)?110000:35000);
      Promise.resolve().then(()=>{
        if(!wx.cloud||typeof wx.cloud.callFunction!=='function')throw Error('当前微信版本不支持云函数连接，请更新微信');
        return wx.cloud.callFunction({name:config.cloudAuthFunction,config:{env:config.cloudEnv},
          data:{mode:'request',path,data,token:token||''}});
      }).then(r=>{
        if(finished)return;finished=true;clearTimeout(timer);
        if(!r.result||typeof r.result.statusCode!=='number')return fail({errMsg:'云函数返回数据异常',code:'INVALID_BRIDGE_RESPONSE'});
        success(r.result);
      },e=>{if(!finished){finished=true;clearTimeout(timer);fail(e);}});
    } else if (usesContainer()) {
      const { success, fail, ...request } = options;
      Promise.resolve().then(() => {
        if (!wx.cloud || typeof wx.cloud.callContainer !== 'function')
          throw new Error('当前微信版本不支持云托管连接，请更新微信');
        return wx.cloud.callContainer({
          ...request,
          config: { env: config.cloudEnv },
          path,
          header: { ...request.header, 'X-WX-SERVICE': config.cloudService },
        });
      }).then(success, fail);
    } else {
      wx.request({ ...options, url: base() + path });
    }
  });
}
async function request(path,data,token) {
  try{return await raw(path,data,token);}
  catch(error) {
    const safe=['/auth/cloudbase','/config','/rain/accounts','/rain/lessons','/rain/qr/start','/bb/status','/bb/sync','/live/poll'];
    if(!usesFunction()||!safe.includes(path)||!(error.code==='NETWORK_ERROR'||error.status===503))throw error;
    await new Promise(resolve=>setTimeout(resolve,700));
    return raw(path,data,token);
  }
}
async function connectLive() {
  if(usesFunction()) {
    await ensureAuth();
    return require('./preferred-live')(call,async()=>{
      if(!wx.cloud||typeof wx.cloud.connectContainer!=='function')throw Error('native socket unavailable');
      const result=await wx.cloud.connectContainer({config:{env:config.cloudEnv},service:config.cloudService,path:'/live'});
      if(!result?.socketTask)throw Error('native socket unavailable');
      return result.socketTask;
    },networkError);
  }
  if (usesContainer()) {
    if (!wx.cloud || typeof wx.cloud.connectContainer !== 'function')
      throw new Error('当前微信版本不支持课堂云连接，请更新微信');
    try {
      const result = await wx.cloud.connectContainer({
        config: { env: config.cloudEnv },
        service: config.cloudService,
        path: '/live',
      });
      if (!result || !result.socketTask) throw new Error('微信未返回课堂连接');
      return result.socketTask;
    } catch (e) {
      throw networkError(e);
    }
  }
  return wx.connectSocket({ url: base().replace(/^http/, 'ws') + '/live' });
}
function ensureAuth() {
  if(!canAutoRefresh())return Promise.reject(quotaError());
  const backendId = backendKey();
  const previous = wx.getStorageSync('backend-id');
  if (previous !== backendId) {
    const sameServer = !config.cloudEnv && config.previousApiBase &&
      previous === config.previousApiBase + ':local';
    if (!sameServer) {
      wx.removeStorageSync('app-token');
      wx.removeStorageSync('active-account');
    }
    wx.setStorageSync('backend-id', backendId);
  }
  if (wx.getStorageSync('app-token')) return Promise.resolve();
  if (authenticating) return authenticating;
  const nativeLogin = Promise.resolve().then(() => {
    if (usesFunction()) return { bridge: true };
    if (config.cloudAuthFunction && config.cloudEnv) {
      if (!wx.cloud || typeof wx.cloud.callFunction !== 'function') throw new Error('当前微信版本不支持云端身份验证，请更新微信');
      return wx.cloud.callFunction({ name: config.cloudAuthFunction, config: { env: config.cloudEnv } });
    }
    return new Promise((resolve, reject) => wx.login({ success: resolve, fail: reject }));
  });
  authenticating = nativeLogin
    .then(async (r) => {
      if(r.bridge) {
        const a=await request('/auth/cloudbase',{});
        if(typeof a.token!=='string'||!a.token)throw Error('微信身份服务未返回有效会话');
        wx.setStorageSync('app-token',a.token);return;
      }
      if (config.cloudAuthFunction && config.cloudEnv) {
        if (!r.result || !r.result.assertion) throw new Error('微信云端身份授权失败');
        const a = await raw('/auth/cloudbase', { assertion: r.result.assertion });
        wx.setStorageSync('app-token', a.token);
        return;
      }
      let deviceId = wx.getStorageSync('dev-device-id');
      if (!deviceId) {
        deviceId = 'dev_' + Date.now() + '_' + Math.random().toString(36).slice(2);
        wx.setStorageSync('dev-device-id', deviceId);
      }
      const a = await raw('/auth/wechat', { code: r.code, deviceId });
      wx.setStorageSync('app-token', a.token);
    })
    .then((result) => {
      authenticating = null;
      return result;
    }, (error) => {
      authenticating = null;
      throw error;
    });
  return authenticating;
}
async function call(path, data = {}) {
  if(!canAutoRefresh())throw quotaError();
  await ensureAuth();
  try {
    return await request(path, data, wx.getStorageSync('app-token'));
  } catch (e) {
    if (e.code === 'AUTH_REQUIRED') {
      wx.removeStorageSync('app-token');
      await ensureAuth();
      return request(path, data, wx.getStorageSync('app-token'));
    }
    throw e;
  }
}
function id() {
  return (
    Date.now().toString(36) +
    '_' +
    Math.random().toString(36).slice(2) +
    '_' +
    Math.random().toString(36).slice(2)
  );
}
function account() {
  return wx.getStorageSync('active-account') || '';
}
function error(page, e) {
  page.setData({ error: e.message || String(e) });
}
function connectionInfo() {
  return {version:config.buildVersion,transport:usesFunction()?'function':usesContainer()?'container':'https',
    env:config.cloudEnv,events:wx.getStorageSync('network-events')||[]};
}
module.exports = { call, ensureAuth, id, account, error, connectLive, connectionInfo,canAutoRefresh,resumeRequests };
