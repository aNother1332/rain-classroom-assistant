import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { AppError,isCloudQuota,cloudQuotaError } from './errors.js';
import { publicRequest, publicURL } from './network.js';

const SYSTEM = '__blackboard_system__';
const runner = fileURLToPath(new URL('./blackboard/runner.py', import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const email = value => typeof value === 'string' && /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(value) && value.length <= 254;
const schoolMessages={
  AUTHENTICATION_FAILED:'学校未接受当前保存的登录信息，请核对后重新填写并验证。',
  CAS_INTERACTIVE_CHALLENGE_REQUIRED:'学校要求额外验证，请先在官方网页完成验证。',
  NETWORK_TIMEOUT:'学校连接超时，请稍后重新验证。',NETWORK_ERROR:'暂时无法连接学校，请稍后重新验证。',
  AUTH_BACKOFF:'学校登录正在等待重试，可重新验证登录。',BB_PARTIAL:'部分作业的提交状态暂时无法读取。',
  CLI_MISSING:'学校登录服务尚未就绪。',BB_READ_FAILED:'学校数据读取未完成，请重新验证登录。',
};
const schoolMessage=code=>schoolMessages[code]||schoolMessages.BB_READ_FAILED;
export function calendarURL(input) {
  let url;
  try { url = new URL(String(input).trim().replace(/^webcal:/i, 'https:')); } catch { throw new AppError('请输入 Blackboard 日历订阅链接'); }
  if (url.protocol !== 'https:' || url.hostname !== (process.env.BB_CALENDAR_HOST || 'bb.example.invalid') || url.username || url.password || url.port)
    throw new AppError('仅支持部署时配置的 Blackboard 的 HTTPS 日历订阅链接');
  return url.toString();
}
export function pythonRun(input, timeout = 95000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.BB_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), [runner], {
      windowsHide: true, stdio: ['pipe','pipe','pipe'], env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([key])=>['path','systemroot','temp','tmp','pathext','bb_cli_command','bb_cli_state_dir','bb_provider_env_prefix'].includes(key.toLowerCase()))),
        PYTHONIOENCODING: 'utf-8',
      },
    });
    const chunks=[]; let size=0, done=false;
    const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);error?reject(error):resolve(value);};
    const timer=setTimeout(()=>{child.kill();finish(new AppError('Blackboard 同步超时，请稍后重试',504,'BB_TIMEOUT'));},timeout);
    child.stdout.on('data',data=>{size+=data.length;if(size>4*1024*1024){child.kill();finish(new AppError('同步结果超过限制'));}else chunks.push(data);});
    child.stderr.on('data',()=>{}); // Never expose CLI output, calendar URLs or credentials.
    child.on('error',()=>finish(new AppError('Blackboard 执行环境尚未就绪',503,'BB_RUNTIME')));
    child.stdin.on('error',()=>{});
    child.on('close',()=>{
      if(done)return;
      try {const out=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!out.ok)throw new AppError(['send','smtp-check'].includes(input.op)?'邮件服务连接或认证失败':'Blackboard 同步失败，请检查绑定或稍后重试',502,out.code);finish(null,out.result);}
      catch(error){finish(error instanceof AppError?error:new AppError('Blackboard 返回数据无效',502));}
    });
    child.stdin.end(JSON.stringify(input));
  });
}
export class Blackboard {
  constructor(store,env={},dependencies={}) {
    this.store=store;this.env=env;this.run=dependencies.run||pythonRun;
    this.request=dependencies.request||publicRequest;this.resolve=dependencies.resolve||publicURL;
    this.mutations = new Map();
  }
  async mutate(uid, operation) {
    const previous = this.mutations.get(uid) || Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    this.mutations.set(uid, pending);
    try { return await pending; }
    finally { if (this.mutations.get(uid) === pending) this.mutations.delete(uid); }
  }
  async jobs(op,uid='',id='',value='',kind='',now=Date.now()) {
    if(!this.store.rdb)throw new AppError('Blackboard 任务数据库尚未初始化',503,'BB_DATABASE');
    const result=await this.store.rdb.rpc('bb_jobs',{p_op:op,p_uid:uid,p_id:id,p_value:value,p_kind:kind,p_now:now});
    if(result.error)throw isCloudQuota(result.error)?cloudQuotaError():new AppError('Blackboard 任务服务暂不可用',503,'BB_DATABASE');
    return result.data;
  }
  async defaultSender() { return this.store.get(SYSTEM,'default-smtp'); }
  async progress(uid) {
    const status=await this.jobs('status',uid);
    return {syncing:!!status.running,syncQueued:!!status.queued};
  }
  async profile(uid) {
    const p=await this.store.get(uid,'bb:profile');
    const state=await this.store.get(uid,'bb:snapshot');
    const verification=await this.store.get(uid,'bb:email');
    const sender=await this.defaultSender();
    const auth=await this.store.get(uid,'bb:auth-status');
    const archivedAssignments = await this.archives(uid);
    const sync=p?await this.jobs('status',uid):{};
    return {
      syncing:!!sync.running,syncRunning:!!sync.running,syncQueued:!!sync.queued,
      configured:!!p,mailTo:p?.mailTo||'',enabled:!!p?.enabled,
      hasCalendar:!!p?.icsUrl,hasSchoolLogin:!!p?.schoolPassword,sid:p?.sid||'',
      digestTime:p?.digestTime||'08:00',tiers:p?.tiers||[48,24,12],lookaheadDays:p?.lookaheadDays||14,
      enableGrades:!!p?.enableGrades,senderMode:p?.senderMode||'default',hasOwnSmtp:!!p?.smtp,
      smtpHost:p?.smtp?.host||'smtp.qq.com',smtpPort:p?.smtp?.port||465,smtpUser:p?.smtp?.user||'',
      defaultSenderAvailable:!!sender,verifiedEmail:!!verification?.verified&&verification.email===p?.mailTo,
      items:state?.items||[],archivedAssignments,degraded:state?.degraded??true,lastSync:state?.at||0,
      syncError:state?.error||'',lastSource:state?.partialMail?'学校登录（部分状态未核实）':state?.degraded?'ICS 日历':'学校登录',
      mailPartial:!!state?.partialMail,
      history:(await this.jobs('history',uid)).messages,
      schoolVerified:!!p?.schoolPassword&&auth?.verified===true,
      schoolMessage:p?.schoolPassword?(auth?.verified?(state?.degraded?'学校登录已验证；'+schoolMessage(auth?.dataReason||'BB_READ_FAILED'):'学校登录已验证。'):schoolMessage(auth?.reason||'BB_READ_FAILED')):'',
      mailPaused:!!p?.schoolPassword&&((state?.mailPaused??(state?.degraded!==false))||auth?.verified!==true),
    };
  }
  async archives(uid) {
    return (await this.store.get(uid,'bb:archives')) || [];
  }
  async archiveAssignment(uid, id, archived) {
    if (typeof id !== 'string' || !id || id.length > 512 || typeof archived !== 'boolean')
      throw new AppError('作业收起参数无效');
    if (!await this.store.get(uid,'bb:profile')) throw new AppError('请先绑定 Blackboard');
    const entries = await this.archives(uid);
    if (entries.some(item => item.id === id) === archived) return {archivedAssignments:entries};
    let updated = entries.filter(item => item.id !== id);
    if (archived) {
      const snapshot = await this.store.get(uid,'bb:snapshot');
      const item = snapshot?.items?.find(row => row.id === id);
      if (!item) throw new AppError('作业已更新，请刷新后重试',409);
      if (entries.length >= 500) throw new AppError('已收起的作业达到上限，请先恢复一项');
      const {title, course, due, submitted} = item;
      updated = [{id,title,course,due,submitted}, ...entries];
    }
    await this.store.put(uid,'bb:archives',updated);
    await this.jobs('enroll',uid);
    return {archivedAssignments:updated};
  }
  async save(uid,data) {
    const old=await this.store.get(uid,'bb:profile')||{};
    const p={...old,revision:randomBytes(16).toString('hex')};
    if(data.icsUrl?.trim())p.icsUrl=calendarURL(data.icsUrl);
    if(data.sid!==undefined){if(data.sid&&!/^\d{6,14}$/.test(data.sid))throw new AppError('学号格式无效');p.sid=data.sid;}
    if(data.schoolPassword){if(typeof data.schoolPassword!=='string'||data.schoolPassword.length>256)throw new AppError('学校密码格式无效');p.schoolPassword=data.schoolPassword;}
    if(p.schoolPassword&&!p.sid)throw new AppError('学校登录需要学号');
    if(!p.icsUrl)throw new AppError('请先填写日历链接，作为学校登录失效时的备用数据源');
    p.mailTo=String(data.mailTo??old.mailTo??'').trim();
    if(!email(p.mailTo))throw new AppError('请输入有效的收件邮箱');
    p.digestTime=data.digestTime||old.digestTime||'08:00';
    if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(p.digestTime))throw new AppError('日报时间格式应为 HH:mm');
    p.tiers=data.tiers||old.tiers||[48,24,12];
    if(!Array.isArray(p.tiers)||p.tiers.length<1||p.tiers.length>5||p.tiers.some(x=>!Number.isInteger(x)||x<1||x>336))throw new AppError('提醒档位应为 1–336 小时，最多五档');
    p.lookaheadDays=Number(data.lookaheadDays??old.lookaheadDays??14);
    if(!Number.isInteger(p.lookaheadDays)||p.lookaheadDays<1||p.lookaheadDays>30)throw new AppError('展望天数应为 1–30 天');
    for(const field of ['enabled','enableGrades'])
      if(data[field]!==undefined&&typeof data[field]!=='boolean')throw new AppError('提醒开关格式无效');
    p.enableGrades=data.enableGrades??old.enableGrades??false;
    if(data.enableGrades===true&&!p.schoolPassword)throw new AppError('请先保存学校登录配置，再开启成绩变化提醒');
    p.senderMode=data.senderMode||old.senderMode||'default';
    if(!['default','own'].includes(p.senderMode))throw new AppError('发件方式无效');
    if(data.smtpPassword || data.replaceSmtp === true){
      const host=String(data.smtpHost||'').trim().toLowerCase();
      if(!/^[a-z0-9.-]+$/.test(host))throw new AppError('SMTP 主机格式无效');
      const port=Number(data.smtpPort);if(![465,587].includes(port))throw new AppError('SMTP 仅支持 SSL 465 或 STARTTLS 587');
      if(!email(data.smtpUser))throw new AppError('请输入有效的 SMTP 发件账号');
      if(typeof data.smtpPassword!=='string'||!data.smtpPassword.trim()||data.smtpPassword.length>256)throw new AppError('请输入有效的 SMTP 授权码');
      await this.resolve('https://'+host);
      p.smtp={host,port,user:data.smtpUser,password:data.smtpPassword};
    }
    if(p.senderMode==='own'&&!p.smtp)throw new AppError('请先填写自己的 SMTP 配置');
    const verified=await this.store.get(uid,'bb:email');
    p.enabled=data.enabled??old.enabled??false;
    if(p.enabled&&(!verified?.verified||verified.email!==p.mailTo))throw new AppError('请先验证收件邮箱再开启提醒');
    if(p.enabled&&p.senderMode==='default'&&!await this.defaultSender())throw new AppError('默认发件服务尚未配置');
    const schoolEdited=!!data.schoolPassword||(data.sid!==undefined&&data.sid!==old.sid);
    if(schoolEdited&&p.schoolPassword)await this.checkSchool(uid,p);
    await this.store.put(uid,'bb:profile',p);
    if(!p.enabled||old.mailTo!==p.mailTo||old.senderMode!==p.senderMode||data.smtpPassword)await this.jobs('mail_cancel',uid);
    await this.jobs('enroll',uid);
    return this.profile(uid);
  }
  async reminders(uid,data) {
    const fields=Object.keys(data);
    if(!fields.length||fields.some(field=>!['enabled','enableGrades','digestTime','tiers','lookaheadDays'].includes(field)))
      throw new AppError('仅支持修改提醒设置');
    if ('digestTime' in data && (typeof data.digestTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(data.digestTime)))
      throw new AppError('日报时间格式应为 HH:mm');
    if(!await this.store.get(uid,'bb:profile'))throw new AppError('请先保存 Blackboard 绑定设置');
    return this.save(uid,data);
  }
  async checkSchool(uid,profile) {
    const p=profile||await this.store.get(uid,'bb:profile');
    if(!p?.schoolPassword||!p.sid)throw new AppError('请先填写并保存学校学号和密码');
    const result=await this.run({op:'auth-check',config:{CAMPUS_SID:p.sid,SCHOOL_PASSWORD:p.schoolPassword},session:{}},55000);
    if(!result.authenticated){
      if(!profile)await this.store.put(uid,'bb:auth-status',{verified:false,reason:result.reason||'',at:Date.now()});
      throw new AppError(schoolMessage(result.reason),400,result.reason||'BB_READ_FAILED');
    }
    await this.store.put(uid,'bb:auth-status',{verified:true,reason:'',at:Date.now()});
    await this.store.put(uid,'bb:session',result.session||{});
    const state=await this.store.get(uid,'bb:state')||{};
    state.auth={failures:0,until:''};await this.store.put(uid,'bb:state',state);
    if(!profile)await this.jobs('enroll',uid);
    return {verified:true};
  }
  async smtp(profile) {
    const sender=profile.senderMode==='own'?profile.smtp:await this.defaultSender();
    if(!sender)throw new AppError('发件服务尚未配置',503,'SMTP_NOT_CONFIGURED');
    const resolved=await this.resolve('https://'+sender.host);
    return {SMTP_HOST:sender.host,SMTP_PORT:String(sender.port),SMTP_USER:sender.user,SMTP_PASS:sender.password,
      MAIL_TO:profile.mailTo,FROM_NAME:'你科打卡助手',ADDRESS:resolved.address.address};
  }
  async verifyStart(uid, requestedEmail) {
    const p=await this.store.get(uid,'bb:profile');if(!p)throw new AppError('请先保存绑定设置');
    const recipient = requestedEmail === undefined ? p.mailTo : String(requestedEmail).trim();
    if (!email(recipient)) throw new AppError('请输入有效的收件邮箱');
    const prior=await this.store.get(uid,'bb:email-pending') || await this.store.get(uid,'bb:email');
    if(prior&&Date.now()-prior.sentAt<60000)throw new AppError('请一分钟后再获取验证码',429);
    const daily=await this.store.get(uid,'bb:verify-limit')||{};
    const day=new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'});
    if(daily.day===day&&daily.count>=5)throw new AppError('今日邮箱验证次数已用完',429);
    const code=String(randomBytes(4).readUInt32BE()%1000000).padStart(6,'0');
    const record={email:recipient,hash:sha(code),sentAt:Date.now(),expires:Date.now()+600000,attempts:0,verified:false};
    await this.store.put(uid,'bb:verify-limit',{day,count:daily.day===day?daily.count+1:1});
    await this.store.put(uid,'bb:email-pending',record);
    const result = await this.run({op:'send',smtp:await this.smtp({...p,mailTo:recipient}),mail:{subject:'验证 Blackboard 提醒收件邮箱',html:'<p>验证码：<strong>'+code+'</strong>，10 分钟内有效。</p>',plain:'验证码：'+code+'，10 分钟内有效。'}},40000);
    if (result?.accepted === false) throw new AppError('验证码邮件未被发件服务接受',502);
    return {sent:true,mailTo:recipient};
  }
  async smtpCheck(uid, sendTest = false) {
    const p=await this.store.get(uid,'bb:profile')||{senderMode:'default',mailTo:''};
    if (sendTest) {
      if (p.senderMode !== 'own' || !p.smtp) throw new AppError('请先保存自己的 SMTP 配置');
      const verification = await this.store.get(uid,'bb:email');
      if (!verification?.verified || verification.email !== p.mailTo) throw new AppError('请先验证接收邮箱');
      const result = await this.run({op:'send',smtp:await this.smtp(p),mail:{
        subject:'Blackboard 提醒测试邮件',
        plain:'这是一封测试邮件。收到此邮件说明你的 SMTP 可以向接收邮箱发信。',
        html:'<p>这是一封测试邮件。收到此邮件说明你的 SMTP 可以向接收邮箱发信。</p>',
      }},40000);
      if (result?.accepted !== true) throw new AppError('未能确认发件服务接受测试邮件',502);
      return {accepted:true,mailTo:p.mailTo};
    }
    return this.run({op:'smtp-check',smtp:await this.smtp(p)},40000);
  }
  async verifyFinish(uid,code,requestedEmail) {
    const p=await this.store.get(uid,'bb:profile');
    const pending=await this.store.get(uid,'bb:email-pending');
    const key=pending?'bb:email-pending':'bb:email';
    const record=pending || await this.store.get(uid,'bb:email');
    if(!record||record.verified||record.expires<Date.now()||record.attempts>=5||!/^\d{6}$/.test(code||''))throw new AppError('验证码无效或已过期');
    if(!p || record.email !== (requestedEmail === undefined ? p.mailTo : String(requestedEmail).trim()))
      throw new AppError('请为当前填写的邮箱获取验证码');
    record.attempts++;await this.store.put(uid,key,record);
    if(!timingSafeEqual(Buffer.from(record.hash),Buffer.from(sha(code))))throw new AppError('验证码不正确');
    if(p.mailTo!==record.email) {
      await this.store.put(uid,'bb:profile',{...p,mailTo:record.email,revision:randomBytes(16).toString('hex')});
      await this.jobs('mail_cancel',uid);
      await this.jobs('enroll',uid);
    }
    await this.store.put(uid,'bb:email',{email:record.email,verified:true});
    if(pending)await this.store.delete(uid,key);
    return {verified:true,mailTo:record.email};
  }
  async sync(uid,force=false) {
    if(!await this.store.get(uid,'bb:profile'))return {queued:false,configured:false};
    const status=await this.jobs('status',uid);
    const snapshot=await this.store.get(uid,'bb:snapshot');
    if(!force&&!status.running&&!status.queued&&snapshot?.at&&Date.now()-snapshot.at<300000)
      return {queued:false,fresh:true};
    if(!status.running&&!status.queued)await this.jobs('enroll',uid);
    // Persist first. The timer worker recovers queued work if the process is stopped.
    // No school requests are awaited by the foreground HTTP handler.
    if(!this.background&&!this.running) {
      this.background=new Promise(resolve=>setTimeout(resolve,0))
        .then(()=>this.tick(uid))
        .catch(()=>({processed:0,ok:false}))
        .finally(()=>{this.background=null;});
    }
    return {queued:true};
  }
  async tick(requestedUid='') {
    if(this.running)return {processed:0};
    this.running=true;
    try {return await this.processOne(requestedUid);} finally {this.running=false;}
  }
  async processOne(requestedUid='') {
    const started=Date.now();let nextDelay=requestedUid?300000:3600000;
    const lease=randomBytes(16).toString('hex');
    const claim=await this.jobs('claim',requestedUid,lease);
    if(!claim.uid)return {processed:0};
    const uid=claim.uid;
    try {
      const p=await this.store.get(uid,'bb:profile');if(!p)return {processed:1};
      let icsText=null;
      try {
        const source=await this.request(calendarURL(p.icsUrl),{timeout:15000,maxBytes:2*1024*1024});
        if(source.status===200){
          const text=source.bytes.toString('utf8');
          if(text.includes('BEGIN:VCALENDAR')&&text.includes('END:VCALENDAR'))icsText=text;
        }
      } catch {}
      if(icsText===null&&!p.schoolPassword)throw new AppError('Blackboard 日历访问失败，请检查订阅链接');
      const state=await this.store.get(uid,'bb:state')||{};
      const input={op:'sync',icsText,state,
        session:await this.store.get(uid,'bb:session')||{},enabled:p.enabled,digestTime:p.digestTime,
        archivedAssignmentIds:(await this.archives(uid)).map(item=>item.id),
        config:{ICS_URL:p.icsUrl,CAMPUS_SID:p.sid||'',SCHOOL_PASSWORD:p.schoolPassword||'',
          LOOKAHEAD_DAYS:String(p.lookaheadDays),TIER_HOURS:p.tiers.join(','),ENABLE_GRADES:p.enabled&&p.enableGrades?'1':'0'}};
      let result;
      try {result=await this.run(input,195000);} catch(error) {
        if(!p.schoolPassword||icsText===null)throw error;
        const failures=(state.auth?.failures||0)+1;
        state.auth={failures,until:failures>=3?new Date(Date.now()+12*3600000).toISOString():''};
        result=await this.run({...input,enabled:false,session:{},config:{...input.config,SCHOOL_PASSWORD:'',CAMPUS_SID:'',ENABLE_GRADES:'0'}});
        result.session=input.session;
        result.mailPaused=true;result.schoolReason=error.code==='BB_TIMEOUT'?'NETWORK_TIMEOUT':'BB_READ_FAILED';
        result.state=state;state.auth.reason=result.schoolReason;
      }
      const current=await this.store.get(uid,'bb:profile');
      if(!current||current.revision!==p.revision){nextDelay=300000;return {processed:1,changed:true};}
      await this.store.put(uid,'bb:snapshot',{items:result.items,degraded:result.degraded,at:Date.now(),error:'',mailPaused:!!result.mailPaused,partialMail:result.partialMail===true});
      if(p.schoolPassword) {
        const prior=await this.store.get(uid,'bb:auth-status');
        const rejected=['AUTHENTICATION_FAILED','CAS_INTERACTIVE_CHALLENGE_REQUIRED'].includes(result.schoolReason);
        await this.store.put(uid,'bb:auth-status',{verified:!result.degraded||(!rejected&&prior?.verified===true),
          reason:rejected?result.schoolReason:'',dataReason:result.schoolReason||'',at:Date.now()});
      }
      await this.store.put(uid,'bb:session',result.session);
      const fullMail=p.schoolPassword&&(!result.degraded||(result.partialMail===true&&result.mailPaused===false))||!p.schoolPassword;
      if(!fullMail)await this.jobs('mail_cancel',uid);
      for(const mail of fullMail?result.mails:[]){
        const id=sha(mail.id);
        await this.jobs('enqueue',uid,id,this.store.encrypt({...mail,recipient:p.mailTo,revision:p.revision}),mail.kind);
      }
      await this.store.put(uid,'bb:state',result.state);
      const verify=await this.store.get(uid,'bb:email');
      if(!requestedUid&&fullMail&&p.enabled&&verify?.verified&&verify.email===p.mailTo) {
        for(let i=0;i<10;i++){
          if(Date.now()-started>245000){nextDelay=300000;break;}
          const message=await this.jobs('mail_claim',uid);if(!message.id)break;
          const mail=this.store.decrypt(message.payload);
          const outcome = await this.mutate(uid,async () => {
            const latest=await this.store.get(uid,'bb:profile');
            if(!latest?.enabled||latest.revision!==mail.revision||latest.mailTo!==mail.recipient) return 'failed';
            const archivedAssignmentIds=(await this.archives(uid)).map(item=>item.id);
            try {
              const delivery=await this.run({op:'send',smtp:await this.smtp(latest),mail,archivedAssignmentIds},40000);
              return delivery?.suppressed ? 'failed' : 'accepted';
            } catch { return 'unknown'; }
          });
          await this.jobs('mail_done',uid,message.id,'',outcome);
          if(outcome==='unknown') break;
        }
      }
      const nextMailAt=Date.parse(result.nextMailAt);
      if(Number.isFinite(nextMailAt))nextDelay=Math.min(nextDelay,Math.max(60000,nextMailAt-Date.now()));
      return {processed:1,ok:true};
    } catch(error) {
      const previous=await this.store.get(uid,'bb:snapshot')||{};
      await this.store.put(uid,'bb:snapshot',{...previous,error:error instanceof AppError?error.message:'同步暂不可用，请稍后重试'});
      return {processed:1,ok:false};
    } finally {await this.jobs('finish',uid,lease,'','',Date.now()+nextDelay);}
  }
  async remove(uid) {
    await this.jobs('remove',uid);
    await this.store.deletePrefix(uid,'bb:');return {removed:true};
  }
  async authenticateScheduler(header) {
    const secret=await this.store.get(SYSTEM,'cron-secret');
    if(!secret||typeof header!=='string'||header.length!==secret.length||!timingSafeEqual(Buffer.from(header),Buffer.from(secret)))
      throw new AppError('任务鉴权失败',401,'AUTH_REQUIRED');
  }
}
