function questionId(e) {
  const p = Object.assign({}, e, typeof e.problem === 'object' ? e.problem : {});
  return String(p.prob || p.problemid || p.problemId || p.id || '').replace(/^prob-/, '');
}
function classify(op) {
  if (/callroll|callpaused|randompick/.test(op)) return '点名';
  if (/unlockproblem|problemon/.test(op)) return '发题';
  if (/extendtime/.test(op)) return '延时';
  if (/rush|quickanswer/.test(op)) return '抢答';
  if (/redpack|bonus/.test(op)) return '奖励';
  if (op === 'danmu') return '弹幕';
  return '课堂动态';
}
function status(q, now = Date.now()) {
  if (q.submitted) return '已提交';
  if (!q.published) return '未发布';
  if (q.closed) return '已收题';
  const dt = Number(q.dt),
    start = dt < 1e10 ? dt * 1000 : dt;
  if (start && q.limit) {
    const seconds = Math.max(0, Math.ceil((start + q.limit * 1000 - now) / 1000));
    return seconds ? '作答中 · ' + seconds + '秒' : '已超时';
  }
  return '作答中';
}
function draftKey(account, lesson, qid) {
  return 'draft:' + account + ':' + lesson + ':' + qid;
}
function reduceEvent(state, event) {
  const op = String(event.op || event.type || '').toLowerCase();
  const next = Object.assign({}, state);
  const id = questionId(event);
  const p = Object.assign({}, event, typeof event.problem === 'object' ? event.problem : {});
  next.questions = (state.questions || []).map((q) => {
    if (q.id !== id) return q;
    const n = Object.assign({}, q);
    if (['unlockproblem', 'problemon'].includes(op)) {
      n.published = true;
      n.closed = false;
    }
    if (p.dt !== undefined) n.dt = p.dt;
    if (p.limit !== undefined) n.limit = Number(p.limit);
    if (op === 'extendtime') n.limit = Number(n.limit || 0) + Number(p.extend || 30);
    if (['closeproblem', 'problemoff', 'problemfinished'].includes(op)) n.closed = true;
    return n;
  });
  const pres = event.presentation || event.presentationid;
  if (pres) next.activePresentation = String(typeof pres === 'object' ? pres.id : pres);
  if (event.si !== undefined || event.page !== undefined)
    next.teacherPage = Number(event.si ?? event.page);
  else if (event.slideindex !== undefined || event.slideIndex !== undefined)
    next.teacherPage = Number(event.slideindex ?? event.slideIndex) + 1;
  return next;
}
module.exports = { questionId, classify, status, draftKey, reduceEvent };
