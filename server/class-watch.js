import {AppError} from './errors.js';
import {chinaDay} from './store.js';
import {TERM,MODES,getCell,getWeek,nextPollTime,nextWindow,safeWeek} from './class-watch-calendar.js';
import {syncTis} from './class-watch-tis.js';

const POLL_MS=30000;
const TIS_FRESH_MS=6*3600000;
const TIS_RETRY_MS=15*60000;
const STATE='class-watch:state';
const CACHE='class-watch:timetable';
const CONSENTS='class-watch:wechat';
const CONSENT_LIMIT=4;
const origin='https://api.weixin.qq.com';
const localTime=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',dateStyle:'short',timeStyle:'short'});
const formatTime=at=>localTime.format(at);
const isOpen=lesson=>!lesson.officialJoined && lesson.officialAttendance!=='已签到' && lesson.appCheckin?.state!=='success';

class WechatNotifications {
  constructor(env,request) {
    this.request=request;
    this.env=env;
    this.id=env.WX_CLASS_WATCH_TEMPLATE||'';
    try {this.fields=JSON.parse(env.WX_CLASS_WATCH_FIELDS||'{}');} catch {this.fields={};}
    this.ready=!!(env.WX_APP_ID&&env.WX_APP_SECRET&&this.id&&this.fields.title&&this.fields.time);
  }
  async token() {
    if(this.cached?.expires>Date.now())return this.cached.token;
    if(!this.tokenJob) {
      this.tokenJob=this.request(origin+'/cgi-bin/stable_token',{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({grant_type:'client_credential',appid:this.env.WX_APP_ID,secret:this.env.WX_APP_SECRET,force_refresh:false}),
        signal:AbortSignal.timeout(10000),
      }).then(r=>r.json()).then(data=>{
        if(!data.access_token)throw Error('WX_TOKEN');
        this.cached={token:data.access_token,expires:Date.now()+Math.max(0,(data.expires_in-120)*1000)};
        return this.cached.token;
      }).finally(()=>{this.tokenJob=null;});
    }
    return this.tokenJob;
  }
  async send(uid,title,at,test=false) {
    if(!this.ready||!uid.startsWith('wx:'))return 'unavailable';
    let token;
    try {token=await this.token();}catch{return 'unavailable';}
    const note=test?'测试通知，请忽略':'雨课堂已开课，请签到';
    const values={title:Array.from(title).slice(0,20).join(''),time:formatTime(at),note};
    const data=Object.fromEntries(Object.entries(this.fields).filter(([key])=>values[key]).map(([key,field])=>[field,{value:values[key]}]));
    try {
      const response=await this.request(origin+'/cgi-bin/message/subscribe/send?access_token='+encodeURIComponent(token),{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({touser:uid.slice(3),template_id:this.id,page:'pages/home/index',
          miniprogram_state:this.env.WX_CLASS_WATCH_STATE||'developer',lang:'zh_CN',data}),
        signal:AbortSignal.timeout(12000),
      });
      const result=await response.json();
      if(result.errcode===0)return 'wechat';
      if(result.errcode===43101)return 'unsubscribed';
      if(Number.isInteger(result.errcode))return 'rejected';
      return 'unknown';
    } catch {return 'unknown';}
  }
}

export class ClassWatch {
  constructor(store,rain,env={},dependencies={}) {
    this.store=store;
    this.db=store.db;
    this.rain=rain;
    this.tis=dependencies.tis||syncTis;
    this.wechat=dependencies.wechat||new WechatNotifications(env,dependencies.request||fetch);
    // WeChat credits belong to the exact subscribed template.
    this.consentKey=this.wechat.id?CONSENTS+':'+this.wechat.id:CONSENTS;
    this.syncs=new Map();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS class_watch_due (uid TEXT PRIMARY KEY, due INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS class_watch_next ON class_watch_due(due);
      CREATE TABLE IF NOT EXISTS class_watch_notice (
        uid TEXT NOT NULL, account TEXT NOT NULL, lesson TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY(uid,account,lesson)
      );
    `);
  }
  read(uid) {return this.store.get(uid,STATE)||{term:TERM.id,rules:{},accountId:''};}
  schedule(uid) {
    const profile=this.store.get(uid,'bb:profile'), saved=this.store.get(uid,CACHE);
    return profile?.schoolPassword && saved?.sid===profile.sid ? saved.schedule : null;
  }
  hasTermSchedule(schedule) {return schedule?.term===TERM.id && Array.isArray(schedule.meetings);}
  balance(uid) {return Math.min(CONSENT_LIMIT,this.store.get(uid,this.consentKey)||0);}
  status(uid,state,accounts) {
    const tested=!!(state.tested&&accounts.some(account=>account.id===state.accountId));
    return {
      tested, configured:tested&&!!state.configured,
      hasSchedule:this.hasTermSchedule(this.schedule(uid)),
      wechatAvailable:this.balance(uid), wechatLimit:CONSENT_LIMIT,
      templateId:uid.startsWith('wx:')&&this.wechat.ready?this.wechat.id:'',
    };
  }
  async homeStatus(uid) {
    const state=this.read(uid);
    const accounts=state.configured?await this.rain.summaries(uid):[];
    return this.status(uid,state,accounts);
  }
  rules(state) {return state.term===TERM.id ? state.rules : {};}
  async view(uid,{week}={}) {
    const profile=this.store.get(uid,'bb:profile');
    const cache=this.store.get(uid,CACHE);
    const saved=profile?.schoolPassword&&cache?.sid===profile.sid?cache:null;
    const state=this.read(uid);
    const accounts=await this.rain.summaries(uid);
    if(profile?.schoolPassword&&!this.syncs.has(uid)&&Date.now()-(saved?.attemptedAt||0)>TIS_FRESH_MS) {
      this.refreshTis(uid).catch(()=>{});
    }
    const status=this.status(uid,state,accounts);
    const calendar=status.configured&&status.hasSchedule?getWeek(safeWeek(week),saved.schedule,this.rules(state)):null;
    return {
      ...(calendar||{days:[],rows:[]}), ...status,
      term:TERM, today:chinaDay(), hasSchoolLogin:!!profile?.schoolPassword,
      refreshing:this.syncs.has(uid), syncedAt:saved?.schedule?.at||0,
      warning:saved?.error||(saved?.schedule?.weeklyOnly?'已读取本周课表':saved?.schedule?.missingWeeks?'部分课程缺少排课周次':''),
      accounts, accountId:state.accountId,
      lastNotice:this.db.prepare('SELECT state,at FROM class_watch_notice WHERE uid=? ORDER BY at DESC LIMIT 1').get(uid)||null,
    };
  }
  refreshTis(uid,force=false) {
    if(this.syncs.has(uid))return this.syncs.get(uid);
    const profile=this.store.get(uid,'bb:profile');
    if(!profile?.sid||!profile.schoolPassword)return Promise.resolve();
    const cached=this.store.get(uid,CACHE);
    const now=Date.now();
    if(cached?.sid===profile.sid&&now-(cached.attemptedAt||0)<(force?TIS_RETRY_MS:TIS_FRESH_MS))return Promise.resolve();
    const sameProfile=()=>{
      const current=this.store.get(uid,'bb:profile');
      return current?.sid===profile.sid && current?.schoolPassword===profile.schoolPassword;
    };
    const pending=Promise.resolve().then(async()=>{
      try {
        const next=await this.tis(profile,cached?.sid===profile.sid?cached?.jar:null);
        if(!sameProfile())return;
        this.store.put(uid,CACHE,{...next,sid:profile.sid,attemptedAt:now,error:''});
        this.reschedule(uid,Date.now());
      } catch (error) {
        if(!sameProfile())return;
        this.store.put(uid,CACHE,{...(cached?.sid===profile.sid?cached:{}),sid:profile.sid,attemptedAt:now,
          error:error instanceof AppError?error.message:'暂时无法更新 TIS 课表，已保留可用时段。'});
      }
    }).finally(()=>this.syncs.delete(uid));
    this.syncs.set(uid,pending);
    return pending;
  }
  async set(uid,{day,block,mode}) {
    if(!MODES.includes(mode))throw new AppError('请选择有效的检测模式');
    const state=this.read(uid),schedule=this.schedule(uid);
    if(!state.configured||!this.hasTermSchedule(schedule))throw new AppError('请先完成课堂提醒配置');
    const info=getCell(day,block,schedule,{});
    if(!info?.editable)throw new AppError('该日期不在已核对的教学学期内');
    const rules={...this.rules(state)};
    for(const key of info.keys)rules[key]=mode;
    this.store.put(uid,STATE,{...state,term:TERM.id,rules});
    this.reschedule(uid,Date.now());
    return {ok:true};
  }
  canPoll(uid,state,schedule) {
    return state.configured && state.accountId && this.hasTermSchedule(schedule) &&
      this.wechat.ready && this.balance(uid)>0;
  }
  reschedule(uid,now,after=now) {
    const state=this.read(uid),schedule=this.schedule(uid);
    const at=this.canPoll(uid,state,schedule)&&Object.values(this.rules(state)).some(mode=>mode!=='off')
      ?nextWindow(now,schedule,this.rules(state),after):null;
    if(at===null)this.db.prepare('DELETE FROM class_watch_due WHERE uid=?').run(uid);
    else this.db.prepare('INSERT INTO class_watch_due VALUES(?,?) ON CONFLICT(uid) DO UPDATE SET due=excluded.due').run(uid,at);
  }
  addConsent(uid) {
    if(!uid.startsWith('wx:')||!this.wechat.ready)throw new AppError('微信订阅模板暂不可用');
    const state=this.read(uid);
    if(!state.tested||!this.hasTermSchedule(this.schedule(uid)))throw new AppError('请先同步课表并发送测试通知');
    const previous=this.balance(uid);
    const count=Math.min(CONSENT_LIMIT,previous+1);
    this.store.put(uid,this.consentKey,count);
    if(!state.configured)this.store.put(uid,STATE,{...state,configured:true});
    if(!previous||!state.configured)this.reschedule(uid,Date.now());
    return {available:count};
  }
  unbind(uid,accountId) {
    const state=this.read(uid);
    if(!state.accountId)return {ok:true};
    if(state.accountId!==accountId)throw new AppError('检测账号已变更，请刷新后重试',409);
    this.store.put(uid,STATE,{...state,accountId:'',tested:false,configured:false,bindingRevision:(state.bindingRevision||0)+1});
    this.reschedule(uid,Date.now());
    return {ok:true};
  }
  async testWechat(uid,accountId) {
    if(!this.hasTermSchedule(this.schedule(uid)))throw new AppError('请先同步学校课表');
    if(typeof accountId!=='string'||!accountId)throw new AppError('请选择雨课堂账号');
    const revision=this.read(uid).bindingRevision;
    await this.rain.account(uid,accountId);
    const outcome=await this.wechat.send(uid,'测试：雨课堂签到提醒',Date.now(),true);
    if(outcome!=='wechat')throw new AppError('微信测试通知未确认送达，请重新授权后再试',502,'WATCH_WECHAT_TEST');
    const state=this.read(uid);
    if(state.bindingRevision!==revision)throw new AppError('检测账号已解除绑定，请重新配置',409);
    this.store.put(uid,STATE,{...state,accountId,tested:true,configured:false});
    this.reschedule(uid,Date.now());
    return {accepted:true};
  }
  async deliver(uid,lesson) {
    const count=this.balance(uid);
    if(!count)return 'unsubscribed';
    this.store.put(uid,this.consentKey,count-1);
    const result=await this.wechat.send(uid,lesson.title||'雨课堂',Date.now());
    if(result==='unsubscribed')this.store.put(uid,this.consentKey,0);
    else if(result==='unavailable'||result==='rejected'){
      this.store.put(uid,this.consentKey,Math.min(CONSENT_LIMIT,this.balance(uid)+1));
    }
    return result;
  }
  async poll(uid,now) {
    const state=this.read(uid),rules=this.rules(state),account=state.accountId;
    const schedule=this.schedule(uid);
    if(!this.canPoll(uid,state,schedule)||nextWindow(now,schedule,rules)!==now){this.reschedule(uid,now);return;}
    const next=nextPollTime(now,schedule,rules);
    if(next===null)this.db.prepare('DELETE FROM class_watch_due WHERE uid=?').run(uid);
    else this.db.prepare('UPDATE class_watch_due SET due=? WHERE uid=?').run(next,uid);
    let lessons;
    try {lessons=await this.rain.lessons(uid,account);}
    catch(error) {
      if([401,404,429].includes(error.status))this.reschedule(uid,now,now+(error.status===429?120000:600000));
      return;
    }
    const latest=this.read(uid),currentSchedule=this.schedule(uid);
    if(latest.accountId!==account||!this.canPoll(uid,latest,currentSchedule)||nextWindow(now,currentSchedule,this.rules(latest))!==now)return;
    for(const lesson of lessons.filter(isOpen)){
      if(!this.canPoll(uid,this.read(uid),this.schedule(uid))||this.read(uid).accountId!==account)break;
      const first=this.db.prepare('INSERT OR IGNORE INTO class_watch_notice VALUES(?,?,?,?,?)')
        .run(uid,account,lesson.id,'sending',now);
      if(!first.changes)continue;
      let result='unknown';
      try {result=await this.deliver(uid,lesson);}finally{
        this.db.prepare('UPDATE class_watch_notice SET state=? WHERE uid=? AND account=? AND lesson=?')
          .run(result,uid,account,lesson.id);
      }
    }
    if(!this.canPoll(uid,this.read(uid),this.schedule(uid)))this.reschedule(uid,now);
  }
  async tick(now=Date.now()) {
    const rows=this.db.prepare('SELECT uid FROM class_watch_due WHERE due<=? ORDER BY due LIMIT 4').all(now);
    await Promise.allSettled(rows.filter(({uid})=>this.db.prepare('UPDATE class_watch_due SET due=? WHERE uid=? AND due<=?')
      .run(now+POLL_MS,uid,now).changes).map(({uid})=>this.poll(uid,now)));
  }
}
