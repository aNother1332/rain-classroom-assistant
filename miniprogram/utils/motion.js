// Local visual events only: no network, storage or answer mutations.
const listeners = new Set();
let pendingCheckin;
function celebrate(kind) {
  for (const listener of listeners) {
    try { listener(kind); } catch { /* Visual failure must not change a confirmed business result. */ }
  }
}
function stageCheckin(accountId, lessonId) {
  pendingCheckin = { accountId, lessonId:String(lessonId), expires:Date.now()+5000 };
}
function takeCheckin(accountId, lessonId) {
  const result = pendingCheckin;
  if (!result || result.expires < Date.now()) { pendingCheckin = null; return false; }
  if (result.accountId !== accountId || result.lessonId !== String(lessonId)) return false;
  pendingCheckin = null;
  return true;
}
function subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }
module.exports = { celebrate, subscribe, stageCheckin, takeCheckin };
