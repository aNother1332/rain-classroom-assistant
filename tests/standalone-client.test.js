import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

function client(failure) {
  const configModule={exports:{}};
  vm.runInNewContext(readFileSync(new URL('../miniprogram/config.js',import.meta.url),'utf8'),{module:configModule});
  const config=configModule.exports;
  const oldOverride='https://custom.example.invalid';
  const values=new Map([
    ['api-base',oldOverride],['backend-id','old-cloud'],
    ['app-token','old-session'],['active-account','old-account'],
    ['service-limit',{backend:oldOverride+':environment-old',until:Date.now()+300000}],
  ]);
  const requests=[],sockets=[];
  const module={exports:{}};
  vm.runInNewContext(readFileSync(new URL('../miniprogram/utils/api.js',import.meta.url),'utf8'),{
    module,require:()=>config,
    wx:{
      getStorageSync:key=>values.get(key),setStorageSync:(key,value)=>values.set(key,value),
      removeStorageSync:key=>values.delete(key),
      login:options=>options.success({code:'official-wechat-code'}),
      request:options=>{
        requests.push(options);
        if(failure)return options.fail({errMsg:failure});
        options.success({statusCode:200,data:options.url.endsWith('/auth/wechat')?{token:'ecs-session'}:{accounts:[]}});
      },
      connectSocket:options=>{sockets.push(options);return {socket:true};},
      cloud:{callFunction(){throw Error('Old cloud must not be used');},callContainer(){throw Error('Old cloud must not be used');}},
    },
  });
  return {api:module.exports,values,requests,sockets};
}

test('ECS build ignores a saved custom endpoint and its session, using the fixed HTTPS and WSS domain',async()=>{
  const {api,values,requests,sockets}=client();
  await api.call('/rain/accounts');
  assert.equal(requests[0].url,'https://api.example.com/api/auth/wechat');
  assert.equal(requests[0].data.code,'official-wechat-code');
  assert.equal(requests[0].header.Authorization,undefined);
  assert.equal(requests[1].header.Authorization,'Bearer ecs-session');
  assert.equal(values.has('active-account'),false);
  await api.connectLive();
  assert.equal(sockets[0].url,'wss://api.example.com/api/live');
});

test('domain build preserves the underlying TLS error without directing users to debug mode',async()=>{
  const {api}=client('request:fail ssl hand shake error');
  await assert.rejects(api.call('/rain/accounts'),error=>{
    assert.equal(error.code,'NETWORK_ERROR');
    assert.doesNotMatch(error.message,/开启调试/);
    assert.match(error.message,/ssl hand shake error/);
    return true;
  });
});

test('existing ECS sessions follow the domain change without losing the selected account', async () => {
  const {api, values, requests} = client();
  values.set('api-base', 'https://legacy.example.invalid');
  values.set('backend-id', 'https://legacy.example.invalid:local');
  values.set('app-token', 'same-ecs-session');
  values.set('active-account', 'selected-account');

  await api.call('/rain/accounts');

  assert.equal(values.get('backend-id'), 'https://api.example.com/api:local');
  assert.equal(values.get('active-account'), 'selected-account');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.example.com/api/rain/accounts');
  assert.equal(requests[0].header.Authorization, 'Bearer same-ecs-session');
});
