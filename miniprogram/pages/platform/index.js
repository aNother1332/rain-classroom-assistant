const {withTheme}=require('../../utils/theme');
const api=require('../../utils/api');
Page(withTheme({
  data:{platform:'teachermate',title:'微助教',bound:false,identity:null,courses:[],courseChoices:[],allActivities:[],activities:[],history:[],coursesObservedOnly:false,coursesUpdatedLabel:'',selectedCourseId:'',courseIndex:0,
    tab:'signs',officialLink:'',autoNormal:false,
    signWatch:null,signWatchError:'',signWatchBusy:false,loading:false,busy:false,signingId:'',error:'',activityError:'',message:'',needsLogin:false,bindingForm:false,showHistory:false,updatedLabel:''},
  async onShow(){
    this.visible=true;this.epoch=(this.epoch||0)+1;this.autoWatchKey='';
    await this.refresh(false);
    if(this.visible&&!this.data.signWatch)this.resumeSignWatch();
  },
  onHide(){
    clearTimeout(this.signWatchTimer);this.signWatchFlight=null;
    if(this.data.signWatch?.id)this.call('sign-link/leave',{id:this.data.signWatch.id}).catch(()=>{});
    this.visible=false;this.epoch++;this.refreshFlight=null;this.signing=false;clearTimeout(this.pollTimer);
    this.setData({officialLink:'',busy:false,loading:false,signingId:'',signWatchBusy:false});
  },
  onUnload(){this.onHide();},
  valid(run){return this.visible&&this.epoch===run;},
  call(path,data={}){return api.call('/platform/'+path,{platform:'teachermate',...data});},
  applyStatus(status){
    if(status.revision!==this.revision){
      this.revision=status.revision;this.autoAttempted=new Set();
      this.setData({autoNormal:status.bound&&wx.getStorageSync('platform-auto:'+this.data.platform+':'+status.identity.id)===true});
    }
    const courses=(status.courses||[]).map(course=>({...course,periodLabel:[course.startYear?course.startYear+'年':'',course.term||''].filter(Boolean).join(' · ')}));
    const selected=courses.some(c=>c.id===this.data.selectedCourseId)?this.data.selectedCourseId:'';
    const choices=[{id:'',title:'全部课程'},...courses];
    const states={success:'已签到',failed:'未成功',sending:'提交中',unknown:'待确认'};
    const allActivities=(status.activities||[]).map(item=>({...item,stateLabel:states[item.state]||'',requiresOfficial:['photo','official'].includes(item.kind)}));
    this.setData({bound:status.bound,identity:status.identity||null,courses,selectedCourseId:selected,courseChoices:choices,
      courseIndex:Math.max(0,choices.findIndex(c=>c.id===selected)),needsLogin:!!status.needsLogin,
      coursesObservedOnly:!!status.coursesObservedOnly,coursesUpdatedLabel:status.coursesUpdatedAt?new Date(status.coursesUpdatedAt).toLocaleTimeString():'',
      allActivities,activities:selected?allActivities.filter(item=>item.courseId===selected):allActivities,
      history:(status.history||[]).map(item=>({...item,stateLabel:states[item.state]||item.state,timeLabel:new Date(item.at).toLocaleString()})),
      updatedLabel:status.updatedAt?new Date(status.updatedAt).toLocaleTimeString():'',
      ...(!status.bound?{tab:'account',bindingForm:true}:{}),
    });
  },
  schedule(){
    clearTimeout(this.pollTimer);
    if(!this.visible||!this.data.bound||this.data.needsLogin||api.canAutoRefresh&&!api.canAutoRefresh())return;
    this.pollTimer=setTimeout(()=>this.refresh(false),15000);
  },
  async refresh(force=false){
    if(!this.visible||this.refreshFlight||this.data.busy||this.signing)return;
    const run=this.epoch,flight={};let stage='account';this.refreshFlight=flight;clearTimeout(this.pollTimer);this.setData({loading:true,...(!this.data.bindingForm?{error:''}:{})});
    try{
      let status=await this.call('status');if(!this.valid(run))return;this.applyStatus(status);
      if(status.bound){
        stage='courses';status=await this.call('refresh',{force});if(!this.valid(run))return;this.applyStatus(status);
        if(this.data.tab==='signs'||this.data.autoNormal){
          stage='activities';status=await this.call('activities',{courseId:this.data.selectedCourseId,force});
          if(!this.valid(run))return;this.applyStatus(status);this.setData({activityError:''});
          this.maybeWatchQr();
        }
      }
    }catch(error){if(this.valid(run)){if(error.code==='PLATFORM_AUTH')this.setData({needsLogin:true});if(stage==='activities'&&error.code!=='PLATFORM_AUTH')this.setData({activityError:error.code==='PLATFORM_EMPTY'?this.data.title+'活动接口暂未返回数据':error.message||'活动读取失败',activities:[]});else api.error(this,error);}}
    finally{
      if(this.refreshFlight===flight)this.refreshFlight=null;
      if(this.valid(run)){this.setData({loading:false});if(!this.data.activityError)await this.autoSign(run);this.schedule();}
    }
  },
  async autoSign(run){
    if(!this.autoAttempted)this.autoAttempted=new Set();
    for(const activity of this.data.allActivities){
      if(!this.valid(run)||!this.data.autoNormal)return;
      if(activity.kind!=='normal'||activity.requiresLocation||activity.state||this.autoAttempted.has(activity.id))continue;
      this.autoAttempted.add(activity.id);await this.submitActivity(activity,true);
    }
  },
  async onPullDownRefresh(){if(api.resumeRequests)api.resumeRequests();try{await this.refresh(true);}finally{wx.stopPullDownRefresh();}},
  changeTab(e){this.setData({tab:e.currentTarget.dataset.tab,error:'',message:''});if(['signs','courses'].includes(this.data.tab)&&this.data.bound)this.refresh(false);},
  field(e){this.setData({[e.currentTarget.dataset.field]:e.detail.value,error:''});},
  chooseCourse(e){
    if(this.signing)return;
    const index=Number(e.detail.value),course=this.data.courseChoices[index];if(!course)return;
    this.selectCourse(course.id,index);
  },
  selectCourse(id,index){
    if(this.signing)return;
    this.epoch++;this.refreshFlight=null;clearTimeout(this.pollTimer);
    this.setData({selectedCourseId:id,courseIndex:index,activities:this.data.allActivities.filter(item=>!id||item.courseId===id),activityError:'',tab:'signs'});
    this.refresh(false);
  },
  chooseCourseCard(e){
    const id=e.currentTarget.dataset.id,index=this.data.courseChoices.findIndex(c=>c.id===id);
    if(index>=0)this.selectCourse(id,index);
  },
  toggleHistory(){this.setData({showHistory:!this.data.showHistory});},
  editBinding(){this.setData({bindingForm:true,error:''});},
  changeAuto(e){
    const value=!!e.detail.value;this.setData({autoNormal:value});
    if(this.data.identity)wx.setStorageSync('platform-auto:'+this.data.platform+':'+this.data.identity.id,value);
    if(value)this.autoSign(this.epoch);
  },
  readClipboard(){return new Promise((resolve,reject)=>wx.getClipboardData({success:result=>resolve(result.data||''),fail:reject}));},
  async bindPlatform(){
    if(this.data.busy||this.clipboardFlight)return;
    if(!this.data.officialLink.trim()){
      this.clipboardFlight=true;
      try{const value=await this.readClipboard();if(!this.visible)return;this.setData({officialLink:value.trim(),error:''});}
      catch{if(this.visible)this.setData({error:'未读取到链接，请手动粘贴'});return;}
      finally{this.clipboardFlight=false;}
    }
    return this.bind();
  },
  async bind(){
    if(this.data.busy||this.signing)return;
    if(!this.data.officialLink.trim()){this.setData({error:'请先粘贴微助教学生页面链接'});return;}
    let succeeded=false;
    this.epoch++;this.refreshFlight=null;const run=this.epoch;clearTimeout(this.pollTimer);this.setData({busy:true,error:'',message:''});
    try{
      const d=this.data;
      const payload={officialLink:d.officialLink.trim()};
      const status=await this.call('bind',payload);if(!this.valid(run))return;
      this.stopSignWatch();this.applyStatus(status);succeeded=true;this.setData({officialLink:'',bindingForm:false,tab:'signs',message:'已绑定'});
    }catch(error){if(this.valid(run)){this.setData({bindingForm:true});api.error(this,error);}}
    finally{if(this.valid(run)){this.setData({busy:false});if(succeeded)this.refresh(false);else this.schedule();}}
  },
  async remove(){
    const answer=await new Promise(resolve=>wx.showModal({title:'解除'+this.data.title+'绑定？',content:'删除该平台的登录会话和签到记录。',success:resolve}));
    if(!answer.confirm)return;
    this.stopSignWatch();this.epoch++;this.refreshFlight=null;const run=this.epoch;clearTimeout(this.pollTimer);this.setData({busy:true,error:''});
    try{const status=await this.call('remove');if(this.valid(run)){this.applyStatus(status);this.setData({autoNormal:false,activities:[],history:[]});}}
    catch(error){if(this.valid(run))api.error(this,error);}
    finally{if(this.valid(run))this.setData({busy:false});}
  },
  watchStorageKey(){return this.data.identity?'tm-sign-watch:'+this.data.identity.id:'';},
  saveSignWatch(value){const key=this.watchStorageKey();if(key)wx.setStorageSync(key,{id:value.id,activityId:value.activityId,courseId:value.courseId,expiresAt:value.expiresAt});},
  forgetSignWatch(){const key=this.watchStorageKey();if(key)wx.removeStorageSync?.(key);},
  applySignWatch(value){
    const labels={waiting:'已连接，等待微助教发送链接',stale:'链接已过期，正在等候更新',incompatible:'收到链接，格式暂不兼容',ready:'签到链接已更新',confirming:'正在保存官方结果',success:'官方已确认签到',unconfirmed:'结果待确认',expired:'签到连接已过期'};
    const firstSuccess=value.state==='success'&&this.data.signWatch?.state!=='success';
    this.setData({signWatch:{id:value.id,activityId:value.activityId,courseId:value.courseId,title:value.title||this.data.signWatch?.title||'二维码签到',state:value.state,label:labels[value.state]||'等待官方结果',canCopy:value.state==='ready',expiresAt:value.expiresAt},signWatchError:value.error||''});
    this.saveSignWatch(value);if(value.status)this.applyStatus(value.status);if(firstSuccess)this.motionCelebrate?.('checkin');
  },
  resumeSignWatch(){
    const key=this.watchStorageKey(),saved=key?wx.getStorageSync(key):null;
    if(!saved?.id||saved.expiresAt<=Date.now()){if(saved)this.forgetSignWatch();return;}
    if(!this.data.signWatch||this.data.signWatch.id!==saved.id)this.applySignWatch({...saved,state:'waiting'});
    this.pollSignWatch();
    return true;
  },
  maybeWatchQr(){
    if(!this.visible||this.data.tab!=='signs'||this.data.needsLogin||this.data.signWatchBusy)return;
    const watch=this.data.signWatch;
    const terminal=watch&&['expired','success','unconfirmed'].includes(watch.state);
    if(watch&&!terminal){
      this.pollSignWatch();
      return;
    }
    if(!watch&&this.resumeSignWatch())return;
    const activity=this.data.activities.find(item=>item.kind==='qr'&&!item.state&&
      !(watch?.activityId===item.id&&watch?.courseId===item.courseId));
    if(!activity)return;
    const key=activity.courseId+':'+activity.id;
    if(this.autoWatchKey===key)return;
    this.autoWatchKey=key;
    this.startSignWatch(activity);
  },
  async startSignWatch(activity){
    if(!this.visible||this.data.signWatchBusy)return;
    const run=this.epoch;clearTimeout(this.signWatchTimer);this.signWatchFlight=null;this.setData({signWatchBusy:true,signWatchError:'',error:''});
    try{const value=await this.call('sign-link/start',{activityId:activity.id,courseId:activity.courseId});if(!this.valid(run)){this.call('sign-link/leave',{id:value.id}).catch(()=>{});return;}this.applySignWatch(value);this.pollSignWatch();}
    catch(error){if(this.valid(run))api.error(this,error);}
    finally{if(this.valid(run))this.setData({signWatchBusy:false});}
  },
  async pollSignWatch(){
    const id=this.data.signWatch?.id;if(!this.visible||!id||this.signWatchFlight||['success','expired','unconfirmed'].includes(this.data.signWatch.state))return;
    const run=this.epoch,flight={};this.signWatchFlight=flight;clearTimeout(this.signWatchTimer);
    try{const value=await this.call('sign-link/poll',{id});if(this.valid(run)&&this.data.signWatch?.id===id)this.applySignWatch(value);}
    catch(error){if(this.valid(run)&&this.data.signWatch?.id===id){this.setData({signWatchError:error.message});if(error.code==='QR_WATCH_EXPIRED'){this.forgetSignWatch();this.setData({signWatch:{...this.data.signWatch,state:'expired',label:'签到连接已过期',canCopy:false}});}}}
    finally{if(this.signWatchFlight===flight)this.signWatchFlight=null;if(this.valid(run)&&this.data.signWatch?.id===id&&!['success','expired','unconfirmed'].includes(this.data.signWatch.state))this.signWatchTimer=setTimeout(()=>this.pollSignWatch(),5000);}
  },
  async copySignWatch(){
    const id=this.data.signWatch?.id;if(!id||this.data.signWatchBusy)return;
    const run=this.epoch;this.setData({signWatchBusy:true,signWatchError:''});
    try{
      const value=await this.call('sign-link/copy',{id});if(!this.valid(run)||this.data.signWatch?.id!==id)return;
      await new Promise((resolve,reject)=>wx.setClipboardData({data:value.url,success:resolve,fail:reject}));
      if(this.valid(run))this.setData({message:'已复制，请在微信中打开链接'});
    }catch(error){if(this.valid(run))this.setData({signWatchError:error.message||'未能复制签到链接'});}
    finally{if(this.valid(run))this.setData({signWatchBusy:false});}
  },
  stopSignWatch(){const id=this.data.signWatch?.id;clearTimeout(this.signWatchTimer);this.signWatchFlight=null;this.forgetSignWatch();this.setData({signWatch:null,signWatchError:'',signWatchBusy:false});if(id)this.call('sign-link/stop',{id}).catch(()=>{});},
  async sign(e){const activity=this.data.activities.find(a=>a.id===e.currentTarget.dataset.id);if(activity)await this.submitActivity(activity,false);},
  async submitActivity(activity,automatic){
    if(activity.kind==='qr'){if(!automatic)await this.startSignWatch(activity);return;}
    if(this.signing||!this.visible||automatic&&!this.data.autoNormal)return;
    const run=this.epoch,flight={};this.signing=flight;clearTimeout(this.pollTimer);this.setData({signingId:activity.id,error:'',message:''});
    try{
      if(activity.requiresOfficial)throw new Error('本次签到需要在官方客户端完成验证');
      const proof={};
      if(activity.kind==='location'||activity.requiresLocation){
        const point=await new Promise((resolve,reject)=>wx.getLocation({type:'wgs84',success:resolve,fail:reject}));
        proof.location={latitude:point.latitude,longitude:point.longitude};
      }
      if(!this.valid(run)||automatic&&!this.data.autoNormal)return;
      const result=await this.call('checkin',{courseId:activity.courseId,activityId:activity.id,...proof});
      if(!this.valid(run))return;
      this.applyStatus(result.status);this.setData({message:result.state==='success'?result.message:'',error:result.state!=='success'?result.message:''});
      if(result.state==='success')this.motionCelebrate?.('checkin');
    }catch(error){
      if(this.valid(run)&&!/cancel/i.test(error?.errMsg||''))api.error(this,error?.errMsg?new Error(/getLocation/.test(error.errMsg)?'未获得当前位置，请授权后重试':'操作未完成，请重试'):error);
    }
    finally{if(this.signing===flight)this.signing=false;if(this.valid(run)){this.setData({signingId:''});this.schedule();}}
  },
}));
