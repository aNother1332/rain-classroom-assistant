const { decorate } = require("./rain-monitor");
function formatTime(at) {
  if (!at) return "";
  // Explicit UTC+8 formatting, independent of the phone timezone.
  const d = new Date(at + 8 * 3600000),
    pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
function rangeStart(range, now) {
  if (range === 2) return 0;
  if (range === 0) return now - 30 * 86400000;
  const d = new Date(now + 8 * 3600000),
    month = d.getUTCMonth(),
    year = d.getUTCFullYear();
  return (
    Date.UTC(month < 1 ? year - 1 : year, month < 1 || month >= 7 ? 7 : 1, 1) -
    8 * 3600000
  );
}
function groups(history, live, range, expanded = {}, now = Date.now()) {
  const courses = new Map(
    (history.courses || []).map((c) => [
      c.id,
      { ...c, lessons: [], latestAt: 0 },
    ]),
  );
  const liveMap = new Map(live.map((x) => [x.id, x]));
  const rows = new Map((history.records || []).map((x) => [x.id, x]));
  for (const lesson of live)
    rows.set(lesson.id, { ...rows.get(lesson.id), ...lesson });
  const since = rangeStart(range, now);
  for (const item of rows.values()) {
    const at = item.startedAt || item.firstSeenAt || now,
      active = liveMap.has(item.id);
    if (!active && at < since) continue;
    let course = courses.get(item.courseId);
    if (!course && item.courseId?.startsWith("name:")) {
      const matches = [...courses.values()].filter(
        (c) =>
          c.title === item.title &&
          (!item.teacher || c.teacher === item.teacher),
      );
      if (matches.length === 1) course = matches[0];
    }
    if (!course) {
      course = {
        id: item.courseId || "name:" + item.title,
        title: item.title,
        teacher: item.teacher,
        source: "observed",
        lessons: [],
        latestAt: 0,
      };
      courses.set(course.id, course);
    }
    const lesson = decorate(item);
    course.lessons.push({
      ...lesson,
      active,
      at,
      timeLabel: formatTime(at),
      timeSource: item.startedAt ? "上课时间" : "首次发现",
      activityLabel: active ? "正在上课" : "近期记录",
      appTimeLabel: item.appCheckin?.at ? formatTime(item.appCheckin.at) : "",
    });
    course.latestAt = Math.max(course.latestAt, at);
  }
  return [...courses.values()]
    .map((c) => ({
      ...c,
      expanded: expanded[c.id] ?? c.lessons.some((x) => x.active),
      lessons: c.lessons.sort((a, b) => b.at - a.at),
      count: c.lessons.length,
    }))
    .sort((a, b) => b.latestAt - a.latestAt || a.title.localeCompare(b.title));
}
module.exports = { groups, formatTime, rangeStart };
