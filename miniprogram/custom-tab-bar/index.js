const appearance = require("../utils/theme");
Component({
  data: {
    selected: 0,
    theme: appearance.state?.().theme || "light",
    dragPosition: -1,
    tracking: false,
    settleDuration: 0,
    settleIndex: -1,
    reducedMotion: false,
    tabs: [
      { name: "课堂", icon: "classroom", path: "/pages/home/index" },
      { name: "课程", icon: "courses", path: "/pages/courses/index" },
      { name: "作业", icon: "tasks", path: "/pages/blackboard/index" },
      { name: "我的", icon: "profile", path: "/pages/settings/index" },
    ],
  },
  lifetimes: {
    attached() {
      this.unsubscribe = appearance.subscribe(({ theme, reducedMotion }) => {
        if (this.data.theme !== theme || this.data.reducedMotion !== reducedMotion) {
          this.setData({ theme, reducedMotion });
        }
      });
      this.syncCurrentPage();
    },
    detached() {
      this.unsubscribe?.();
      this.stopSettling();
    },
    ready() { this.measure(); },
  },
  pageLifetimes: {
    show() {
      this.syncCurrentPage();
      this.measure();
    },
    hide() {
      this.stopSettling();
      this.gesture = null;
      if (this.data.tracking || this.data.settleDuration) {
        this.setData({ dragPosition:-1, tracking:false, settleDuration:0, settleIndex:-1 });
      }
    },
    resize() { this.measure(); },
  },
  methods: {
    measure() {
      this.createSelectorQuery().select('.dock-track').boundingClientRect(rect => {
        if (rect?.width) this.slotWidth = rect.width / this.data.tabs.length;
      }).exec();
    },
    syncCurrentPage() {
      const page = getCurrentPages().at(-1);
      const index = this.data.tabs.findIndex(tab => tab.path === '/' + page?.route);
      if (index >= 0) this.syncSelection(index, appearance.state());
    },
    syncSelection(index, { theme, reducedMotion }) {
      if (this.data.selected === index && this.data.theme === theme &&
          this.data.reducedMotion === reducedMotion && !this.data.tracking && !this.data.settleDuration) return;
      this.stopSettling();
      this.setData({ theme, reducedMotion, selected: index, dragPosition:-1, tracking:false, settleDuration:0, settleIndex:-1 });
    },
    startDrag(e) {
      this.suppressTap = false;
      const touch = e.touches?.[0];
      if (!touch || !this.slotWidth) return;
      const settling = Boolean(this.pendingSettle);
      const from = this.presentedPosition();
      if (settling) {
        this.stopSettling();
        this.setData({ dragPosition:from, tracking:true, settleDuration:0, settleIndex:-1 });
      }
      this.gesture = { x:touch.clientX, y:touch.clientY, from, axis:null, heldSettle:settling, lastWrite:-Infinity };
    },
    moveDrag(e) {
      const touch = e.touches?.[0], gesture = this.gesture;
      if (!touch || !gesture) return;
      const dx = touch.clientX - gesture.x, dy = touch.clientY - gesture.y;
      if (!gesture.axis && Math.max(Math.abs(dx), Math.abs(dy)) >= 8) {
        gesture.axis = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y';
      }
      if (gesture.axis !== 'x') return;
      const position = this.positionFor(gesture, touch);
      gesture.position = position;
      const now = Date.now();
      if (!this.data.tracking || (now - gesture.lastWrite >= 16 && Math.abs(position - this.data.dragPosition) >= .01)) {
        gesture.lastWrite = now;
        this.setData({ dragPosition: position, tracking: true, settleDuration:0, settleIndex:-1 });
      }
    },
    positionFor(gesture, touch) {
      const position = gesture.from + (touch.clientX - gesture.x) / this.slotWidth;
      return Math.max(0, Math.min(this.data.tabs.length - 1, position));
    },
    endDrag(e) {
      const gesture = this.gesture;
      this.gesture = null;
      if (gesture?.axis !== 'x') {
        if (gesture?.heldSettle) this.openTab(this.data.selected, 150);
        return;
      }
      this.suppressTap = true;
      const touch = e.changedTouches?.[0];
      const position = touch ? this.positionFor(gesture, touch) : (gesture.position ?? this.data.dragPosition);
      this.openTab(Math.round(position), 170);
    },
    cancelDrag() {
      if (this.gesture?.axis === 'x') this.suppressTap = true;
      this.gesture = null;
      if (this.data.tracking) this.openTab(this.data.selected, 150);
    },
    select(e) {
      if (this.suppressTap) { this.suppressTap = false; return; }
      this.openTab(Number(e.currentTarget.dataset.index));
    },
    presentedPosition() {
      const motion = this.pendingSettle;
      if (!motion) return this.data.dragPosition >= 0 ? this.data.dragPosition : this.data.selected;
      const t = motion.startedAt === null ? 0 : Math.min(1, (Date.now() - motion.startedAt) / motion.duration);
      // Both the WXSS curve and this estimate are cubic ease-out.
      return motion.from + (motion.index - motion.from) * (1 - (1 - t) ** 3);
    },
    stopSettling() {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
      this.pendingSettle = null;
    },
    openTab(index, duration = 200) {
      const tab = this.data.tabs[index];
      if (!tab) return;
      const from = this.presentedPosition();
      this.stopSettling();
      if (this.data.reducedMotion || Math.abs(index - from) < .015) {
        this.finishTab(index);
        return;
      }
      const motion = { index, from, duration, startedAt:null };
      this.pendingSettle = motion;
      this.setData({ dragPosition:index, tracking:false, settleDuration:duration, settleIndex:index }, () => {
        if (this.pendingSettle !== motion) return;
        motion.startedAt = Date.now();
        this.settleTimer = setTimeout(() => {
          if (this.pendingSettle === motion) this.finishTab(index);
        }, duration + 16);
      });
    },
    finishTab(index) {
      this.stopSettling();
      const previous = this.data.selected;
      this.setData({ selected:index, dragPosition:-1, tracking:false, settleDuration:0, settleIndex:-1 });
      if (index === previous) return;
      const navigation = {};
      this.navigation = navigation;
      wx.switchTab({ url:this.data.tabs[index].path, fail:() => {
        if (this.navigation === navigation && this.data.selected === index && !this.pendingSettle) {
          this.setData({ selected:previous });
        }
      } });
    },
  },
});
