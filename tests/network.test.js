import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { publicRequest } from '../server/network.js';

test('pinned DNS lookup supports Node automatic family selection and the single-address contract', async (t) => {
  t.mock.method(https, 'request', (url, options, onResponse) => {
    assert.equal(url.hostname, '8.8.8.8');
    options.lookup('8.8.8.8', { all: true }, (error, addresses) => {
      assert.equal(error, null);
      assert.deepEqual(addresses, [{ address: '8.8.8.8', family: 4 }]);
    });
    options.lookup('8.8.8.8', { all: false }, (error, address, family) => {
      assert.equal(error, null);
      assert.equal(address, '8.8.8.8');
      assert.equal(family, 4);
    });
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = () => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = {};
      onResponse(response);
      response.emit('data', Buffer.from('{"ok":true}'));
      response.emit('end');
    };
    return request;
  });
  const result = await publicRequest('https://8.8.8.8/test');
  assert.equal(result.status, 200);
  assert.equal(result.bytes.toString(), '{"ok":true}');
});
