// Compatibility for the old project's cached launch path and previously shared links.
Page({
  onLoad() {
    wx.switchTab({ url: '/pages/home/index' });
  },
});
