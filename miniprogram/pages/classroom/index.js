const { withTheme } = require('../../utils/theme');
const api = require('../../utils/api');
const logic = require('../../utils/classroom');
const motion = require('../../utils/motion');
const { createSpring, project } = require('../../utils/spring');
const QUESTION_TYPES = { 1: '单选题', 2: '多选题', 3: '投票', 4: '填空题', 5: '主观题' };
const QUESTION_EVENTS = new Set([
  'hello', 'problem', 'unlockproblem', 'problemon', 'probleminfo', 'extendtime',
  'problemfinished', 'closeproblem', 'problemoff',
]);
const sameData = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
const chosenOptions = (options, selected) =>
  (options || []).map(option => ({ ...option, chosen: selected.includes(option.key) }));
Page(withTheme({
  data: {
    lessonId: '',
    tab: 'questions',
    questionError: '',
    questions: [],
    events: [],
    connection: '正在连接',
    active: null,
    sheetOpen: false,
    sheetOffset: 0,
    sheetFollowing: false,
    selected: [],
    text: '',
    pics: [],
    error: '',
    busy: false,
    uploading: false,
  },
  onLoad(options) {
    this.visible = true;
    this.accountId = api.account();
    this.setData({
      lessonId: options.lessonId,
    });
    this.initialize();
  },
  onShow() {
    this.visible = true;
    if (motion.takeCheckin(this.accountId, this.data.lessonId)) this.motionCelebrate?.('checkin');
    if (this.initialized) { this.connect(); this.syncQuestions(); }
    clearInterval(this.clock);
    this.updateStatuses();
    this.clock = setInterval(() => {
      if (this.data.tab === 'questions' || this.data.active) this.updateStatuses();
    }, 1000);
    if (this.data.tab === 'events') this.flushEvents();
  },
  onHide() {
    this.visible = false;
    this.disconnect();
    clearInterval(this.clock);
    clearTimeout(this.questionTimer);
    clearTimeout(this.eventTimer);
    this.eventTimer = null;
    clearTimeout(this.sheetTimer);
    this.resetSheetGesture();
    this.setData({active:null,sheetOpen:false,sheetOffset:0,sheetFollowing:false});
  },
  onUnload() {
    this.visible = false;
    this.disconnect();
    clearInterval(this.clock);
    clearTimeout(this.questionTimer);
    clearTimeout(this.eventTimer);
    this.eventTimer = null;
    clearTimeout(this.sheetTimer);
    this.resetSheetGesture();
    this.setData({active:null,sheetOpen:false,sheetOffset:0,sheetFollowing:false});
  },
  context() {
    return { accountId: this.accountId || api.account(), lessonId: this.data.lessonId };
  },
  async initialize() {
    // Live publication and question content must not depend on PPT availability.
    this.initialized = true;
    if (this.visible) this.connect();
    await this.syncQuestions();
  },
  async syncQuestions() {
    if (!this.visible || api.account() !== this.context().accountId) return;
    if (this.questionSync) { this.questionResync = true; return this.questionSync; }
    clearTimeout(this.questionTimer);
    const context = this.context();
    const pending = (async () => {
      try {
        const result = await api.call('/rain/questions', context);
        if (!this.visible || api.account() !== context.accountId) return;
        const old = new Map(this.data.questions.map((q) => [q.id, q]));
        this.updateStatuses(result.questions.map(q => ({
          ...q,
          submitted: old.get(q.id)?.submitted || q.submitted || false,
        })), result.syncError || '');
      } catch (e) {
        if (this.visible) this.setData({ questionError: e.message || '题目同步失败' });
      }
    })();
    this.questionSync = pending;
    try { await pending; }
    finally {
      this.questionSync = null;
      const delay = this.questionResync ? 0 : 5000;
      this.questionResync = false;
      if (this.visible && (!api.canAutoRefresh || api.canAutoRefresh()))
        this.questionTimer = setTimeout(() => this.syncQuestions(), delay);
    }
  },
  async onPullDownRefresh() {
    try { await this.syncQuestions(); } finally { wx.stopPullDownRefresh(); }
  },
  updateStatuses(next = this.data.questions, error = this.data.questionError) {
    const previous = this.data.questions;
    const patch = {};
    const now = Date.now();
    const sameOrder = next.length === previous.length && next.every((q, i) => q.id === previous[i].id);
    const questions = next.map((q, i) => {
      const status = logic.status(q, now);
      if (sameOrder && q === previous[i]) {
        if (status !== q.status) patch['questions[' + i + '].status'] = status;
        return q;
      }
      const item = { ...q, status, typeLabel: QUESTION_TYPES[q.type] || '随堂题' };
      if (sameOrder) {
        const old = previous[i];
        if (!sameData({ ...item, status: old.status }, old)) patch['questions[' + i + ']'] = item;
        else if (status !== old.status) patch['questions[' + i + '].status'] = status;
      }
      return item;
    });
    if (!sameOrder) patch.questions = questions;
    if (error !== this.data.questionError) patch.questionError = error;

    const active = this.data.active;
    if (active) {
      const index = questions.findIndex(q => q.id === active.id);
      const item = questions[index];
      if (item && (!sameOrder || patch['questions[' + index + ']'])) {
        const updated = { ...item, options: chosenOptions(item.options, this.data.selected) };
        if (!sameData(updated, active)) patch.active = updated;
      } else if (item) {
        const status = logic.status(item, now);
        if (status !== active.status) patch['active.status'] = status;
      }
    }
    if (Object.keys(patch).length) this.setData(patch);
  },
  async connect() {
    if (this.socket || this.connecting || !this.visible) return;
    clearTimeout(this.reconnect);
    this.setData({ connection: '正在连接' });
    const attempt = {};
    this.connecting = attempt;
    let socket;
    try {
      socket = await api.connectLive();
    } catch (e) {
      if (this.connecting === attempt && this.visible) {
        this.setData({ connection: '连接异常' });
        api.error(this, e);
      }
      if (this.connecting === attempt) this.connecting = null;
      return;
    }
    if (this.connecting !== attempt || !this.visible) {
      socket.close();
      return;
    }
    this.connecting = null;
    this.socket = socket;
    socket.onOpen(() =>
      socket.send({
        data: JSON.stringify({ token: wx.getStorageSync('app-token'), ...this.context() }),
      }),
    );
    socket.onMessage(({ data }) => {
      if (this.socket !== socket || !this.visible) return;
      try {
        const m = JSON.parse(data);
        if (m.type === 'ready') {
          this.setData({ connection: '已连接', error: '' });
          this.retries = 0;
          this.syncQuestions();
        } else if (m.type === 'event') this.receive(m.event);
        else if (m.type === 'error') this.setData({ connection: '连接异常', error: m.message });
      } catch {
        this.setData({ error: '课堂消息无法解析' });
      }
    });
    socket.onError(() => this.setData({ connection: '网络异常' }));
    socket.onClose(() => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.setData({ connection: '已断开' });
      if (this.visible&&(!api.canAutoRefresh||api.canAutoRefresh())) {
        this.retries = (this.retries || 0) + 1;
        if (this.retries <= 8)
          this.reconnect = setTimeout(
            () => this.connect(),
            Math.min(30000, 1500 * Math.pow(1.5, this.retries)),
          );
        else this.setData({ error: '连接多次失败，请返回首页重新进入课堂' });
      }
    });
  },
  disconnect() {
    this.connecting = null;
    clearTimeout(this.reconnect);
    if (this.socket) {
      const s = this.socket;
      this.socket = null;
      s.close();
    }
  },
  receive(event) {
    const op = String(event.op || event.type || '').toLowerCase();
    const question = typeof event.problem === 'object' ? event.problem : event;
    if (QUESTION_EVENTS.has(op) || question?.dt !== undefined || question?.limit !== undefined) {
      this.updateStatuses(logic.reduceEvent(this.data, event).questions);
    }
    if (QUESTION_EVENTS.has(op)) {
      this.syncQuestions();
      if (['unlockproblem', 'problemon'].includes(op))
        wx.showToast({ title: '新习题', icon: 'none' });
    }
    if (!['heartbeat', 'hello', 'slide', 'slidenav', 'slideupdated'].includes(op)) {
      const kind = logic.classify(op),
        me =
          String(event.uid || event.user_id || event.userid || '') === api.account().split(':')[1];
      const item = {
        id: api.id(),
        kind,
        self: me,
        text: me
          ? '老师点到了你，请准备发言'
          : event.text || event.content || event.name || event.user_name || event.title || kind,
        time: new Date().toLocaleTimeString(),
      };
      this.eventLog = [item, ...(this.eventLog || this.data.events)].slice(0, 150);
      if (this.data.tab === 'events' && this.eventTimer == null) {
        this.eventTimer = setTimeout(() => this.flushEvents(), 50);
      }
      if (me) {
        wx.vibrateLong();
        wx.showToast({ title: '老师点到了你', icon: 'none' });
      }
    }
  },
  flushEvents() {
    clearTimeout(this.eventTimer);
    this.eventTimer = null;
    if (this.visible && this.eventLog && this.eventLog !== this.displayedEvents) {
      this.displayedEvents = this.eventLog;
      this.setData({ events: this.eventLog });
    }
  },
  tab(e) {
    const tab = e.currentTarget.dataset.tab;
    if (tab === this.data.tab) return;
    clearTimeout(this.eventTimer);
    this.eventTimer = null;
    if (tab === 'events' && this.eventLog) {
      this.displayedEvents = this.eventLog;
      this.setData({ tab, events: this.eventLog });
    } else {
      this.setData({ tab });
      if (tab === 'questions') this.updateStatuses();
    }
  },
  preview(e) {
    const url = e.currentTarget.dataset.url;
    if (url) wx.previewImage({ current: url, urls: this.data.active?.images || [url] });
  },
  openQuestion(e) {
    const q = this.data.questions.find((q) => q.id === e.currentTarget.dataset.id);
    if (!q || q.contentReady === false) return;
    const draft = wx.getStorageSync(logic.draftKey(api.account(), this.data.lessonId, q.id)) || {};
    this.resetSheetGesture();
    this.setData({
      active: { ...q, options: chosenOptions(q.options, draft.selected || []) },
      sheetOpen: false,
      sheetOffset: 0,
      sheetFollowing: false,
      selected: draft.selected || [],
      text: draft.text || '',
      pics: draft.pics || [],
      error: '',
    });
    clearTimeout(this.sheetTimer);
    this.sheetTimer = setTimeout(() => { if(this.visible && this.data.active) this.setData({sheetOpen:true}); }, 24);
  },
  closeQuestion() {
    if (!this.data.active?.submitted) this.saveDraft();
    this.resetSheetGesture();
    clearTimeout(this.sheetTimer);
    this.setData({ sheetOpen: false, sheetFollowing:false });
    this.sheetTimer = setTimeout(() => this.setData({ active: null, sheetOffset:0 }), this.data.reducedMotion ? 0 : 270);
  },
  resetSheetGesture() {
    this.sheetDrag = null;
    this.sheetSpring?.stop();
  },
  startSheetDrag(e) {
    const touch = e.touches?.[0];
    if (!touch || !this.data.sheetOpen || this.data.reducedMotion || this.data.busy) return;
    this.sheetSpring?.stop();
    this.sheetDrag = { start:touch.clientY, offset:this.data.sheetOffset, y:touch.clientY, time:Date.now(), velocity:0 };
    this.setData({ sheetFollowing:true });
  },
  moveSheetDrag(e) {
    const touch = e.touches?.[0], drag = this.sheetDrag;
    if (!touch || !drag) return;
    const now = Date.now(), elapsed = now - drag.time;
    if (elapsed < 16) return;
    drag.velocity = Math.max(-1000,Math.min(1000,(touch.clientY-drag.y)*1000/elapsed));
    drag.y = touch.clientY;
    drag.time = now;
    this.setData({ sheetOffset:Math.max(0,Math.min(320,drag.offset+drag.y-drag.start)) });
  },
  endSheetDrag(e) {
    const drag = this.sheetDrag;
    if (!drag) return;
    const velocity = Date.now()-drag.time < 80 ? drag.velocity : 0;
    const finger = e?.changedTouches?.[0];
    const offset = finger ? Math.max(0, Math.min(320, drag.offset + finger.clientY - drag.start)) : this.data.sheetOffset;
    if (offset >= 20 && project(offset, velocity) > 100) this.closeQuestion();
    else this.returnSheet(velocity);
  },
  cancelSheetDrag() { if (this.sheetDrag) this.returnSheet(0); },
  returnSheet(velocity) {
    this.resetSheetGesture();
    this.sheetSpring = createSpring({value:this.data.sheetOffset,onUpdate:offset=>{
      this.setData({sheetOffset:Math.max(0,offset),sheetFollowing:offset!==0});
    }});
    this.sheetSpring.to(0,Math.min(0,velocity));
  },
  select(e) {
    if (!this.data.active) return;
    const key = e.currentTarget.dataset.key,
      q = this.data.active;
    const multi = q.type === 2 || (q.type === 3 && q.multiple);
    const selected = multi
      ? this.data.selected.includes(key)
        ? this.data.selected.filter((x) => x !== key)
        : [...this.data.selected, key]
      : [key];
    if (sameData(selected, this.data.selected)) return;
    const patch = { selected };
    q.options.forEach((option, index) => {
      const chosen = selected.includes(option.key);
      if (chosen !== option.chosen) patch['active.options[' + index + '].chosen'] = chosen;
    });
    this.setData(patch);
    this.saveDraft();
  },
  text(e) {
    this.setData({ text: e.detail.value });
    this.saveDraft();
  },
  saveDraft() {
    if (this.data.active)
      wx.setStorageSync(logic.draftKey(api.account(), this.data.lessonId, this.data.active.id), {
        selected: this.data.selected,
        text: this.data.text,
        pics: this.data.pics,
        updatedAt: Date.now(),
      });
  },
  addPhotos() {
    if (this.data.uploading || this.data.pics.length >= 9) return;
    wx.chooseMedia({
      count: 9 - this.data.pics.length,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: async (r) => {
        this.setData({ uploading: true, error: '' });
        try {
          const t = await api.call('/rain/upload-token', { accountId: api.account() });
          if (!t.token) throw new Error('未取得图片上传令牌');
          for (const f of r.tempFiles) {
            const key = api.id() + '.jpg';
            const uploaded = await new Promise((resolve, reject) =>
              wx.uploadFile({
                url: 'https://upload.qiniup.com/',
                filePath: f.tempFilePath,
                name: 'file',
                formData: { token: t.token, key, fname: key },
                success: (x) => {
                  try {
                    const d = JSON.parse(x.data);
                    if (x.statusCode !== 200 || !d.key) throw new Error('图片上传失败');
                    resolve(d);
                  } catch (e) {
                    reject(e);
                  }
                },
                fail: reject,
              }),
            );
            const pic = 'https://qn-scd1.yuketang.cn/' + uploaded.key;
            this.setData({
              pics: [...this.data.pics, { pic, thumb: pic + '?imageView2/2/w/568' }],
            });
            this.saveDraft();
          }
        } catch (e) {
          api.error(this, e);
        } finally {
          this.setData({ uploading: false });
        }
      },
    });
  },
  removePhoto(e) {
    this.setData({
      pics: this.data.pics.filter((_, i) => i !== Number(e.currentTarget.dataset.index)),
    });
    this.saveDraft();
  },
  async submit() {
    const q = this.data.active;
    if (!q || q.submitted || this.data.busy || this.data.uploading) return;
    if (!q.published) {
      this.setData({ error: '老师尚未发布该题' });
      return;
    }
    if (q.closed || logic.status(q) === '已超时') {
      this.setData({ error: '该题已结束' });
      return;
    }
    const r = await new Promise((resolve) =>
      wx.showModal({
        title: '提交答案？',
        content: '将提交你手动填写或选择的答案。',
        success: resolve,
      }),
    );
    if (!r.confirm || this.data.active?.id !== q.id || this.data.busy) return;
    if (this.data.active.closed || logic.status(this.data.active) === '已超时') {
      this.setData({ error: '该题已结束' });
      return;
    }
    this.setData({ busy: true, error: '' });
    try {
      const result =
        q.type === 5
          ? { content: this.data.text, pics: this.data.pics, videos: [] }
          : q.type === 4
            ? this.data.text.split('\n')
            : this.data.selected;
      if (
        (Array.isArray(result) && !result.length) ||
        (q.type === 5 && !this.data.text && !this.data.pics.length)
      )
        throw new Error('请先填写答案');
      await api.call('/rain/answer', { ...this.context(), questionId: q.id, result });
      this.updateStatuses(this.data.questions.map(item =>
        item.id === q.id ? { ...item, submitted: true } : item,
      ));
      wx.removeStorageSync(logic.draftKey(api.account(), this.data.lessonId, q.id));
      this.motionCelebrate?.();
    } catch (e) {
      api.error(this, e);
    } finally {
      this.setData({ busy: false });
    }
  },
  noop() {},
}));
