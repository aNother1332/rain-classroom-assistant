const { withTheme } = require('../../utils/theme');
const api = require('../../utils/api');
const reminderFields = {
  digestTime: { key: 'digestTime', parse: value => value },
  tierText: { key: 'tiers', parse: value => value.split(/[,，\s]+/).filter(Boolean).map(Number) },
  lookaheadDays: { key: 'lookaheadDays', parse: Number },
};
Page(withTheme({
  data: {
    tab: 'assignments', tabMotion:false, syncing: false, syncQueued:false, statusUnavailable:false, refreshing: false, busy: false, switching: false, error: '', message: '', items: [], history: [],
    archivedItems: [], archivesOpen: false, swipeAssignmentId: '', leavingAssignmentId: '',
    configured: false, hasCalendar: false, hasSchoolLogin: false, defaultSenderAvailable: false,
    enabled: false, verifiedEmail: false, degraded: true, syncError: '', lastSyncLabel: '尚未同步',
    icsUrl: '', sid: '', schoolPassword: '', mailTo: '', code: '', schoolVerified: false, schoolMessage: '', mailPaused: false,
    editingEmail: false, emailDraft: '', codeTarget: '', editingSmtp: false, smtpComplete: false,
    checkingMail: false,
    digestTime: '08:00', tierText: '48,24,12', lookaheadDays: 14, enableGrades: false,
    senderMode: 'default', hasOwnSmtp: false, smtpHost: 'smtp.qq.com', smtpPort: '465', smtpUser: '', smtpPassword: '',
    smtpProviders: ['QQ 邮箱','163 邮箱','Gmail','Outlook / Microsoft 365','其他 SMTP'], providerIndex: 0,
  },
  onShow() {
    this.visible = true;
    const app = typeof getApp === 'function' ? getApp() : null;
    if (app?.globalData?.openBlackboardBinding) {
      delete app.globalData.openBlackboardBinding;
      this.setData({tab:'binding',tabMotion:false});
    }
    this.refresh(false);
  },
  onHide() { this.visible=false;clearTimeout(this.poll);this.finishAssignmentExit?.();this.setData({swipeAssignmentId:'',tabMotion:false}); },
  onUnload() { this.visible=false;clearTimeout(this.poll);this.finishAssignmentExit?.(); },
  async onPullDownRefresh() {
    if(api.resumeRequests)api.resumeRequests();
    try {await this.refresh(true);} finally {wx.stopPullDownRefresh();}
  },
  async load(reset=false) {
    const archiveRevision = this.archiveRevision;
    const status=await api.call('/bb/status');
    const labels={pending:'等待发送',sending:'正在发送',accepted:'发件服务已接受',unknown:'投递结果待确认',failed:'已取消或失败'};
    const values={
      configured:status.configured,hasCalendar:status.hasCalendar,hasSchoolLogin:status.hasSchoolLogin,
      defaultSenderAvailable:status.defaultSenderAvailable,verifiedEmail:status.verifiedEmail,
      degraded:status.degraded,mailPartial:!!status.mailPartial,syncError:status.syncError,schoolVerified:status.schoolVerified,
      schoolMessage:status.schoolMessage,mailPaused:status.mailPaused,syncing:!!status.syncing,syncQueued:!!status.syncQueued,statusUnavailable:false,
      lastSyncLabel:status.lastSync?new Date(status.lastSync).toLocaleString():'尚未同步',
      ...(!this.finishAssignmentExit ? this.assignmentLists(status.items,archiveRevision===this.archiveRevision ? status.archivedAssignments || [] : this.archivedAssignments) : {}),
      history:status.history.map(item=>({...item,stateLabel:labels[item.state]||item.state,
        timeLabel:new Date(item.created).toLocaleString(),kindLabel:{escalate:'截止提醒',digest:'每日汇总',grades:'成绩变化',combined:'合并提醒'}[item.kind]||item.kind})),
    };
    if(!this.loaded||reset) {
      this.savedReminders = { digestTime: status.digestTime, tierText: status.tiers.join(','), lookaheadDays: status.lookaheadDays };
      this.rememberSender(status);
      Object.assign(values, this.savedReminders, this.savedSender, {mailTo:status.mailTo,sid:status.sid,enabled:status.enabled,
        enableGrades:status.enableGrades,icsUrl:'',schoolPassword:'',smtpPassword:'',smtpComplete:false,
        editingSmtp:false,editingEmail:false,emailDraft:status.mailTo,code:'',codeTarget:'',
        providerIndex:this.providerIndex(status.smtpHost)});
    }
    this.loaded = true;
    this.updateView(values);
    return status;
  },
  updateView(values) {
    const patch = {};
    for (const [key, value] of Object.entries(values)) {
      const previous = this.data[key];
      if (previous === value) continue;
      if (Array.isArray(value) && JSON.stringify(previous) === JSON.stringify(value)) continue;
      patch[key] = value;
    }
    if (Object.keys(patch).length) this.setData(patch);
  },
  async refresh(force=false) {
    if(this.refreshing)return this.refreshing;
    clearTimeout(this.poll);this.pollCount=0;
    this.setData({refreshing:true,error:'',message:''});
    this.refreshing=(async()=>{
      try {
        const status=await this.load();
        if(status.configured) {
          const result=await api.call('/bb/sync',{force});
          if(result.queued)this.setData({syncQueued:!this.data.syncing});
        }
      } catch(error) {this.setData({statusUnavailable:true});api.error(this,error);}
      finally {this.setData({refreshing:false,message:''});this.refreshing=null;this.schedulePoll();}
    })();
    return this.refreshing;
  },
  schedulePoll() {
    clearTimeout(this.poll);
    if(api.canAutoRefresh&&!api.canAutoRefresh())return;
    if(!this.visible||(!this.data.syncing&&!this.data.syncQueued&&!this.data.statusUnavailable))return;
    this.pollCount=(this.pollCount||0)+1;
    // Poll briefly, then back off; leaving the page stops all polling.
    if(this.pollCount>24)return;
    this.poll=setTimeout(async()=>{
      try {
        const progress=await api.call('/bb/progress');
        if(progress.syncing||progress.syncQueued)this.updateView({...progress,statusUnavailable:false,error:''});
        else {await this.load();this.setData({error:''});}
      }
      catch(error) {this.setData({statusUnavailable:true});api.error(this,error);}
      this.schedulePoll();
    },this.pollCount<4?10000:20000);
  },
  tab(e) {
    const tab = e.currentTarget.dataset.tab;
    if (tab === this.data.tab) return;
    this.setData({ tab, tabMotion:true, error:'', message:'', swipeAssignmentId:'' });
  },
  assignmentLists(items, archives = []) {
    this.assignmentItems = items;
    this.archivedAssignments = archives;
    const active = new Map(items.map(item => [item.id,item]));
    const archivedIds = new Set(archives.map(item => item.id));
    const format = item => ({...item,dueLabel:new Date(item.due).toLocaleString(),
      submittedLabel:item.submitted===true?'已提交':item.submitted===false?'未提交':'提交状态未知'});
    const now = Date.now();
    const visible = items.filter(item => !archivedIds.has(item.id)).map(item => {
      const due = item.due ? new Date(item.due).getTime() : NaN;
      const rank = item.submitted === true ? 2 : due < now ? 1 : 0;
      const order = Number.isFinite(due) ? (rank === 1 ? -due : due) : Infinity;
      return { item, rank, order };
    }).sort((a,b) => a.rank - b.rank || a.order - b.order)
      .map(({ item }) => item);
    return {items:visible.map(format),
      archivedItems:archives.map(item=>format(active.get(item.id)||item))};
  },
  toggleArchives() { this.setData({archivesOpen:!this.data.archivesOpen,swipeAssignmentId:''}); },
  revealAssignment(e) { this.setData({swipeAssignmentId:e.detail.courseId}); },
  archiveAssignment(e) { return this.changeAssignmentArchive(e.detail.courseId,true); },
  restoreAssignment(e) { return this.changeAssignmentArchive(e.detail.courseId,false); },
  async changeAssignmentArchive(assignmentId, archived) {
    if (this.archivePending) return;
    this.archivePending = true;
    this.setData({swipeAssignmentId:'',error:'',message:''});
    try {
      if (archived) {
        const confirmed = await new Promise(resolve => wx.showModal({
          title:'收起这项作业？', content:'收起后将暂停这项作业的邮件提醒。你可以在「已收起作业」中恢复。',
          confirmText:'收起', success: result => resolve(result.confirm), fail:()=>resolve(false),
        }));
        if (!confirmed) return;
      }
      const result = await api.call('/bb/assignments/archive',{assignmentId,archived});
      this.archiveRevision = (this.archiveRevision || 0) + 1;
      if (archived && this.visible && this.data.tab==='assignments' && !this.data.reducedMotion) {
        this.setData({leavingAssignmentId:assignmentId});
        await new Promise(resolve => {
          const timer = setTimeout(() => this.finishAssignmentExit?.(),230);
          this.finishAssignmentExit = () => {clearTimeout(timer);this.finishAssignmentExit=null;resolve();};
        });
      }
      this.setData({...this.assignmentLists(this.assignmentItems || [],result.archivedAssignments),
        leavingAssignmentId:'',
        message:archived?'作业已收起，邮件提醒已暂停':'作业已恢复'});
    } catch (error) { api.error(this,error); }
    finally { this.archivePending = false; }
  },
  field(e) {
    const field = e.currentTarget.dataset.field;
    const patch = { [field]: e.detail.value };
    if (field === 'emailDraft' && e.detail.value.trim() !== this.data.codeTarget) Object.assign(patch, {code:'',codeTarget:''});
    if (['smtpHost','smtpPort','smtpUser','smtpPassword'].includes(field)) patch.smtpComplete=this.completeSmtp({...this.data,...patch});
    this.setData(patch);
  },
  async toggle(e) {
    const field=e.currentTarget.dataset.field;
    if(!['enabled','enableGrades'].includes(field)) {
      this.setData({[field]:e.detail.value});return;
    }
    const previous=this.data[field];
    // Native switches move before change is delivered; restore until the server confirms.
    this.setData({[field]:previous});
    if(this.data.busy||this.data.switching)return;
    if(!this.data.configured){this.setData({error:'请先保存 Blackboard 绑定设置'});return;}
    this.setData({busy:true,switching:true,error:'',message:''});
    try {
      const result=await api.call('/bb/reminders',{[field]:!!e.detail.value});
      this.setData({enabled:result.enabled,enableGrades:result.enableGrades,
        message:field==='enabled'
          ? (result.enabled?'邮件提醒已开启':'邮件提醒已关闭')
          : (result.enableGrades?(result.enabled?'成绩提醒已开启':'成绩设置已保存 · 邮件提醒未开启'):'成绩提醒已关闭')});
    } catch(error) {this.setData({[field]:previous});api.error(this,error);}
    finally {this.setData({busy:false,switching:false});}
  },
  time(e) { return this.saveReminder('digestTime', e.detail.value); },
  blurReminder(e) { return this.saveReminder(e.currentTarget.dataset.field, e.detail.value); },
  saveReminder(field, value) {
    const spec = reminderFields[field];
    if (!spec || !this.data.configured) return;
    this.setData({[field]:value});
    const pending = (this.reminderSave || Promise.resolve()).then(async () => {
      const saved = this.savedReminders || (this.savedReminders = {});
      if (String(saved[field]) === String(value)) return;
      try {
        const result = await api.call('/bb/reminders', {[spec.key]:spec.parse(value)});
        const confirmed = field === 'tierText' ? result.tiers.join(',') : result[spec.key];
        saved[field] = confirmed;
        if (this.data[field] === value) this.setData({[field]:confirmed,message:'提醒设置已保存',error:''});
      } catch (error) {
        if (this.data[field] === value) api.error(this,error);
      }
    });
    this.reminderSave = pending;
    return pending;
  },
  rememberSender(status) {
    this.savedSender = {
      senderMode: status.senderMode || 'default', hasOwnSmtp: !!status.hasOwnSmtp,
      smtpHost: status.smtpHost || '', smtpPort: String(status.smtpPort || 465), smtpUser: status.smtpUser || '',
    };
  },
  completeSmtp(d) {
    return /^[a-z0-9.-]+$/i.test(d.smtpHost.trim()) && ['465','587'].includes(String(d.smtpPort)) &&
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.smtpUser.trim()) && !!d.smtpPassword.trim();
  },
  providerIndex(host) {
    const index = ['smtp.qq.com','smtp.163.com','smtp.gmail.com','smtp.office365.com'].indexOf(host);
    return index < 0 ? 4 : index;
  },
  async sender(e) {
    if (this.data.busy || !this.data.configured) return;
    if (e.detail.value && !this.data.hasOwnSmtp) {
      this.setData({senderMode:'own',editingSmtp:true,error:'',message:''});
      return;
    }
    const mode = e.detail.value ? 'own' : 'default';
    if (mode === this.savedSender?.senderMode) { this.cancelSmtp();return; }
    await this.saveSender({senderMode:mode});
  },
  provider(e) {
    const i=Number(e.detail.value), hosts=['smtp.qq.com','smtp.163.com','smtp.gmail.com','smtp.office365.com',''];
    const patch = {providerIndex:i,smtpHost:hosts[i],smtpPort:i===3?'587':'465'};
    this.setData({...patch,smtpComplete:this.completeSmtp({...this.data,...patch})});
  },
  editSmtp() { this.setData({editingSmtp:true,smtpPassword:'',smtpComplete:false,error:'',message:''}); },
  cancelSmtp() {
    this.setData({...this.savedSender,providerIndex:this.providerIndex(this.savedSender?.smtpHost),editingSmtp:false,smtpPassword:'',smtpComplete:false,error:'',message:''});
  },
  async saveSmtp() {
    const d = this.data;
    if (!this.completeSmtp(d)) { this.setData({error:'请完整填写 SMTP 主机、端口、发件账号和授权码'});return; }
    return this.saveSender({senderMode:'own',replaceSmtp:true,smtpHost:d.smtpHost.trim(),smtpPort:Number(d.smtpPort),smtpUser:d.smtpUser.trim(),smtpPassword:d.smtpPassword});
  },
  async saveSender(patch) {
    if (this.data.busy) return;
    this.setData({busy:true,error:'',message:''});
    try {
      const status = await api.call('/bb/save',patch);
      this.rememberSender(status);
      this.cancelSmtp();
      this.setData({message:'发件方式已保存'});
    } catch(error) {
      if (!patch.replaceSmtp) this.setData({senderMode:this.savedSender?.senderMode || 'default'});
      api.error(this,error);
    } finally {this.setData({busy:false});}
  },
  async save() {
    if(this.data.busy)return;
    this.setData({ busy:true,error:'',message:'' });
    try {
      const d=this.data;
      const patch = {icsUrl:d.icsUrl,sid:d.sid,schoolPassword:d.schoolPassword};
      if (!d.configured) patch.mailTo = d.mailTo;
      await api.call('/bb/save', patch);
      await this.load(true);await this.refresh(true);
      this.setData({message:'绑定设置已保存'});
    } catch(e) { api.error(this,e); }
    finally { this.setData({ busy:false }); }
  },
  editEmail() { this.setData({editingEmail:true,emailDraft:this.data.mailTo,code:'',codeTarget:'',error:'',message:''}); },
  cancelEmail() { this.setData({editingEmail:false,emailDraft:this.data.mailTo,code:'',codeTarget:'',error:'',message:''}); },
  async verify() {
    if(this.data.busy)return;
    this.setData({busy:true,error:'',message:''});
    try {
      const result = await api.call('/bb/verify/send',{mailTo:this.data.emailDraft.trim()});
      this.setData({emailDraft:result.mailTo,codeTarget:result.mailTo,code:'',message:'验证码已发送 · 10 分钟内有效'});
    }
    catch(e){api.error(this,e);}finally{this.setData({busy:false});}
  },
  async confirm() {
    if (this.data.busy || !this.data.codeTarget || this.data.code.length !== 6) return;
    this.setData({busy:true,error:'',message:''});
    try {
      const result = await api.call('/bb/verify/confirm',{code:this.data.code,mailTo:this.data.codeTarget});
      this.setData({verifiedEmail:true,mailTo:result.mailTo,emailDraft:result.mailTo,editingEmail:false,code:'',codeTarget:'',message:'邮箱已验证'});
    }
    catch(e){api.error(this,e);}finally{this.setData({busy:false});}
  },
  async checkMail() {
    if(this.data.busy)return;
    const sendTest = this.data.senderMode === 'own';
    if (sendTest && (this.data.editingSmtp || !this.data.hasOwnSmtp || !this.data.verifiedEmail)) return;
    this.setData({busy:true,checkingMail:true,error:'',message:''});
    try {
      const result = await api.call('/bb/smtp/check',{sendTest});
      if (sendTest) {
        if (!result.accepted) throw new Error('未能确认发件服务接受测试邮件');
        this.setData({message:'发件服务已接受测试邮件'});
        wx.showModal({title:'请查收测试邮件',content:'发件服务器已接受发往 '+result.mailTo+' 的测试信。请检查收件箱和垃圾邮件。',showCancel:false,confirmText:'知道了'});
      } else this.setData({message:'发件连接正常'});
    }
    catch(e){api.error(this,e);}finally{this.setData({busy:false,checkingMail:false});}
  },
  async checkSchool() {
    if(this.data.busy)return;
    this.setData({busy:true,error:'',message:'验证中…'});
    try {await api.call('/bb/school/verify');await this.refresh(true);}
    catch(e){this.setData({schoolVerified:false,message:''});api.error(this,e);}
    finally{this.setData({busy:false});}
  },
  async remove() {
    const answer=await new Promise(resolve=>wx.showModal({title:'解除 Blackboard 绑定？',content:'将删除本人的日历、学校登录、邮箱配置、缓存作业和邮件记录，并停止后续提醒。',success:resolve}));
    if(!answer.confirm)return;
    this.setData({busy:true,error:''});
    try {await api.call('/bb/remove');this.setData({sid:'',mailTo:'',schoolPassword:'',smtpUser:'',smtpPassword:'',icsUrl:'',message:'已解除绑定'});await this.load(true);}
    catch(e){api.error(this,e);}finally{this.setData({busy:false});}
  },
}));
