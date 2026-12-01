import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from './errors.js';

// Only the event function can issue these assertions from platform-verified WXContext.
// Never trust caller-supplied openid or cloud gateway context headers.
export function verifyCloudIdentity(assertion, secret, expectedAppId, now = Date.now()) {
  if (!secret || secret.length < 32 || !expectedAppId)
    throw new AppError('云端身份桥接尚未配置', 503, 'CLOUD_AUTH_NOT_CONFIGURED');
  if (typeof assertion !== 'string' || assertion.length > 4096)
    throw new AppError('身份授权无效', 401, 'INVALID_ASSERTION');
  const [payload, signature, extra] = assertion.split('.');
  if (!payload || !signature || extra) throw new AppError('身份授权无效', 401, 'INVALID_ASSERTION');
  const expected = createHmac('sha256', secret).update(payload).digest();
  const supplied = Buffer.from(signature, 'base64url');
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    throw new AppError('身份授权无效', 401, 'INVALID_ASSERTION');
  let identity;
  try { identity = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); }
  catch { throw new AppError('身份授权无效', 401, 'INVALID_ASSERTION'); }
  if (identity.appid !== expectedAppId || typeof identity.openid !== 'string' || !identity.openid ||
      typeof identity.iat !== 'number' || now - identity.iat > 120000 || identity.iat - now > 10000)
    throw new AppError('身份授权已过期或来自其他小程序', 401, 'INVALID_ASSERTION');
  return `wx:${identity.openid}`;
}
