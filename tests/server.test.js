import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';

test('authenticated clients cannot use retired AI endpoints', async () => {
  const app = createApplication({ HOST:'127.0.0.1', SESSION_MASTER_KEY:'b'.repeat(64), DATABASE_PATH:':memory:' });
  await new Promise(resolve => app.server.listen(0,'127.0.0.1',resolve));
  const token = app.store.session('retired-route-test');
  const post = path => fetch('http://127.0.0.1:'+app.server.address().port+path, {
    method:'POST', headers:{'Content-Type':'application/json',Authorization:'Bearer '+token}, body:'{}',
  });
  try {
    for (const action of ['profile','configure','delete','solve']) {
      const response = await post('/ai/'+action);
      assert.equal(response.status,404);
      await response.json();
    }
    const config = await (await post('/config')).json();
    assert.equal(config.providers,undefined);
    assert.equal(config.freeConfigured,undefined);
  } finally {
    app.liveRelay.close();
    await new Promise(resolve => app.wss.close(resolve));
    await new Promise(resolve => app.server.close(resolve));
    app.store.close();
  }
});
