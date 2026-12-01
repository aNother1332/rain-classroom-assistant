const { createHmac, randomBytes } = require('node:crypto');

const ENDPOINT = 'https://rain-backend-338603-13-1496643495.sh.run.tcloudbase.com';
const PATHS = new Set([
  '/auth/cloudbase','/auth/logout','/config','/diagnostics',
  '/rain/accounts','/rain/account/delete','/rain/qr/start','/rain/qr/poll',
  '/rain/lessons','/rain/checkin','/rain/info',
  '/rain/presentation','/rain/questions','/rain/answer','/rain/upload-token',
  '/bb/status','/bb/progress','/bb/save','/bb/reminders','/bb/assignments/archive','/bb/verify/send','/bb/verify/confirm',
  '/bb/smtp/check','/bb/school/verify','/bb/sync','/bb/remove',
  '/live/start','/live/poll','/live/stop',
]);
function assertion(identity, secret) {
  const payload = Buffer.from(JSON.stringify({openid:identity.OPENID,appid:identity.APPID,
    iat:Date.now(),nonce:randomBytes(16).toString('hex')})).toString('base64url');
  return payload+'.'+createHmac('sha256',secret).update(payload).digest('base64url');
}
function failure(code, message, statusCode=502) {
  return {statusCode,data:{error:{code,message}}};
}
exports.handle = async (event, identity, env, fetcher=fetch) => {
  if(!identity.OPENID||identity.APPID!==env.WX_APP_ID)throw Error('仅允许已绑定的微信小程序调用');
  if(!env.CLOUD_AUTH_SECRET||env.CLOUD_AUTH_SECRET.length<32)throw Error('身份服务尚未配置');
  const signed=assertion(identity,env.CLOUD_AUTH_SECRET);
  if(event.mode!=='request')return {assertion:signed};
  if(!PATHS.has(event.path))return failure('ROUTE_NOT_ALLOWED','接口不可用',400);
  if(event.data!==undefined&&(!event.data||typeof event.data!=='object'||Array.isArray(event.data)))
    return failure('BAD_REQUEST','请求格式无效',400);
  const data=event.path==='/auth/cloudbase'?{assertion:signed}:(event.data||{});
  const body=JSON.stringify(data);
  if(Buffer.byteLength(body)>1024*1024)return failure('BAD_REQUEST','请求内容过大',413);
  const header={'Content-Type':'application/json','X-Rain-Identity':signed};
  if(typeof event.token==='string'&&/^[a-f0-9]{64}$/.test(event.token))header.Authorization='Bearer '+event.token;
  try {
    const response=await fetcher(ENDPOINT+event.path,{method:'POST',headers:header,body,
      signal:AbortSignal.timeout(95000),redirect:'error'});
    const reader=response.body.getReader();let total=0;const chunks=[];
    for(;;){const {done,value}=await reader.read();if(done)break;
      total+=value.byteLength;if(total>4*1024*1024){await reader.cancel();return failure('UPSTREAM_RESPONSE_TOO_LARGE','服务返回内容过大');}
      chunks.push(Buffer.from(value));}
    let result;try{result=JSON.parse(Buffer.concat(chunks).toString('utf8'));}
    catch{return failure('UPSTREAM_FORMAT','服务返回内容异常，请稍后重试');}
    return {statusCode:response.status,data:result};
  } catch(error) {
    return failure(error.name==='TimeoutError'?'BACKEND_TIMEOUT':'BACKEND_UNAVAILABLE',
      error.name==='TimeoutError'?'服务响应超时，请稍后重试':'暂时无法连接服务，请稍后重试',503);
  }
};
