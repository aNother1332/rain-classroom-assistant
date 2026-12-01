import {CookieJar} from 'tough-cookie';
import {publicRequest} from '../network.js';
import {AppError} from '../errors.js';

export function teachermateOrigin(input) {
  let url;try{url=new URL(input);}catch{throw new AppError('请填写微助教官方页面链接');}
  if(url.protocol!=='https:'||url.username||url.password||url.port||!(/^v\d{1,3}\.teachermate\.cn$/.test(url.hostname)||url.hostname==='www.teachermate.com.cn'))
    throw new AppError('仅支持微助教官方 HTTPS 页面链接');
  return url;
}
export class PlatformClient {
  constructor({jar,hosts,request=publicRequest,headers={}}) {
    this.jar=jar?CookieJar.deserializeSync(jar):new CookieJar();this.hosts=hosts;this.request=request;this.headers=headers;
  }
  async text(input,{method='GET',form,headers={},binary=false}={}) {
    let url=new URL(input),body=form===undefined?undefined:new URLSearchParams(form).toString();
    for(let hop=0;hop<5;hop++) {
      if(url.protocol!=='https:'||url.username||url.password||url.port||!this.hosts.has(url.hostname))throw new AppError('平台跳转地址不受支持',502,'PLATFORM_REDIRECT');
      const cookie=await this.jar.getCookieString(url.href);
      let response;
      try{response=await this.request(url.href,{method,body,timeout:15000,maxBytes:2*1024*1024,redirectResponse:true,
        headers:{'User-Agent':'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36',Accept:'*/*',...this.headers,...headers,
          ...(cookie?{Cookie:cookie}:{}),...(body!==undefined?{'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8'}:{})}});}
      catch{throw new AppError('暂时无法连接该平台，请稍后重试',502,'PLATFORM_NETWORK');}
      const set=response.headers?.['set-cookie']||[];
      for(const value of Array.isArray(set)?set:[set])if(value)try{await this.jar.setCookie(value,url.href);}catch{ /* Reject invalid upstream cookies. */ }
      if(response.status>=300&&response.status<400) {
        const target=new URL(response.headers?.location||'',url);
        // Never forward a credential POST to another endpoint or host.
        if(method!=='GET')throw new AppError('平台要求重新完成官方登录',401,'PLATFORM_AUTH');
        url=target;continue;
      }
      if(response.status===401)throw new AppError('平台登录已失效，请重新绑定',401,'PLATFORM_AUTH');
      if(response.status===403||response.status===429)throw new AppError('平台拒绝了当前连接或请求过于频繁，请稍后重试',502,'PLATFORM_BLOCKED');
      if(response.status<200||response.status>=300)throw new AppError('平台服务暂时不可用',502,'PLATFORM_UPSTREAM');
      return binary?response.bytes:response.bytes.toString('utf8');
    }
    throw new AppError('平台跳转次数过多',502,'PLATFORM_REDIRECT');
  }
  async json(url,options) {
    const text=await this.text(url,options);
    if(!text.trim())throw new AppError('平台暂未返回数据，请稍后重试',502,'PLATFORM_EMPTY');
    try{return JSON.parse(text);}catch{
      if(/登录|login|验证码|captcha/i.test(text))throw new AppError('需要在官方页面完成登录或验证后重新绑定',401,'PLATFORM_AUTH');
      throw new AppError('平台返回格式已变化，暂时无法读取',502,'PLATFORM_FORMAT');
    }
  }
  snapshot(){return this.jar.serializeSync();}
}

export function coordinate(data) {
  const latitude=data?.latitude,longitude=data?.longitude;
  if(typeof latitude!=='number'||typeof longitude!=='number'||!Number.isFinite(latitude)||!Number.isFinite(longitude)||Math.abs(latitude)>90||Math.abs(longitude)>180)
    throw new AppError('请授权获取当前位置',400,'LOCATION_REQUIRED');
  return {latitude,longitude};
}
