import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { AppError } from './errors.js';
import { sqliteJobs } from './sqlite-jobs.js';

export function chinaDay(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}
export class Store {
  constructor(path, secret) {
    if (!/^[a-f0-9]{64}$/i.test(secret || ''))
      throw new Error('SESSION_MASTER_KEY 必须是 32 字节十六进制密钥');
    this.key = Buffer.from(secret, 'hex');
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=5000;');
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, uid TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS vault (uid TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(uid,name));
      CREATE TABLE IF NOT EXISTS ai_jobs (uid TEXT NOT NULL, request_id TEXT NOT NULL, day TEXT NOT NULL, status TEXT NOT NULL, result TEXT, updated INTEGER NOT NULL, PRIMARY KEY(uid,request_id));`);
    this.rdb = sqliteJobs(this.db);
  }
  encrypt(value) {
    const iv = randomBytes(12),
      c = createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
  }
  decrypt(value) {
    const b = Buffer.from(value, 'base64'),
      c = createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12));
    c.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([c.update(b.subarray(28)), c.final()]).toString('utf8'));
  }
  put(uid, name, value) {
    this.db
      .prepare('INSERT OR REPLACE INTO vault VALUES (?,?,?)')
      .run(uid, name, this.encrypt(value));
  }
  get(uid, name) {
    const row = this.db.prepare('SELECT value FROM vault WHERE uid=? AND name=?').get(uid, name);
    return row ? this.decrypt(row.value) : null;
  }
  delete(uid, name) {
    this.db.prepare('DELETE FROM vault WHERE uid=? AND name=?').run(uid, name);
  }
  deletePrefix(uid, prefix) {
    this.db.prepare('DELETE FROM vault WHERE uid=? AND substr(name,1,?)=?').run(uid, prefix.length, prefix);
  }
  session(uid) {
    const token = randomBytes(32).toString('hex');
    this.db
      .prepare('INSERT INTO sessions VALUES (?,?,?)')
      .run(this.hash(token), uid, Date.now() + 7 * 864e5);
    return token;
  }
  hash(s) {
    return createHash('sha256').update(s).digest('hex');
  }
  identify(token) {
    const r = this.db
      .prepare('SELECT uid FROM sessions WHERE id=? AND expires>?')
      .get(this.hash(token), Date.now());
    if (!r) throw new AppError('请重新登录小程序', 401, 'AUTH_REQUIRED');
    return r.uid;
  }
  logout(token) {
    this.db.prepare('DELETE FROM sessions WHERE id=?').run(this.hash(token));
  }
  used(uid, day = chinaDay()) {
    return this.db
      .prepare(
        "SELECT count(*) AS n FROM ai_jobs WHERE uid=? AND day=? AND status IN ('pending','done')",
      )
      .get(uid, day).n;
  }
  reserve(uid, requestId, limit, day = chinaDay()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // A timeout releases stale reservations; failed requests never consume a success allowance.
      this.db
        .prepare("UPDATE ai_jobs SET status='failed' WHERE status='pending' AND updated<?")
        .run(Date.now() - 600000);
      const prior = this.db
        .prepare('SELECT * FROM ai_jobs WHERE uid=? AND request_id=?')
        .get(uid, requestId);
      if (prior?.status === 'done') {
        this.db.exec('COMMIT');
        return { cached: this.decrypt(prior.result) };
      }
      if (prior?.status === 'pending')
        throw new AppError('该题正在解答，请稍候', 409, 'IN_PROGRESS');
      if (this.used(uid, day) >= limit)
        throw new AppError('今日免费解题次数已用完，可配置自己的 API', 429, 'QUOTA_EXCEEDED');
      this.db
        .prepare("INSERT OR REPLACE INTO ai_jobs VALUES (?,?,?,'pending',NULL,?)")
        .run(uid, requestId, day, Date.now());
      this.db.exec('COMMIT');
      return {};
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  finish(uid, requestId, result) {
    this.db
      .prepare(
        "UPDATE ai_jobs SET status='done',result=?,updated=? WHERE uid=? AND request_id=? AND status='pending'",
      )
      .run(this.encrypt(result), Date.now(), uid, requestId);
  }
  refund(uid, requestId) {
    this.db
      .prepare(
        "UPDATE ai_jobs SET status='failed',updated=? WHERE uid=? AND request_id=? AND status='pending'",
      )
      .run(Date.now(), uid, requestId);
  }
  close() {
    this.db.close();
  }
}
