Component({
  properties: { theme: {type:String,value:'dark'}, reducedMotion: Boolean },
  data: { lessons: [], error: "", busyId: "" },
  lifetimes: {
    attached() { this.subscribe(); },
    detached() { this.unsubscribe?.(); },
  },
  pageLifetimes: {
    show() { this.subscribe(); },
    hide() {
      this.unsubscribe?.();
      this.unsubscribe = null;
    },
  },
  methods: {
    subscribe() {
      if (this.unsubscribe) return;
      const monitor = getApp().rain;
      if (!monitor) return;
      this.unsubscribe = monitor.subscribe(state => {
        const lessons = state.mode === 'notify'
          ? state.lessons.filter(item => !item.checked && !item.officialJoined)
          : [];
        const visible = lessons.map(({ id, title }) => ({ id, title }));
        const signature = JSON.stringify(visible);
        if (signature === this.lessonSignature) return;
        this.lessonSignature = signature;
        this.setData({ lessons: visible });
      });
    },
    async sign(e) {
      if (this.data.busyId) return;
      const id = e.currentTarget.dataset.id;
      this.setData({ busyId: id, error: "" });
      try {
        await getApp().rain.sign(id);
      } catch (error) {
        this.setData({ error: error.message });
      } finally {
        this.setData({ busyId: "" });
      }
    },
  },
});
