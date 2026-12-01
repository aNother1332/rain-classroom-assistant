import {randomUUID} from 'node:crypto';
import Faye from 'faye';
import {AppError} from '../errors.js';

const ENDPOINT='https://www.teachermate.com.cn/faye';
const officialHost=host=>/^v\d{1,3}\.teachermate\.cn$/.test(host)||host==='www.teachermate.com.cn';
// These URLs come only from the official channel for an already verified activity.
export function validateSignLink(input){
  if(typeof input!=='string'||input.length>12000)throw new AppError('官方签到链接暂不兼容',502,'QR_LINK_FORMAT');
  let url;try{url=new URL(input);}catch{throw new AppError('官方签到链接格式无效',502,'QR_LINK_FORMAT');}
  if(url.protocol!=='https:'||url.username||url.password||url.port)throw new AppError('官方签到链接暂不兼容',502,'QR_LINK_FORMAT');
  let callback=url;
  if(url.hostname==='open.weixin.qq.com'&&url.pathname==='/connect/oauth2/authorize'){
    if(url.searchParams.get('appid')!=='wxa153455f3ef1d9f9'||url.searchParams.get('response_type')!=='code')throw new AppError('官方授权链接不匹配',502,'QR_LINK_FORMAT');
    try{callback=new URL(url.searchParams.get('redirect_uri'));}catch{throw new AppError('官方授权回调无效',502,'QR_LINK_FORMAT');}
  }
  if(!['https:','http:'].includes(callback.protocol)||callback.username||callback.password||callback.port||!officialHost(callback.hostname)||callback.pathname!=='/api/v1/wechat/r'||callback.searchParams.get('m')!=='s_qr_sign'||!callback.searchParams.get('extra')||callback.searchParams.get('isTeacher')==='1')
    throw new AppError('未取得学生签到链接',502,'QR_LINK_FORMAT');
  return url.href;
}

async function subscribe(channel,receive){
  const client=new Faye.Client(ENDPOINT,{timeout:20,retry:3}),subscription=client.subscribe(channel,receive);
  let timer;
  try{await Promise.race([Promise.resolve(subscription),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('subscription timeout')),12000);})]);
    return ()=>{subscription.cancel();client.disconnect();};
  }catch(error){subscription.cancel();client.disconnect();throw error;}finally{clearTimeout(timer);}
}

export class TeachermateSignLinks {
  constructor(commit,{subscribe:connect=subscribe,ttlMs=300000,freshMs=30000,foregroundMs=60000,backgroundMs=120000}={}){
    this.commit=commit;this.connect=connect;this.ttlMs=ttlMs;this.freshMs=freshMs;this.foregroundMs=foregroundMs;this.backgroundMs=backgroundMs;this.tasks=new Map();
  }
  current(task){return this.tasks.get(task.uid)===task&&Date.now()<task.expiresAt&&Date.now()<task.leaseUntil;}
  release(task){clearTimeout(task.timer);task.stop?.();task.stop=null;}
  schedule(task){clearTimeout(task.timer);task.timer=setTimeout(()=>{if(this.tasks.get(task.uid)===task){this.release(task);this.tasks.delete(task.uid);}},Math.max(1,Math.min(task.expiresAt,task.leaseUntil)-Date.now()));task.timer.unref?.();}
  async start(uid,details){
    const old=this.tasks.get(uid);
    if(old&&this.current(old)&&old.revision===details.revision&&old.activityId===details.activityId&&old.courseId===details.courseId){old.leaseUntil=Date.now()+this.foregroundMs;this.schedule(old);return this.public(old);}
    if(old){this.release(old);this.tasks.delete(uid);}
    if(this.tasks.size>=32)throw new AppError('签到连接较多，请稍后重试',429);
    const now=Date.now(),task={...details,uid,id:randomUUID(),state:'waiting',url:'',linkAt:0,expiresAt:now+this.ttlMs,leaseUntil:now+this.foregroundMs};
    this.tasks.set(uid,task);this.schedule(task);
    try{const stop=await this.connect('/attendance/'+task.courseId+'/'+task.activityId+'/qr',event=>this.receive(task,event));
      if(!this.current(task)){stop();throw new AppError('签到连接已过期',410,'QR_WATCH_EXPIRED');}if(task.state==='success')stop();else task.stop=stop;return this.public(task);
    }catch{this.release(task);if(this.tasks.get(uid)===task)this.tasks.delete(uid);throw new AppError('暂时无法连接官方签到通道，请重试',502,'QR_CHANNEL_UNAVAILABLE');}
  }
  async receive(task,data){
    if(!this.current(task)||['success','confirming'].includes(task.state)||!data||typeof data!=='object')return;
    if(data.qrUrl){
      try{task.url=validateSignLink(data.qrUrl);task.linkAt=Date.now();task.state='ready';task.error='';}
      catch(error){task.url='';task.state='incompatible';task.error=error.message;}return;
    }
    const number=data.student?.studentNumber,rank=Number(data.student?.rank);
    if(Number(data.type)!==3||!Number.isInteger(rank)||rank<1||[1,'1',true].includes(data.student?.isOutOfBound))return;
    // Never accept another student's broadcast, a name match, or an empty identity.
    if((typeof number!=='string'&&typeof number!=='number')||!task.studentNumbers.includes(String(number).trim()))return;
    task.state='confirming';task.url='';
    try{await this.commit(task,()=>this.current(task));if(this.current(task)){task.state='success';task.confirmedAt=Date.now();this.release(task);task.leaseUntil=task.expiresAt;this.schedule(task);}}
    catch{if(this.current(task)){task.state='unconfirmed';task.error='结果未能保存，请在官方页面核对';}}
  }
  owned(uid,id){const task=this.tasks.get(uid);if(!task||task.id!==id||!this.current(task)){if(task&&task.id===id){this.release(task);this.tasks.delete(uid);}throw new AppError('签到连接已过期，请重新获取',410,'QR_WATCH_EXPIRED');}return task;}
  public(task){return {id:task.id,activityId:task.activityId,courseId:task.courseId,title:task.title,state:task.state==='ready'&&Date.now()-task.linkAt>this.freshMs?'stale':task.state,
    linkUpdatedAt:task.linkAt,expiresAt:task.expiresAt,error:task.error||'',confirmedAt:task.confirmedAt||0};}
  poll(uid,id){const task=this.owned(uid,id);if(task.state!=='success'){task.leaseUntil=Date.now()+this.foregroundMs;this.schedule(task);}return this.public(task);}
  latest(uid,id){const task=this.owned(uid,id);if(task.state!=='ready'||!task.url||Date.now()-task.linkAt>this.freshMs)throw new AppError('等待官方更新签到链接，请稍后再试',409,'QR_LINK_WAITING');return {...this.public(task),url:task.url};}
  leave(uid,id){const task=this.tasks.get(uid);if(task?.id===id&&this.current(task)&&task.state!=='success'){task.leaseUntil=Date.now()+this.backgroundMs;this.schedule(task);}return {ok:true};}
  cancel(uid,id){const task=this.tasks.get(uid);if(task?.id===id){this.release(task);this.tasks.delete(uid);}return {ok:true};}
  close(){for(const task of this.tasks.values())this.release(task);this.tasks.clear();}
}
