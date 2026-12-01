import {TeachermateSignLinks} from './platforms/teachermate-sign-links.js';
import {randomUUID} from 'node:crypto';
import {AppError} from './errors.js';
import {Teachermate} from './platforms/teachermate.js';

export const PLATFORM_NAMES={teachermate:'微助教'};
const LABELS={normal:'普通签到',location:'定位签到',qr:'二维码签到',official:'需官方验证'};
export class Platforms {
  constructor(store,{request,adapters,signLinkDependencies}={}) {
    this.store=store;this.adapters=adapters||{teachermate:new Teachermate(request)};this.chains=new Map();this.signLinks=new TeachermateSignLinks((task,current)=>this.recordQrSign(task,current),signLinkDependencies);
  }
  name(platform){if(!Object.hasOwn(PLATFORM_NAMES,platform))throw new AppError('平台不存在',404);return 'platform:'+platform;}
  async locked(uid,platform,fn) {
    const key=uid+':'+this.name(platform),prior=this.chains.get(key)||Promise.resolve();
    const pending=prior.catch(()=>{}).then(fn);this.chains.set(key,pending);
    try{return await pending;}finally{if(this.chains.get(key)===pending)this.chains.delete(key);}
  }
  async load(uid,platform) {const value=await this.store.get(uid,this.name(platform));if(!value)throw new AppError('请先绑定该平台账号',400,'PLATFORM_UNBOUND');return value;}
  async put(uid,platform,value){await this.store.put(uid,this.name(platform),value);}
  public(platform,value) {
    if(!value)return {platform,title:PLATFORM_NAMES[platform],bound:false,courses:[],activities:[],history:[]};
    const records=new Map((value.history||[]).map(record=>[record.courseId+':'+record.activityId,record]));
    return {platform,title:PLATFORM_NAMES[platform],bound:true,identity:{id:value.identity.id,name:value.identity.name},revision:value.revision,
      courses:value.courses||[],coursesObservedOnly:value.coursesSource!=='official',coursesUpdatedAt:value.coursesAt||0,needsLogin:!!value.needsLogin,lastError:value.lastError||'',
      activities:(value.activities||[]).map(activity=>{const result=records.get(activity.courseId+':'+activity.id);return {...activity,
        kindLabel:LABELS[activity.kind]||LABELS.official,state:result?.state||'',result:result?.message||''};}),
      updatedAt:value.activitiesAt||value.coursesAt||0,
      history:(value.history||[]).slice(-80).reverse().map(record=>({...record}))};
  }
  async status(uid,platform){return this.public(platform,await this.store.get(uid,this.name(platform)));}
  async bind(uid,platform,data) {
    return this.locked(uid,platform,async()=>{
      const bound=await this.adapters[platform].bind(data);
      const value={...bound,revision:randomUUID(),history:[],coursesAt:Date.now(),activitiesAt:bound.activities?Date.now():0,needsLogin:false,lastError:''};
      await this.put(uid,platform,value);
      const watch=this.signLinks.tasks.get(uid);
      if(watch)this.signLinks.cancel(uid,watch.id);
      return this.public(platform,value);
    });
  }
  async refresh(uid,platform,force=false) {
    return this.locked(uid,platform,async()=>{
      const value=await this.load(uid,platform);
      if(!force&&!value.needsLogin&&value.coursesSource==='official'&&Date.now()-value.coursesAt<300000)return this.public(platform,value);
      try {
        Object.assign(value,await this.adapters[platform].refresh(value),{coursesAt:Date.now(),needsLogin:false,lastError:''});
        await this.put(uid,platform,value);return this.public(platform,value);
      }catch(error){await this.failedRead(uid,platform,value,error);throw error;}
    });
  }
  async failedRead(uid,platform,value,error) {
    value.lastError=error instanceof AppError?error.message:'平台读取失败';
    if(error.code==='PLATFORM_AUTH')value.needsLogin=true;
    await this.put(uid,platform,value);
  }
  async readActivities(uid,platform,value) {
    try {
      Object.assign(value,await this.adapters[platform].activities(value),{activitiesAt:Date.now(),needsLogin:false,lastError:''});
      await this.put(uid,platform,value);
    }catch(error){await this.failedRead(uid,platform,value,error);throw error;}
  }
  async activities(uid,platform,courseId,force=false) {
    return this.locked(uid,platform,async()=>{
      const value=await this.load(uid,platform);
      if(!force&&!value.needsLogin&&Date.now()-value.activitiesAt<10000)return this.public(platform,value);
      await this.readActivities(uid,platform,value);return this.public(platform,value);
    });
  }
  async checkin(uid,platform,data) {
    return this.locked(uid,platform,async()=>{
      const value=await this.load(uid,platform);
      await this.readActivities(uid,platform,value);
      const activity=value.activities.find(item=>item.id===String(data.activityId)&&(!data.courseId||item.courseId===String(data.courseId)));
      if(!activity)throw new AppError('签到已关闭或不属于当前课程',404,'SIGN_NOT_ACTIVE');
      const prior=(value.history||[]).find(item=>item.activityId===activity.id&&item.courseId===activity.courseId);
      if(prior?.state==='success')return {state:'success',message:'已签到',status:this.public(platform,value)};
      if(['sending','unknown'].includes(prior?.state))throw new AppError('上次提交结果待确认，请先在官方页面核对',409,'SIGN_UNKNOWN');
      let attempted=false;
      const record=(state,message)=>{
        value.history=(value.history||[]).filter(item=>item.activityId!==activity.id||item.courseId!==activity.courseId);
        value.history.push({activityId:activity.id,courseId:activity.courseId,title:activity.title,state,message,at:Date.now()});
        value.history=value.history.slice(-2000);
      };
      try {
        const result=await this.adapters[platform].sign(value,null,activity,{location:data.location},async()=>{
          if(attempted)throw new AppError('重复提交已阻止',409);
          attempted=true;record('sending','提交中');await this.put(uid,platform,value);
        });
        if(!attempted)throw new AppError('平台没有执行签到提交',502);
        if(!['success','failed','unknown'].includes(result.state))throw new AppError('平台未返回明确签到结果',502);
        if(result.session)value.session=result.session;
        record(result.state,result.message);await this.put(uid,platform,value);
        return {state:result.state,message:result.message,status:this.public(platform,value)};
      }catch(error){
        if(attempted){record('unknown','提交结果待确认，请在官方页面核对');await this.put(uid,platform,value);}
        throw error;
      }
    });
  }
  requireSignLinks(platform){if(platform!=='teachermate')throw new AppError('该平台不支持此签到链接入口',400);}
  async startSignLink(uid,platform,data){
    this.requireSignLinks(platform);
    return this.locked(uid,platform,async()=>{
      const value=await this.load(uid,platform);await this.readActivities(uid,platform,value);
      const activity=value.activities.find(item=>item.id===String(data.activityId)&&(!data.courseId||item.courseId===String(data.courseId)));
      if(!activity)throw new AppError('本次签到已关闭或不属于当前账号',404,'SIGN_NOT_ACTIVE');
      if(activity.kind!=='qr')throw new AppError('本次活动不支持二维码链接签到',400,'OFFICIAL_REQUIRED');
      if((value.history||[]).some(r=>r.activityId===activity.id&&r.courseId===activity.courseId&&r.state==='success'))throw new AppError('本次签到已由官方确认完成',409,'SIGN_ALREADY_CONFIRMED');
      const studentNumbers=await this.adapters.teachermate.qrIdentity(value);
      return this.signLinks.start(uid,{revision:value.revision,identityId:value.identity.id,activityId:activity.id,courseId:activity.courseId,title:activity.title,studentNumbers});
    });
  }
  async pollSignLink(uid,platform,id){
    this.requireSignLinks(platform);const task=this.signLinks.owned(uid,id),value=await this.load(uid,platform);
    if(value.revision!==task.revision){this.signLinks.cancel(uid,id);throw new AppError('账号已更新，请重新获取签到链接',410,'QR_WATCH_EXPIRED');}
    const result=this.signLinks.poll(uid,id);return {...result,...(result.state==='success'?{status:this.public(platform,value)}:{})};
  }
  async copySignLink(uid,platform,id){
    this.requireSignLinks(platform);
    return this.locked(uid,platform,async()=>{
      const task=this.signLinks.owned(uid,id),value=await this.load(uid,platform);
      if(value.revision!==task.revision)throw new AppError('账号已更新，请重新获取签到链接',410,'QR_WATCH_EXPIRED');
      await this.readActivities(uid,platform,value);
      if(!value.activities.some(a=>a.id===task.activityId&&a.courseId===task.courseId&&a.kind==='qr')){this.signLinks.cancel(uid,id);throw new AppError('本次签到已关闭',404,'SIGN_NOT_ACTIVE');}
      return this.signLinks.latest(uid,id);
    });
  }
  async recordQrSign(task,current){
    return this.locked(task.uid,'teachermate',async()=>{
      const value=await this.load(task.uid,'teachermate');
      if(!current()||value.revision!==task.revision||value.identity.id!==task.identityId)throw new AppError('签到任务已失效',410);
      value.history=(value.history||[]).filter(r=>r.activityId!==task.activityId||r.courseId!==task.courseId);
      value.history.push({activityId:task.activityId,courseId:task.courseId,title:task.title,state:'success',message:'官方已确认签到',source:'official-qr',at:Date.now()});
      value.history=value.history.slice(-2000);await this.put(task.uid,'teachermate',value);
    });
  }
  async remove(uid,platform){if(platform==='teachermate'){const t=this.signLinks.tasks.get(uid);if(t)this.signLinks.cancel(uid,t.id);}return this.locked(uid,platform,async()=>{await this.store.delete(uid,this.name(platform));return this.public(platform,null);});}
}
