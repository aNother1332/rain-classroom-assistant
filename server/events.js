import { normalizeProblem } from './rain.js';
export function ingestEvent(lesson, event) {
  const op = String(event.op || event.type || '').toLowerCase();
  if (Array.isArray(event.timeline)) for (const item of event.timeline) ingestEvent(lesson, item);
  const p = { ...event, ...(typeof event.problem === 'object' ? event.problem : {}) };
  const id = String(p.prob || p.problemid || p.problemId || (typeof p.problem === 'string' ? p.problem : '') || p.id || '').replace(/^prob-/, '');
  const opened = ['problem', 'unlockproblem', 'problemon'].includes(op);
  if (
    !id ||
    (!opened &&
      !['probleminfo', 'extendtime', 'problemfinished', 'closeproblem', 'problemoff'].includes(op))
  )
    return;
  let q = lesson.questions[id];
  if (!q && (opened || op === 'probleminfo')) {
    q = normalizeProblem({ ...p, id });
    lesson.questions[id] = q;
  }
  if (!q) return;
  // Publication events may contain only an ID; probleminfo supplies the body later.
  const normalized = normalizeProblem({ ...p, id });
  if (['body', 'Body', 'content', 'stem', 'title'].some(k => p[k] !== undefined))
    q.text = normalized.text;
  if (p.options !== undefined || p.Options !== undefined) q.options = normalized.options;
  if (['problemType', 'problemtype', 'problem_type', 'type'].some(k => Number(p[k]) > 0))
    q.type = normalized.type;
  if (normalized.images.length) q.images = normalized.images;
  if (p.pollingCount !== undefined || p.pollingLimit !== undefined) q.multiple = normalized.multiple;
  if (opened) {
    q.published = true;
    q.closed = false;
  }
  if (p.dt !== undefined) q.dt = p.dt;
  if (p.limit !== undefined) q.limit = Number(p.limit);
  if (p.now) q.serverNow = p.now;
  if (op === 'extendtime') q.limit += Number(p.extend || 30);
  if (['problemfinished', 'closeproblem', 'problemoff'].includes(op)) q.closed = true;
}
