const { createSpring, project, rubberband } = require('../../utils/spring');
Component({
  properties: { courseId: String, actionLabel: {type:String,value:'收起'}, open: Boolean, reducedMotion:Boolean },
  data: {offset:0,dragging:false},
  observers: {
    open(value) { if (!this.gesture) this.settle(value?-78:0); },
    reducedMotion() { this.stopSpring(); if (!this.gesture) this.settle(this.data.open?-78:0); },
  },
  lifetimes: { detached() { this.stopSpring(); this.gesture=null; } },
  pageLifetimes: {
    hide() { this.hidden=true;this.stopSpring();this.gesture=null;this.setData({offset:this.data.open?-78:0,dragging:false}); },
    show() { this.hidden=false; },
  },
  methods: {
    stopSpring() { this.spring?.stop(); },
    settle(target, velocity) {
      if (this.data.reducedMotion || this.hidden) {
        this.stopSpring();this.setData({offset:target,dragging:false});return;
      }
      if (this.data.offset === target && !this.spring?.running && !velocity) {
        if (this.data.dragging) this.setData({dragging:false});
        return;
      }
      if (!this.spring) this.spring=createSpring({value:this.data.offset,onUpdate:offset=>this.setData({offset})});
      if (!this.spring.running && Math.abs(this.spring.value-this.data.offset)>.01) this.spring.jump(this.data.offset);
      this.setData({dragging:false});this.spring.to(target,velocity);
    },
    start(event) {
      const p=event.touches?.[0];if(!p)return;
      this.stopSpring();
      this.gesture={x:p.clientX,y:p.clientY,offset:this.data.offset,axis:null,at:0,
        lastX:p.clientX,lastAt:Date.now(),velocity:0};
    },
    move(event) {
      const p=event.touches?.[0],g=this.gesture;if(!p||!g)return;
      const dx=p.clientX-g.x,dy=p.clientY-g.y;
      if(!g.axis&&Math.max(Math.abs(dx),Math.abs(dy))>8)g.axis=Math.abs(dx)>Math.abs(dy)*1.2?'x':'y';
      const now=Date.now();
      if(g.axis!=='x'||now-g.at<16)return;
      const dt=now-g.lastAt;
      if(dt>0)g.velocity=Math.max(-1500,Math.min(1500,(p.clientX-g.lastX)/dt*1000));
      g.lastX=p.clientX;g.lastAt=now;g.at=now;
      const offset=rubberband(g.offset+dx);
      this.spring?.jump(offset);this.setData({dragging:true,offset});
    },
    end(event) {
      const g=this.gesture;if(!g)return;
      const p=event.changedTouches?.[0];
      const offset=g.axis==='x'&&p?Math.max(-78,Math.min(0,g.offset+p.clientX-g.x)):this.data.offset;
      this.gesture=null;
      if (g.axis!=='x') { this.settle(this.data.open?-78:0);return; }
      const elapsed = Date.now() - g.lastAt;
      const releaseDelta = p ? p.clientX - g.lastX : 0;
      let velocity = elapsed < 80 ? g.velocity : 0;
      if (elapsed > 0 && elapsed < 80 && releaseDelta) {
        velocity = Math.max(-1500, Math.min(1500, releaseDelta / elapsed * 1000));
      }
      const open = project(offset, velocity) < -39;
      if (p) {
        const position = rubberband(g.offset + p.clientX - g.x);
        this.spring?.jump(position);
        this.setData({ offset:position });
      }
      this.settle(open ? -78 : 0, velocity);
      this.triggerEvent('reveal',{courseId:open?this.data.courseId:''});
    },
    cancel() { this.gesture=null;this.settle(this.data.open?-78:0); },
    close() { this.settle(0);this.triggerEvent('reveal',{courseId:''}); },
    action() { this.triggerEvent('action',{courseId:this.data.courseId}); },
  },
});
