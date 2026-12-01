import {CookieJar} from 'tough-cookie';
import {load} from 'cheerio';
import {AppError} from './errors.js';
import {TERM} from './class-watch-calendar.js';

const USER_AGENT='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function loginError(message,code) { return new AppError(message, 502, code); }
export function parseMeetings(rows, fallbackWeek=null) {
  if(!Array.isArray(rows)) throw loginError('TIS 课表格式暂不可读','TIS_FORMAT');
  return rows.flatMap(row=>{
    const weekday=Number(String(row.KEY||'').match(/^xq([1-7])(?:_|$)/)?.[1]);
    const first=Number(row.KSJC),last=Number(row.JSJC);
    const name=typeof row.SKSJ==='string'?row.SKSJ.split(/\r?\n/).find(line=>line.trim())?.trim():'';
    if(!weekday||!Number.isInteger(first)||!Number.isInteger(last)||first<1||last<first||!name)return [];
    const bitmap=row.ZC;
    const weeks=typeof bitmap==='string'&&/^0[01]{0,60}$/.test(bitmap)
      ?Array.from(bitmap).flatMap((flag,i)=>flag==='1'?[i]:[])
      :fallbackWeek?[fallbackWeek]:null;
    return [{task:String(row.RWH||row.KEY).slice(0,120),name:name.slice(0,160),weekday,first,last,weeks}];
  });
}
export async function syncTis(profile, cachedJar, fetcher=fetch) {
  const origin = (value) => {
    try {
      const url = new URL(value);
      if(url.protocol==='https:'&&!url.username&&!url.password&&url.href===url.origin+'/')return url.origin;
    } catch {}
    throw loginError('请在服务端配置教务与统一认证 HTTPS 域名','TIS_CONFIG');
  };
  const TIS=origin(process.env.CAMPUS_TIS_ORIGIN);
  const CAS=origin(process.env.CAMPUS_CAS_ORIGIN);
  const LOGIN=CAS+'/cas/login';
  const ENTRY=TIS+'/cas';
  const ALLOWED=new Set([TIS,CAS]);
  const jar=cachedJar?CookieJar.deserializeSync(cachedJar):new CookieJar();
  const signal=AbortSignal.timeout(48000);
  async function request(url,form) {
    url=new URL(url);
    if(!ALLOWED.has(url.origin)||url.username||url.password)throw loginError('学校登录跳转异常','TIS_REDIRECT');
    const body=form?new URLSearchParams(form):undefined;
    if(url.origin===CAS&&body&&url.pathname!=='/cas/login')throw loginError('学校登录入口异常','TIS_REDIRECT');
    const response=await fetcher(url,{redirect:'manual',signal,method:body?'POST':'GET',body,headers:{
      'User-Agent':USER_AGENT,'X-Requested-With':'XMLHttpRequest',
      Cookie:jar.getCookieStringSync(url.href),
      ...(body?{Origin:url.origin,Referer:url.href,'Content-Type':'application/x-www-form-urlencoded; charset=utf-8'}:{}),
    }});
    for(const cookie of response.headers.getSetCookie())jar.setCookieSync(cookie,url.href,{ignoreError:true});
    return response;
  }
  const changed=r=>r.status>=300&&r.status<400;
  function target(r,url) {
    const location=r.headers.get('location');
    if(!location)throw loginError('学校登录跳转异常','TIS_REDIRECT');
    return new URL(location,url);
  }
  async function login() {
    let url=new URL(LOGIN);
    url.searchParams.set('service',ENTRY);
    let submitted=false;
    for(let i=0;i<10;i++){
      let response=await request(url);
      if(changed(response)){url=target(response,url);continue;}
      if(!response.ok)throw loginError('暂时无法连接学校登录服务','TIS_AUTH');
      if(url.origin===TIS)return;
      if(url.origin!==CAS||url.pathname!=='/cas/login'||submitted)throw loginError('学校未接受当前登录信息','TIS_AUTH');
      const $=load(await response.text());
      const challenge=$('input').toArray().some(input=>{
        const field=$(input);
        return /^(captcha|captcharesponse|verifycode|validatecode|otp|totp)$/i.test(field.attr('name')||'') &&
          field.attr('type')!=='hidden' && field.attr('disabled')===undefined;
      }) || ($('[name="g-recaptcha-response"]').length && /slideVerify|captchaVerification|su-recaptcha/.test($.html()));
      if(challenge)throw loginError('学校要求额外验证，暂时无法后台更新课表','TIS_CHALLENGE');
      const execution=$('input[name="execution"]').val();
      if(!execution)throw loginError('学校登录页面暂不可用','TIS_AUTH');
      submitted=true;
      response=await request(url,{username:profile.sid,password:profile.schoolPassword,execution,_eventId:'submit'});
      if(!changed(response))throw loginError('学校未接受登录，可能需要在官方网页完成验证','TIS_AUTH');
      url=target(response,url);
    }
    throw loginError('学校登录跳转次数过多','TIS_REDIRECT');
  }
  async function json(path,form) {
    const r=await request(TIS+path,form);
    if(changed(r)||[401,403].includes(r.status))throw loginError('TIS 登录已失效','TIS_EXPIRED');
    if(!r.ok)throw loginError('TIS 课表暂时无法读取','TIS_NETWORK');
    const text=await r.text();
    if(/^\s*</.test(text))throw loginError('TIS 登录已失效','TIS_EXPIRED');
    try { return JSON.parse(text); } catch { throw loginError('TIS 返回格式暂不可读','TIS_FORMAT'); }
  }
  let semester;
  if(cachedJar){
    try {semester=await json('/component/querydangqianxnxq',{});}
    catch(error){if(error.code!=='TIS_EXPIRED')throw error;}
  }
  if(!semester){await login();semester=await json('/component/querydangqianxnxq',{});}
  if(!semester?.XN||!semester?.XQ)throw loginError('未读取到 TIS 学期','TIS_FORMAT');
  if(!String(semester.XN).startsWith('2026')||String(semester.XQ)!=='1')
    throw loginError('当前学期的校历尚待核对','TIS_TERM');
  const form={xn:semester.XN,xq:semester.XQ};
  let meetings, weeklyOnly=false;
  try { meetings=parseMeetings(await json('/xszykb/queryxszykbzong',form)); }
  catch(error){
    if(error.code==='TIS_EXPIRED')throw error;
    const week=Number(await json('/component/querydangqianzc',{}));
    if(!Number.isInteger(week)||week<1||week>17)throw error;
    meetings=parseMeetings(await json('/xszykb/queryxszykbzhou',{...form,zc:week}),week);
    weeklyOnly=true;
  }
  return {schedule:{term:TERM.id,meetings,weeklyOnly,missingWeeks:meetings.some(row=>row.weeks===null),at:Date.now()},jar:jar.serializeSync()};
}
