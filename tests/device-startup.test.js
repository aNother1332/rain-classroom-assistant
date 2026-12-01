import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../miniprogram');
test('cloud initialization failure cannot abort native app launch', () => {
  let definition;
  vm.runInNewContext(readFileSync(resolve(root, 'app.js'), 'utf8'), {
    App: app => { definition = app; },
    require: name => name.includes('config') ? { cloudEnv: 'test' } : { ensureAuth: () => Promise.resolve() },
    wx: { cloud: { init: () => { throw new Error('cloud initialization unavailable'); } } },
  });
  assert.doesNotThrow(() => definition.onLaunch());
  assert.match(definition.globalData.startupError, /cloud initialization unavailable/);
});
test('a synchronous native cloud API error becomes a rejected request instead of escaping bootstrap', async () => {
  const values = new Map(), module = { exports: {} };
  vm.runInNewContext(readFileSync(resolve(root, 'utils/api.js'), 'utf8'), {
    module, exports: module.exports,
    require: () => ({ apiBase: 'https://cloud.example.com', cloudEnv: 'test', cloudAuthFunction: 'rain-auth' }),
    wx: {getStorageSync: key => values.get(key), setStorageSync: (key,value) => values.set(key,value), removeStorageSync: key => values.delete(key),
      cloud: { callFunction: () => { throw new Error('native authorization unavailable'); } }},
  });
  let request;
  assert.doesNotThrow(() => { request = module.exports.ensureAuth(); });
  await assert.rejects(request, /native authorization unavailable/);
});
test('every uploaded page includes an explicit page JSON configuration', () => {
  const app = JSON.parse(readFileSync(resolve(root, 'app.json'), 'utf8'));
  for (const page of app.pages) assert.ok(existsSync(resolve(root, page + '.json')), 'Missing page configuration: ' + page);
});
