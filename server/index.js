import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import QRCode from 'qrcode';
import WebSocket, { WebSocketServer } from 'ws';
import { Store } from './store.js';
import { PgStore } from './store-pg.js';
import { Rain, NODES } from './rain.js';
import { ingestEvent } from './events.js';
import { updateLesson } from './lesson-state.js';
import { AppError } from './errors.js';
import { verifyCloudIdentity } from './cloud-identity.js';
import { Blackboard } from './bb.js';
import { LiveRelay } from './live-relay.js';
import { Platforms } from './platforms.js';
import { ClassWatch } from './class-watch.js';

export function createApplication(env = process.env, dependencies = {}) {
  const dev = env.DEV_AUTH === 'true';
  if (dev && !['127.0.0.1', 'localhost', '::1'].includes(env.HOST || '127.0.0.1'))
    throw new Error('DEV_AUTH 只能绑定本机回环地址');
  const store =
    dependencies.store ||
    (env.STORE_BACKEND === 'cloudbase-pg' ? new PgStore(env) : new Store(env.DATABASE_PATH || './data/rain.sqlite', env.SESSION_MASTER_KEY));
  const rain = dependencies.rain || new Rain(store);
  const blackboard = dependencies.blackboard || new Blackboard(store,env,dependencies.blackboardDependencies);
  const platforms = dependencies.platforms || new Platforms(store,dependencies.platformDependencies);
  const classWatch = store.db ? new ClassWatch(store,rain,env,dependencies.classWatchDependencies) : null;
  const limits = new Map();
  function throttle(id, limit = 60, window = 60000) {
    const now = Date.now(),
      prev = limits.get(id) || { n: 0, at: now };
    if (now - prev.at > window) {
      prev.n = 0;
      prev.at = now;
    }
    if (++prev.n > limit) throw new AppError('请求过于频繁，请稍后重试', 429, 'RATE_LIMITED');
    limits.set(id, prev);
    if (limits.size > 10000) for (const [k, v] of limits) if (now - v.at > window) limits.delete(k);
  }
  async function body(req) {
    let n = 0;
    const chunks = [];
    for await (const b of req) {
      n += b.length;
      if (n > 1024 * 1024) throw new AppError('请求过大', 413);
      chunks.push(b);
    }
    try {
      return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    } catch {
      throw new AppError('请求 JSON 无效');
    }
  }
  function output(res, status, data) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify(data));
  }
  async function route(req, res) {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (req.method === 'GET' && path === '/health') return output(res, 200, { ok: true });
    if (req.method !== 'POST') throw new AppError('接口不存在', 404);
    const data = await body(req);
    if (path === '/internal/bb/tick') {
      await blackboard.authenticateScheduler(req.headers['x-bb-scheduler']);
      return output(res,200,await blackboard.tick());
    }
    const bridgeUid=req.headers['x-rain-identity']
      ?verifyCloudIdentity(req.headers['x-rain-identity'],env.CLOUD_AUTH_SECRET,env.WX_APP_ID):'';
    // Cloud functions share egress IPs. Verified callers must have independent limits.
    throttle(bridgeUid?`bridge:${bridgeUid}`:`ip:${req.socket.remoteAddress}`, 120);
    if (path === '/auth/cloudbase') {
      const uid = verifyCloudIdentity(data.assertion, env.CLOUD_AUTH_SECRET, env.WX_APP_ID);
      if(bridgeUid&&bridgeUid!==uid)throw new AppError('身份授权不一致',401,'INVALID_ASSERTION');
      return output(res, 200, { token: await store.session(uid), development: false });
    }
    if (path === '/auth/wechat') {
      let uid;
      if (dev) {
        if (typeof data.deviceId !== 'string' || data.deviceId.length < 16)
          throw new AppError('缺少开发设备 ID');
        uid = `dev:${data.deviceId}`;
      } else {
        if (!env.WX_APP_ID || !env.WX_APP_SECRET) throw new AppError('服务端尚未配置微信登录', 503);
        if (typeof data.code !== 'string' || !data.code) throw new AppError('缺少微信登录 code');
        const url = new URL('https://api.weixin.qq.com/sns/jscode2session');
        url.search = new URLSearchParams({
          appid: env.WX_APP_ID,
          secret: env.WX_APP_SECRET,
          js_code: data.code,
          grant_type: 'authorization_code',
        }).toString();
        const response = await fetch(url, { signal: AbortSignal.timeout(12000) });
        const w = await response.json();
        if (!w.openid) throw new AppError('微信登录失败，请重新打开小程序', 401);
        uid = `wx:${w.openid}`;
      }
      return output(res, 200, { token: (await store.session(uid)), development: dev });
    }
    const bearer = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const uid = (await store.identify(bearer));
    if(bridgeUid&&bridgeUid!==uid)
      throw new AppError('微信身份与登录会话不一致，请重新连接',401,'AUTH_REQUIRED');
    throttle(`user:${uid}`, 90);
    if(path.startsWith('/watch/')) {
      if(!classWatch)throw new AppError('课堂提醒暂不可用',503,'WATCH_UNAVAILABLE');
      let value;
      switch(path){
        case '/watch/status':value=await classWatch.homeStatus(uid);break;
        case '/watch/week':value=await classWatch.view(uid,data);break;
        case '/watch/refresh':throttle('watch-tis:'+uid,3);await classWatch.refreshTis(uid,true);value=await classWatch.view(uid,data);break;
        case '/watch/unbind':value=classWatch.unbind(uid,data.accountId);break;
        case '/watch/mode':throttle('watch-mode:'+uid,30);value=await classWatch.set(uid,data);break;
        case '/watch/consent':throttle('watch-consent:'+uid,24);value=classWatch.addConsent(uid);break;
        case '/watch/test':throttle('watch-test:'+uid,2);value=await classWatch.testWechat(uid,data.accountId);break;
        default:throw new AppError('接口不存在',404);
      }
      return output(res,200,value);
    }
    if(path.startsWith('/live/')) {
      let value;
      if(path==='/live/start') {
        await rain.lesson(uid,data.accountId,String(data.lessonId));
        value=liveRelay.start(uid,data,bearer);
      } else if(path==='/live/poll')value=await liveRelay.poll(uid,data.stream,data.cursor);
      else if(path==='/live/stop')value=liveRelay.stop(uid,data.stream);
      else throw new AppError('接口不存在',404);
      return output(res,200,value);
    }
    if (path.startsWith('/bb/')) {
      let value;
      switch(path) {
        case '/bb/status': value=await blackboard.profile(uid);break;
        case '/bb/progress': value=await blackboard.progress(uid);break;
        case '/bb/save': throttle('bb-save:'+uid,10);if(data.schoolPassword)throttle('bb-school:'+uid,2);value=await blackboard.mutate(uid,()=>blackboard.save(uid,data));break;
        case '/bb/reminders': throttle('bb-switch:'+uid,20);value=await blackboard.mutate(uid,()=>blackboard.reminders(uid,data));break;
        case '/bb/assignments/archive': throttle('bb-archive:'+uid,30);value=await blackboard.mutate(uid,()=>blackboard.archiveAssignment(uid,data.assignmentId,data.archived));break;
        case '/bb/verify/send': throttle('bb-verify:'+uid,3);value=await blackboard.mutate(uid,()=>blackboard.verifyStart(uid,data.mailTo));break;
        case '/bb/verify/confirm': value=await blackboard.mutate(uid,()=>blackboard.verifyFinish(uid,data.code,data.mailTo));break;
        case '/bb/smtp/check': throttle('bb-smtp:'+uid,2);value=await blackboard.smtpCheck(uid,data.sendTest===true);break;
        case '/bb/school/verify': throttle('bb-school:'+uid,2);value=await blackboard.checkSchool(uid);break;
        case '/bb/sync': throttle('bb-sync:'+uid,10);value=await blackboard.sync(uid,data.force===true);break;
        case '/bb/remove': value=await blackboard.mutate(uid,()=>blackboard.remove(uid));break;
        default: throw new AppError('接口不存在',404);
      }
      return output(res,200,value);
    }
    if(path.startsWith('/platform/')) {
      let value;
      switch(path) {
        case '/platform/sign-link/start':throttle('sign-link-start:'+uid,6);value=await platforms.startSignLink(uid,data.platform,data);break;
        case '/platform/sign-link/poll':throttle('sign-link-poll:'+uid,18);value=await platforms.pollSignLink(uid,data.platform,data.id);break;
        case '/platform/sign-link/copy':throttle('sign-link-copy:'+uid,12);value=await platforms.copySignLink(uid,data.platform,data.id);break;
        case '/platform/sign-link/leave':platforms.requireSignLinks(data.platform);value=platforms.signLinks.leave(uid,data.id);break;
        case '/platform/sign-link/stop':platforms.requireSignLinks(data.platform);value=platforms.signLinks.cancel(uid,data.id);break;
        case '/platform/status':value=await platforms.status(uid,data.platform);break;
        case '/platform/bind':throttle('platform-bind:'+uid+':'+data.platform,3);value=await platforms.bind(uid,data.platform,data);break;
        case '/platform/refresh':throttle('platform-refresh:'+uid,15);value=await platforms.refresh(uid,data.platform,data.force===true);break;
        case '/platform/activities':throttle('platform-activities:'+uid,30);value=await platforms.activities(uid,data.platform,data.courseId,data.force===true);break;
        case '/platform/checkin':throttle('platform-checkin:'+uid,12);value=await platforms.checkin(uid,data.platform,data);break;
        case '/platform/remove':value=await platforms.remove(uid,data.platform);break;
        default:throw new AppError('接口不存在',404);
      }
      return output(res,200,value);
    }
    let result;
    switch (path) {
      case '/auth/logout':
        (await store.logout(bearer));
        result = { ok: true };
        break;
      case '/config':
        result = {
          nodes: Object.entries(NODES).map(([id, url]) => ({ id, url })),
        };
        break;
      case '/rain/accounts':
        result = { accounts: (await rain.summaries(uid)) };
        break;
      case '/rain/account/delete': {
        const list = ((await store.get(uid, 'accounts')) || []).filter((x) => x.id !== data.accountId);
        (await store.put(uid, 'accounts', list));
        // Remove all cached lesson tokens and drafts for the deleted identity.
        await store.deletePrefix(uid, `lesson:${data.accountId}:`);
        await store.delete(uid, `rain-history:${data.accountId}`);
        await store.delete(uid, `rain-courses:${data.accountId}`);
        result = { accounts: (await rain.summaries(uid)) };
        break;
      }
      case '/rain/qr/start': {
        result = await rain.qrStart(uid, data.node || 'yuketang');
        if (result.qrContent)
          result.qrImage = await QRCode.toDataURL(result.qrContent, { width: 360, margin: 2 });
        break;
      }
      case '/rain/qr/poll':
        result = await rain.qrPoll(uid, data.flow);
        break;
      case '/rain/lessons':
        result = { lessons: await rain.lessons(uid, data.accountId) };
        break;
      case '/rain/checkin':
        result = await rain.checkin(uid, data.accountId, data.lessonId, {refreshSession:data.refreshSession===true});
        break;
      case '/rain/history':
        result = await rain.history(uid, data.accountId, data.refreshCatalog === true);
        break;
      case '/rain/info':
        result = await rain.info(uid, data.accountId, data.lessonId);
        break;
      case '/rain/presentation':
        result = await rain.presentation(uid, data.accountId, data.lessonId, data.presentationId);
        break;
      case '/rain/questions':
        result = await rain.questions(uid, data.accountId, data.lessonId);
        break;
      case '/rain/answer':
        result = await rain.answer(uid, data.accountId, data);
        break;
      case '/rain/upload-token':
        result = await rain.uploadToken(uid, data.accountId);
        break;
      case '/diagnostics': {
        const a = (await rain.account(uid, data.accountId));
        const at = Date.now();
        try {
          await rain.lessons(uid, a.id);
          result = { gateway: true, official: true, latency: Date.now() - at, node: a.node };
        } catch (e) {
          result = {
            gateway: true,
            official: false,
            latency: Date.now() - at,
            node: a.node,
            message: e.message,
          };
        }
        break;
      }
      default:
        throw new AppError('接口不存在', 404);
    }
    output(res, 200, result);
  }
  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      if (!res.headersSent)
        output(res, e.status || 502, {
          error: {
            code: e.code || 'SERVICE_ERROR',
            message: e instanceof AppError ? e.message : '服务暂时不可用，请稍后重试',
          },
        });
      else res.end();
    });
  });
  server.requestTimeout = 120000;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  const liveRelay=new LiveRelay(client=>wss.emit('connection',client),dependencies.liveRelayOptions);
  server.on('close',()=>{liveRelay.close();platforms.signLinks?.close();});
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://localhost').pathname !== '/live') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  });
  wss.on('connection', (client) => {
    let upstream,
      uid,
      accountId,
      lessonId,
      authenticated = false,
      heartbeat,
      authTimer = setTimeout(() => client.close(1008, 'AUTH_TIMEOUT'), 8000);
    const send = (o) => {
      if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(o));
    };
    client.once('message', async (bytes) => {
      try {
        const a = JSON.parse(bytes.toString());
        uid = (await store.identify(String(a.token || '')));
        throttle(`socket:${uid}`, 10);
        accountId = a.accountId;
        lessonId = String(a.lessonId);
        const context = (await rain.lesson(uid, accountId, lessonId));
        if(client.readyState!==WebSocket.OPEN)return;
        clearTimeout(authTimer);
        const base = NODES[context.a.node];
        upstream = (dependencies.openUpstream||((url,options)=>new WebSocket(url,options)))(base.replace('https:', 'wss:') + '/wsapp/', {
          headers: {
            Cookie: context.a.cookie,
            Origin: base,
            Referer: `${base}/lesson/fullscreen/v3/`,
          },
          handshakeTimeout: 15000,
          maxPayload: 2 * 1024 * 1024,
        });
        upstream.on('open', () => {
          upstream.send(
            JSON.stringify({
              op: 'hello',
              userid: String(context.a.userId),
              avatar: context.a.profile?.avatar || '',
              role: 'student',
              auth: context.l.token,
              lessonid: lessonId,
              ver: 1,
            }),
          );
        });
        const helloTimer = setTimeout(() => {
          if (!authenticated) {
            send({ type: 'error', message: '课堂授权响应超时' });
            upstream.close();
          }
        }, 15000);
        let eventQueue = Promise.resolve();
        upstream.on('message', (raw) => {
          eventQueue = eventQueue.then(async () => {
          try {
            const event = JSON.parse(raw.toString()),
              op = String(event.op || event.type || '').toLowerCase();
            if (op === 'hello') {
              if (
                event.message === 'authorize failed' ||
                event.status === false ||
                [401, 50000].includes(Number(event.code))
              ) {
                send({ type: 'error', message: '课堂授权失效，请重新进入' });
                client.close();
                return;
              }
              authenticated = true;
              clearTimeout(helloTimer);
              clearInterval(heartbeat);
              heartbeat = setInterval(() => {
                if (upstream.readyState === WebSocket.OPEN)
                  upstream.send(JSON.stringify({ op: 'heartbeat', lessonid: lessonId }));
              }, 20000);
            }
            if (!authenticated) return;
            if(op==='heartbeat')return;
            await rain.lesson(uid, accountId, lessonId);
            await updateLesson(store, uid, `lesson:${accountId}:${lessonId}`, l => ingestEvent(l, event));
            if (op === 'hello') send({ type: 'ready' });
            send({ type: 'event', event });
          } catch {
            send({ type: 'warning', message: '部分课堂事件无法解析，请刷新课堂' });
          }
          });
        });
        upstream.on('error', () => send({ type: 'error', message: '官方课堂连接失败' }));
        upstream.on('close', () => {
          clearTimeout(helloTimer);
          clearInterval(heartbeat);
          send({ type: 'disconnected' });
          client.close();
        });
      } catch (e) {
        send({ type: 'error', message: e instanceof AppError ? e.message : '课堂连接失败' });
        client.close();
      }
    });
    client.on('error', () => {});
    client.on('close', () => {
      clearTimeout(authTimer);
      clearInterval(heartbeat);
      if (upstream?.readyState === WebSocket.OPEN)
        upstream.send(JSON.stringify({ op: 'leavelesson', lessonid: lessonId }));
      upstream?.close();
    });
  });
  return { server, store, rain, blackboard, platforms, wss, liveRelay, classWatch };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createApplication();
  app.server.listen(Number(process.env.PORT || 8787), process.env.HOST || '127.0.0.1', () =>
    console.log(`Rain service listening on port ${process.env.PORT || 8787}`),
  );
}
