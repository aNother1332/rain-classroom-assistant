import test from 'node:test';
import assert from 'node:assert/strict';
import { Store, chinaDay } from '../server/store.js';
const secret = 'a'.repeat(64);
test('quota is per authenticated user and China date; failed calls refund and successes replay', () => {
  const s = new Store(':memory:', secret);
  try {
    for (let i = 0; i < 10; i++) {
      s.reserve('alice', 'id' + i, 10, '2026-10-31');
      s.finish('alice', 'id' + i, { answer: 'A' + i });
    }
    assert.throws(
      () => s.reserve('alice', 'eleventh', 10, '2026-10-31'),
      (e) => e.code === 'QUOTA_EXCEEDED',
    );
    assert.equal(s.reserve('alice', 'id0', 10, '2026-10-31').cached.answer, 'A0');
    s.reserve('bob', 'first', 10, '2026-10-31');
    assert.equal(s.used('bob', '2026-10-31'), 1);
    s.refund('bob', 'first');
    assert.equal(s.used('bob', '2026-10-31'), 0);
    s.reserve('alice', 'newday', 10, '2026-11-01');
    assert.equal(s.used('alice', '2026-11-01'), 1);
  } finally {
    s.close();
  }
});
test('pending requests count towards quota and cannot duplicate in flight', () => {
  const s = new Store(':memory:', secret);
  try {
    s.reserve('u', 'same', 1);
    assert.throws(
      () => s.reserve('u', 'same', 1),
      (e) => e.code === 'IN_PROGRESS',
    );
    assert.throws(
      () => s.reserve('u', 'other', 1),
      (e) => e.code === 'QUOTA_EXCEEDED',
    );
  } finally {
    s.close();
  }
});
test('credentials encrypted at rest; sessions isolated and revoked', () => {
  const s = new Store(':memory:', secret);
  try {
    s.put('u', 'api', { key: 'private-value' });
    assert.equal(s.get('u', 'api').key, 'private-value');
    assert.equal(s.get('v', 'api'), null);
    const raw = s.db.prepare('SELECT value FROM vault').get().value;
    assert.ok(!raw.includes('private-value'));
    const token = s.session('u');
    assert.equal(s.identify(token), 'u');
    s.logout(token);
    assert.throws(
      () => s.identify(token),
      (e) => e.status === 401,
    );
  } finally {
    s.close();
  }
});
test('day rolls over at midnight Shanghai', () => {
  assert.equal(chinaDay(new Date('2026-10-31T15:59:59Z')), '2026-10-31');
  assert.equal(chinaDay(new Date('2026-10-31T16:00:00Z')), '2026-11-01');
});
