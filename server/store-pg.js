import { randomBytes } from 'node:crypto';
import { generatePGClient } from '@cloudbase/wx-cloud-client-sdk';
import { Store, chinaDay } from './store.js';
import { AppError,isCloudQuota,cloudQuotaError } from './errors.js';

// Same service contract as the local store; all remote operations are awaited.
// Credentials are issued for this service, never copied from the management CLI login.
export class PgStore {
  constructor(env, rdb) {
    if (!/^[a-f0-9]{64}$/i.test(env.SESSION_MASTER_KEY || ''))
      throw new Error('SESSION_MASTER_KEY 必须是 32 字节十六进制密钥');
    this.key = Buffer.from(env.SESSION_MASTER_KEY, 'hex');
    if (!rdb && (!env.TCB_ENV || !env.CLOUDBASE_APIKEY))
      throw new Error('云端存储需要 TCB_ENV 和服务专用 CLOUDBASE_APIKEY');
    this.rdb = rdb || createPgGateway(env);
  }
  encrypt(value) { return Store.prototype.encrypt.call(this, value); }
  decrypt(value) { return Store.prototype.decrypt.call(this, value); }
  hash(value) { return Store.prototype.hash.call(this, value); }
  async rpc(op, uid = '', args = {}) {
    const { data, error } = await this.rdb.rpc('rain_store', {
      p_op: op, p_uid: uid, p_name: args.name || '', p_value: args.value || '',
      p_day: args.day || chinaDay(), p_request_id: args.requestId || '',
      p_limit: args.limit ?? 10, p_now: Date.now(),
    });
    if (error) throw isCloudQuota(error)?cloudQuotaError():new AppError('云端数据服务暂时不可用', 503, 'DATABASE_UNAVAILABLE');
    if (data?.error) {
      const errors = {
        AUTH_REQUIRED: ['请重新登录小程序', 401], IN_PROGRESS: ['该题正在解答，请稍候', 409],
        QUOTA_EXCEEDED: ['今日免费解题次数已用完，可配置自己的 API', 429],
      };
      const [message, status] = errors[data.error] || ['云端数据操作失败', 503];
      throw new AppError(message, status, data.error);
    }
    return data;
  }
  async put(uid, name, value) { await this.rpc('put', uid, { name, value: this.encrypt(value) }); }
  async get(uid, name) { const d = await this.rpc('get', uid, { name }); return d.value ? this.decrypt(d.value) : null; }
  async delete(uid, name) { await this.rpc('delete', uid, { name }); }
  async deletePrefix(uid, name) { await this.rpc('delete_prefix', uid, { name }); }
  async session(uid) {
    const token = randomBytes(32).toString('hex');
    await this.rpc('session', uid, { name: this.hash(token) }); return token;
  }
  async identify(token) { return (await this.rpc('identify', '', { name: this.hash(token) })).uid; }
  async logout(token) { await this.rpc('logout', '', { name: this.hash(token) }); }
  async used(uid, day = chinaDay()) { return (await this.rpc('used', uid, { day })).used; }
  async reserve(uid, requestId, limit, day = chinaDay()) {
    const d = await this.rpc('reserve', uid, { requestId, limit, day });
    return d.cached ? { cached: this.decrypt(d.cached) } : {};
  }
  async finish(uid, requestId, result) { await this.rpc('finish', uid, { requestId, value: this.encrypt(result) }); }
  async refund(uid, requestId) { await this.rpc('refund', uid, { requestId }); }
  async health() { return this.rpc('health'); }
  close() {}
}

// Use the same official modular PG client as node-sdk.rdb(), without loading its
// unrelated legacy NoSQL dependencies. The capability and request format are unchanged.
export function createPgGateway(env, fetcher = fetch) {
  if (!/^[a-z0-9-]+$/.test(env.TCB_ENV || '')) throw new Error('CloudBase 环境 ID 无效');
  const base = `https://${env.TCB_ENV}.api.tcloudbasegateway.com/v1/rdb/rest`;
  return generatePGClient({}, {
    envId: env.TCB_ENV, pgBaseUrl: base,
    fetch: (url, options = {}) => {
      if (!String(url).startsWith(base + '/')) throw new Error('数据库请求目标无效');
      const headers = new Headers(options.headers);
      headers.set('Authorization', `Bearer ${env.CLOUDBASE_APIKEY}`);
      return fetcher(url, { ...options, headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
    },
  })();
}
