import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import { AppError } from './errors.js';

export function isPublicIP(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 192 && b === 0)
    );
  }
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase();
    return s.startsWith('2') || s.startsWith('3');
  }
  return false;
}
export async function publicURL(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new AppError('API 地址无效');
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443'))
    throw new AppError('API 地址必须为不含账号信息的 HTTPS 公网地址，端口为 443');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const rows = net.isIP(host)
    ? [{ address: host, family: net.isIP(host) }]
    : await dns.lookup(host, { all: true });
  if (!rows.length || rows.some((r) => !isPublicIP(r.address)))
    throw new AppError('API 地址不可指向本机或内网');
  return { url, address: rows[0] };
}
// Pin the validated DNS result to the connection; reject redirects and bound response size.
export async function publicRequest(
  input,
  { method = 'GET', headers = {}, body, maxBytes = 8 * 1024 * 1024, timeout = 60000, redirectResponse = false } = {},
) {
  const { url, address } = await publicURL(input);
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method,
        headers,
        lookup: (_host, opts, cb) => {
          // Node's automatic family selection requests lookup({ all: true }).
          // Keep the validated address pinned in both lookup callback formats.
          if (opts && opts.all) cb(null, [address]);
          else cb(null, address.address, address.family);
        },
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && !redirectResponse) {
          res.resume();
          reject(new AppError('上游重定向被拒绝，请使用最终 API 地址'));
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (b) => {
          size += b.length;
          if (size > maxBytes) res.destroy(new AppError('上游响应超过大小限制'));
          else chunks.push(b);
        });
        res.on('error', reject);
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }),
        );
      },
    );
    req.setTimeout(timeout, () =>
      req.destroy(new AppError('上游请求超时', 504, 'UPSTREAM_TIMEOUT')),
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
export async function publicJSON(url, options = {}) {
  const r = await publicRequest(url, {
    ...options,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    headers: { 'Content-Type': 'application/json', ...options.headers },
  });
  let data;
  try {
    data = JSON.parse(r.bytes.toString('utf8'));
  } catch {
    throw new AppError('上游没有返回有效 JSON', 502);
  }
  if (r.status < 200 || r.status >= 300)
    throw new AppError(`上游请求失败（HTTP ${r.status}），请检查配置或额度`, 502, 'UPSTREAM_ERROR');
  return { data, headers: r.headers };
}
