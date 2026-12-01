export class AppError extends Error {
  constructor(message, status = 400, code = 'BAD_REQUEST') {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export function isCloudQuota(error) {
  return /\bEXCEED_REQUEST_LIMIT\b|exceed request limit\b/i.test(String(error?.code||'')+' '+String(error?.message||''));
}
export function cloudQuotaError() {
  return new AppError('云服务调用额度已达上限，请维护者恢复额度',503,'ENV_QUOTA_EXCEEDED');
}
export function requireValue(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new AppError(`缺少 ${name}`);
  return value.trim();
}
