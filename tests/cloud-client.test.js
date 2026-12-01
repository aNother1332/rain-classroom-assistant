import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

for (const [detail, expected] of [
  ['request:fail url not in domain list', /request 合法域名/],
  ['request:fail timeout', /连接服务超时/],
  ['request:fail ERR_CONNECTION_RESET', /ERR_CONNECTION_RESET/],
]) {
  test('native connection failure is actionable: ' + detail, async () => {
    const module = { exports: {} };
    const wx = {
      getStorageSync: (key) => key === 'backend-id' ? 'https://cloud.example.com:local' : key === 'app-token' ? 'session' : '',
      request: (options) => options.fail({ errMsg: detail }),
    };
    vm.runInNewContext(readFileSync(new URL('../miniprogram/utils/api.js', import.meta.url), 'utf8'), {
      module, require: () => ({ apiBase: 'https://cloud.example.com' }), wx,
    });
    await assert.rejects(module.exports.call('/rain/accounts'), (error) => {
      assert.equal(error.code, 'NETWORK_ERROR');
      assert.match(error.message, expected);
      return true;
    });
  });
}

test('mini program uses the native cloud identity bridge and drops sessions from the previous backend', async () => {
  const config = { apiBase: 'https://cloud.example.com', cloudEnv: 'environment-test', cloudAuthFunction: 'rain-auth', cloudService: 'rain-backend' };
  const values = new Map([['app-token', 'old-local-session'], ['active-account', 'old-account']]);
  const requests = [], cloudCalls = [];
  const module = { exports: {} };
  const wx = {
    getStorageSync: (key) => values.get(key),
    setStorageSync: (key, value) => values.set(key, value),
    removeStorageSync: (key) => values.delete(key),
    login: () => { throw new Error('Cloud mode must not use the code2session fallback'); },
    cloud: {
      callFunction: async (options) => { cloudCalls.push(options); return { result: { assertion: 'signed-native-identity' } }; },
      callContainer: async (options) => {
        requests.push(options);
        return { statusCode: 200, data: options.path === '/auth/cloudbase' ? { token: 'new-cloud-session' } : { accounts: [] } };
      },
    },
    request: () => { throw new Error('request:fail url not in domain list'); },
  };
  vm.runInNewContext(readFileSync(new URL('../miniprogram/utils/api.js', import.meta.url), 'utf8'), {
    module, exports: module.exports, require: () => config, wx,
  });
  await module.exports.call('/rain/accounts');
  assert.equal(cloudCalls[0].name, 'rain-auth');
  assert.equal(cloudCalls[0].config.env, 'environment-test');
  assert.equal(requests[0].path, '/auth/cloudbase');
  assert.equal(requests[0].config.env, 'environment-test');
  assert.equal(requests[0].header['X-WX-SERVICE'], 'rain-backend');
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].data.assertion, 'signed-native-identity');
  assert.equal(requests[1].header.Authorization, 'Bearer new-cloud-session');
  assert.equal(values.has('active-account'), false);
});

function nativeClient(cloud) {
  const config = { apiBase: 'https://cloud.example.com', cloudEnv: 'environment-test', cloudService: 'rain-backend' };
  const values = new Map([
    ['backend-id', config.apiBase + ':' + config.cloudEnv],
    ['app-token', 'session'],
  ]);
  const module = { exports: {} };
  vm.runInNewContext(readFileSync(new URL('../miniprogram/utils/api.js', import.meta.url), 'utf8'), {
    module, require: () => config,
    wx: {
      getStorageSync: (key) => values.get(key), cloud,
      request: () => { throw new Error('Public HTTP must not be used'); },
      connectSocket: () => { throw new Error('Public WebSocket must not be used'); },
    },
  });
  return module.exports;
}

test('native container preserves server error codes and never falls back to a blocked public domain', async () => {
  const api = nativeClient({ callContainer: async (options) => {
    assert.equal(options.data.lessonId, 'lesson');
    assert.equal(options.header.Authorization, 'Bearer session');
    return { statusCode: 403, data: { error: { code: 'NOT_ENROLLED', message: '不在课程名单中' } } };
  } });
  await assert.rejects(api.call('/rain/enter', { lessonId: 'lesson' }), (error) => {
    assert.equal(error.code, 'NOT_ENROLLED');
    assert.equal(error.status, 403);
    return true;
  });
  const unavailable = nativeClient({ callContainer: () => { throw new Error('native transport unavailable'); } });
  await assert.rejects(unavailable.call('/rain/accounts'), /native transport unavailable/);
});

test('classroom connection uses native cloud socket with the same environment and service', async () => {
  const task = { close() {} };
  const api = nativeClient({ connectContainer: async (options) => {
    assert.equal(options.config.env, 'environment-test');
    assert.equal(options.service, 'rain-backend');
    assert.equal(options.path, '/live');
    return { socketTask: task };
  } });
  assert.equal(await api.connectLive(), task);
});

test('missing native capability reports an upgrade error without public fallback', async () => {
  const api = nativeClient({});
  await assert.rejects(api.call('/rain/accounts'), /更新微信/);
  await assert.rejects(api.connectLive(), /更新微信/);
});

test('leaving classroom while cloud socket is opening closes the late socket', async () => {
  let page, complete, closed = 0;
  vm.runInNewContext(readFileSync(new URL('../miniprogram/pages/classroom/index.js', import.meta.url), 'utf8'), {
    Page: (value) => { page = value; },
    require: (path) => path.endsWith('/theme') ? {withTheme:x=>x} : path.endsWith('/api') ? { connectLive: () => new Promise((resolve) => { complete = resolve; }) } : {},
    clearTimeout,
  });
  page.visible = true;
  page.setData = () => {};
  const pending = page.connect();
  page.visible = false;
  page.disconnect();
  complete({ close: () => { closed++; } });
  await pending;
  assert.equal(closed, 1);
  assert.equal(page.socket, undefined);
});
