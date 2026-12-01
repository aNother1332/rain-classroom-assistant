import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('AI answering has no mini program route, classroom entry or settings copy', () => {
  const read = path => readFileSync(new URL('../miniprogram/' + path, import.meta.url), 'utf8');
  const app = JSON.parse(read('app.json'));
  assert.ok(!app.pages.includes('pages/ai/index'));
  assert.doesNotMatch(read('pages/classroom/index.wxml'), /bindtap="ai"/);
  assert.doesNotMatch(read('pages/settings/index.wxml'), /AI\s*(?:答题|功能)|人工智能/);
});
