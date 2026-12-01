import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const root = resolve(import.meta.dirname, '../miniprogram');
const app = JSON.parse(readFileSync(resolve(root, 'app.json'), 'utf8'));
test('the previous project launch path remains registered and redirects to the current home', () => {
  assert.ok(app.pages.includes('pages/index/index'), '旧项目入口 pages/index/index 未注册，残留启动条件会触发 onPageNotFound');
  let page;
  const navigations = [];
  vm.runInNewContext(readFileSync(resolve(root, 'pages/index/index.js'), 'utf8'), {
    Page: value => { page = value; }, wx: { switchTab: options => navigations.push(options.url) },
  });
  page.onLoad();
  assert.equal(navigations[0], '/pages/home/index');
  assert.ok(app.pages.includes(navigations[0].slice(1)));
});
test('the launch page is explicit and a removed route gets a safe app-level recovery', () => {
  assert.equal(app.entryPagePath, 'pages/home/index');
  let application;
  const navigations = [];
  vm.runInNewContext(readFileSync(resolve(root, 'app.js'), 'utf8'), {
    App: value => { application = value; }, require: () => ({}),
    wx: { switchTab: options => navigations.push(options.url) },
  });
  assert.equal(typeof application.onPageNotFound, 'function');
  application.onPageNotFound({ path: 'pages/deleted/deleted' });
  assert.deepEqual(navigations, ['/pages/home/index']);
});
test('conditional page content evaluates expressions rather than always-true literal strings', () => {
  const invalid = [];
  function scan(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = resolve(dir, entry.name);
      if (entry.isDirectory()) scan(path);
      else if (path.endsWith('.wxml')) {
        const source = readFileSync(path, 'utf8');
        for (const match of source.matchAll(/wx:(?:if|elif)="([^"]*)"/g))
          if (!match[1].trim().startsWith('{{') || !match[1].trim().endsWith('}}'))
            invalid.push(`${path}: ${match[0]}`);
      }
    }
  }
  scan(root);
  assert.deepEqual(invalid, [], 'WXML 条件必须绑定 data 表达式，字符串会被当成恒真');
});
