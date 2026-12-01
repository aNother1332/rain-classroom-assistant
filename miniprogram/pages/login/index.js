const { withTheme } = require('../../utils/theme');
const api = require('../../utils/api');
Page(withTheme({
  data: {
    nodes: ['通用雨课堂', '长江雨课堂', '荷塘 Pro', '黄河雨课堂'],
    nodeKeys: ['yuketang', 'changjiang', 'pro', 'huanghe'],
    nodeIndex: 0,
    qrImage: '',
    qrContent: '',
    flow: '',
    busy: false,
    error: '',
    status: '',
  },
  onLoad() {
    this.active = true;
    this.startQr();
  },
  onShow() {
    this.active = true;
    if (this.data.flow) this.poll();
    else if (!this.data.busy) this.startQr();
  },
  onHide() {
    this.active = false;
    clearTimeout(this.timer);
  },
  onUnload() {
    this.active = false;
    clearTimeout(this.timer);
  },
  node(e) {
    this.qrGeneration=(this.qrGeneration||0)+1;clearTimeout(this.timer);
    this.setData({ nodeIndex: Number(e.detail.value), flow: '', qrImage: '', error: '',busy:false });
    this.startQr();
  },
  async startQr() {
    if(this.data.busy)return;
    clearTimeout(this.timer);this.pollFailures=0;
    const generation=this.qrGeneration=(this.qrGeneration||0)+1;
    this.setData({ busy: true, flow: '', error: '', status: '正在获取二维码' });
    try {
      const r = await api.call('/rain/qr/start', { node: this.data.nodeKeys[this.data.nodeIndex] });
      if(!this.active||generation!==this.qrGeneration)return;
      let image = r.qrImage;
      if (image.startsWith('data:image/')) {
        const root=wx.env.USER_DATA_PATH;
        const name=String(r.flow).replace(/[^a-zA-Z0-9_-]/g,'').slice(0,64);
        const path = root + '/rain-login-'+name+'.png';
        const b64 = image.slice(image.indexOf(',') + 1);
        const fs=wx.getFileSystemManager();
        try {
          for(const file of fs.readdirSync(root)) {
            if((/^rain-login-[a-zA-Z0-9_-]+\.png$/.test(file)||file==='rain-login.png')&&root+'/'+file!==this.data.qrImage)
              fs.unlinkSync(root+'/'+file);
          }
        } catch(error) { this.qrCleanupError=error.errMsg||error.message; }
        fs.writeFileSync(path, b64, 'base64');
        image = path;
      }
      this.setData({
        flow: r.flow,
        qrImage: image,
        qrContent: r.qrContent,
        status: '等待微信扫码确认',
      });
      this.poll();
    } catch (e) {
      if(!this.active||generation!==this.qrGeneration)return;
      this.setData({ qrImage: '', status: '' });
      api.error(this, e);
    } finally {
      if(generation===this.qrGeneration)this.setData({ busy: false });
    }
  },
  async poll() {
    const flow = this.data.flow;
    if (!this.active || !flow || this.pollingFlow === flow) return;
    this.pollingFlow = flow;
    try {
      const r = await api.call('/rain/qr/poll', { flow });
      if (!this.active || flow !== this.data.flow) return;
      if (r.account) {
        this.complete(r.account);
        return;
      }
      this.pollFailures=0;
      this.timer = setTimeout(() => this.poll(), 1500);
    } catch (e) {
      if (this.active&&flow===this.data.flow) {
        if(e.code==='FLOW_EXPIRED') {
          this.setData({flow:'',qrImage:'',error:'',status:'正在更新登录二维码…'});
          this.timer=setTimeout(()=>{if (this.active) this.startQr();},0);return;
        }
        if((e.code==='NETWORK_ERROR'||e.status>=500||e.status===429)&&(this.pollFailures=(this.pollFailures||0)+1)<=3) {
          this.setData({status:'正在重连…'});
          this.timer=setTimeout(()=>this.poll(),Math.min(10000,this.pollFailures*2500));return;
        }
        api.error(this, e);
        this.setData({ status: '请刷新二维码后重试' });
      }
    } finally {
      if (this.pollingFlow === flow) this.pollingFlow = '';
    }
  },
  preview() {
    if (!this.data.busy && this.data.qrImage) wx.previewImage({ urls: [this.data.qrImage] });
  },
  complete(a) {
    wx.setStorageSync('active-account', a.id);
    this.setData({ flow: '', status: '绑定成功' });
    wx.showToast({ title: '绑定成功' });
    wx.navigateBack();
  },
}));
