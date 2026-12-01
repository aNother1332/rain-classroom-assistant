const { withTheme } = require('../../utils/theme');
const api = require('../../utils/api');

const MODES = [
  {id:'full',label:'全程检测'},
  {id:'edges',label:'开课与下课前后 10 分钟'},
  {id:'off',label:'不检测'},
];
const NOTICE = {wechat:'微信已受理',unknown:'发送结果待确认',unsubscribed:'微信授权已用完',rejected:'微信拒绝发送',unavailable:'微信通知暂不可用',sending:'正在发送'};
function shift(day,n) {
  return new Date(Date.parse(day+'T12:00:00+08:00')+n*86400000).toISOString().slice(0,10);
}
function label(day) {return day.slice(5).replace('-','/');}

Page(withTheme({
  data:{
    modes:MODES, rows:[], days:[], weekLabel:'', week:'', today:'',
    hasSchoolLogin:false, hasSchedule:false, tested:false, configured:false, templateId:'', wechatAvailable:0,
    editing:false, accountId:'', ready:false, wechatLimit:4, previousGrid:null, weekMotion:'', gestureReset:0, unbinding:false, quotaFeedback:'', quotaFailed:false,
    accounts:[], accountIndex:0, error:'', message:'', warning:'', loading:false,
    refreshing:false, active:null, saving:false, notifying:false, lastNoticeLabel:'',
  },
  onShow() { this.visible=true; this.load(); },
  onHide() {
    this.visible=false;
    clearTimeout(this.refreshTimer);
    clearTimeout(this.weekMotionTimer);
    this.setData({previousGrid:null,weekMotion:'',gestureReset:this.data.gestureReset+1});
  },
  onUnload() { this.onHide(); },
  async load(refresh=false,targetWeek=this.data.week) {
    clearTimeout(this.refreshTimer);
    const generation=this.generation=(this.generation||0)+1;
    this.setData({loading:true,error:''});
    try {
      const value=await api.call(refresh?'/watch/refresh':'/watch/week',{week:targetWeek});
      if(!this.visible||generation!==this.generation)return;
      const accounts=value.accounts.map(a=>({...a,label:a.profile?.name||'雨课堂账号'}));
      const selected=this.data.editing?this.data.accounts[this.data.accountIndex]?.id:null;
      const preferred=selected||value.accountId||api.account();
      const accountIndex=Math.max(0,accounts.findIndex(a=>a.id===preferred));
      const days=value.days.slice(0,5).map(day=>({...day,shortDate:label(day.date)}));
      const rows=value.rows.map(row=>({...row,cells:row.cells.slice(0,days.length).map(cell=>({...cell,title:cell.courses.join(' / ')}))}));
      const weekMotion=this.data.week&&value.start&&value.start!==this.data.week&&!this.data.reducedMotion
        ?(value.start>this.data.week?'next':'previous'):'';
      const previousGrid=weekMotion?{rows:this.data.rows,days:this.data.days,today:this.data.today}:null;
      clearTimeout(this.weekMotionTimer);
      this.setData({...value, days, rows, accounts, accountIndex, previousGrid, weekMotion,gestureReset:this.data.gestureReset+1,
        ready:true, week:value.start||this.data.week,
        weekLabel:days.length?days[0].shortDate+' – '+days[days.length-1].shortDate:'',
        lastNoticeLabel:value.lastNotice?NOTICE[value.lastNotice.state]||'':''},()=>{
        if(weekMotion&&this.visible&&generation===this.generation){
          this.weekMotionTimer=setTimeout(()=>this.setData({previousGrid:null,weekMotion:''}),210);
        }
      });
      if(value.refreshing)this.refreshTimer=setTimeout(()=>this.load(),3500);
    } catch(e){
      if(this.visible&&generation===this.generation){this.setData({gestureReset:this.data.gestureReset+1});api.error(this,e);}
    }
    finally {if(this.visible&&generation===this.generation)this.setData({loading:false});}
  },
  refreshSchedule() {this.load(true);},
  async onPullDownRefresh() {try{await this.load(true);}finally{wx.stopPullDownRefresh();}},
  week(e) { this.changeWeek(Number(e.currentTarget.dataset.days)); },
  changeWeek(amount) {
    const {week,today,loading,hasPrevious,hasNext}=this.data;
    if(!week||this.data.previousGrid||loading||(amount<0&&!hasPrevious)||(amount>0&&!hasNext))return false;
    const next=amount?shift(week,amount):today;
    if(next===week)return false;
    this.load(false,next);
    return true;
  },
  commitWeekSwipe({amount}) { this.changeWeek(amount); },
  linkSchool() {
    const globals=getApp().globalData;
    globals.openBlackboardBinding=true;
    wx.switchTab({url:'/pages/blackboard/index',fail:()=>{delete globals.openBlackboardBinding;}});
  },
  bindingRain() { wx.navigateTo({url:'/pages/login/index'}); },
  chooseAccount(e) {this.setData({accountIndex:Number(e.detail.value),message:'',error:''});},
  editSetup() {this.setData({editing:true,message:'',error:''});},
  cancelSetup() {
    const index=this.data.accounts.findIndex(account=>account.id===this.data.accountId);
    this.setData({editing:false,accountIndex:Math.max(0,index),message:'',error:''});
  },
  unbindAccount() {
    if(this.data.unbinding||this.data.notifying||!this.data.accountId)return;
    const accountId=this.data.accountId;
    wx.showModal({
      title:'解除检测账号绑定？',
      content:'将暂停所有课堂检测。重新绑定后可继续使用已保存的课程设置。',
      confirmText:'解除绑定',
      confirmColor:'#c9342d',
      success:async result=>{
        if(!result.confirm||this.data.unbinding)return;
        this.setData({unbinding:true,error:'',message:''});
        try {
          await api.call('/watch/unbind',{accountId});
          this.setData({editing:false,accountId:'',tested:false,configured:false});
          await this.load();
        } catch(error){api.error(this,error);}
        finally{this.setData({unbinding:false});}
      },
    });
  },
  openCell({day,block}) {
    if(this.data.loading||this.data.previousGrid)return;
    const cell=this.data.rows[Number(block)]?.cells.find(x=>x.day===day);
    if(!cell?.editable)return;
    this.setData({active:{day,block:Number(block),mode:cell.mode,title:cell.courses.join(' / ')||'第 '+(Number(block)+1)+' 大节',
      dateLabel:label(day)+' · '+this.data.rows[Number(block)].start+'–'+this.data.rows[Number(block)].end}});
  },
  close() {if(!this.data.saving)this.setData({active:null});},
  noop() {},
  async chooseMode(e) {
    if(this.data.saving||!this.data.active)return;
    const mode=e.currentTarget.dataset.mode;
    const {day,block}=this.data.active;
    this.setData({saving:true,error:''});
    try {
      await api.call('/watch/mode',{mode,day,block});
      this.setData({active:null});
      await this.load();
    } catch(e) {this.setData({active:null});api.error(this,e);}
    finally {this.setData({saving:false});}
  },
  requestWechat(e) {
    const tmplId=this.data.templateId;
    const test=e.currentTarget.dataset.test===true||e.currentTarget.dataset.test==='true';
    const quota=e.currentTarget.dataset.quota===true||e.currentTarget.dataset.quota==='true';
    const accountId=this.data.accounts[this.data.accountIndex]?.id;
    if(!tmplId||!accountId||(this.data.notifying||this.data.unbinding)||(quota&&this.data.wechatAvailable>=this.data.wechatLimit))return;
    const feedback=(message,failed=false)=>this.setData(quota
      ?{quotaFeedback:message,quotaFailed:failed}
      :{[failed?'error':'message']:message});
    this.setData({notifying:true,message:'',error:'',quotaFeedback:'',quotaFailed:false});
    wx.requestSubscribeMessage({
      tmplIds:[tmplId],
      success:async result=>{
        try {
          if(!['accept','acceptWithAudio'].includes(result[tmplId])){
            feedback('微信通知未获授权，请允许后重试。',true);
            return;
          }
          const response=await api.call(test?'/watch/test':'/watch/consent',test?{accountId}:{});
          if(quota){
            this.setData({wechatAvailable:response.available});
            feedback('已添加，当前剩余 '+response.available+' 次。');
            return;
          }
          this.setData({editing:false});
          await this.load();
          this.setData({message:test?'测试通知已发送。再允许一次即可开始接收开课提醒。':'已允许一条开课提醒。'});
        }catch(e){if(quota)feedback(e.message||'暂时无法添加通知，请稍后再试。',true);else api.error(this,e);}
        finally{this.setData({notifying:false});}
      },
      fail:()=>{
        this.setData({notifying:false});
        feedback('微信订阅授权暂不可用，请稍后再试。',true);
      },
    });
  },
}));
