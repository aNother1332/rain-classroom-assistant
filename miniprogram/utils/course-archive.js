// Presentation preference scoped to the selected Rain account; never alters course data.
function createCourseArchive(storage) {
  const key = accountId => 'course-archive:' + accountId;
  function ids(accountId) {
    if (!accountId) return [];
    const value = storage.getStorageSync(key(accountId));
    return Array.isArray(value) ? [...new Set(value.filter(id => typeof id === 'string'))] : [];
  }
  function set(accountId, courseId, hidden) {
    if (!accountId || !courseId) return;
    const selected = new Set(ids(accountId));
    if (hidden) selected.add(courseId); else selected.delete(courseId);
    storage.setStorageSync(key(accountId), [...selected]);
  }
  return { ids, set };
}
module.exports = { createCourseArchive };
