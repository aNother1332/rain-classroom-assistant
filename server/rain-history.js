// Keep observation and successful entry distinct from official attendance.
export function timestamp(value) {
  if (!value) return null;
  const n = Number(value);
  const time = Number.isFinite(n)
    ? n < 1e11
      ? n * 1000
      : n
    : Date.parse(value);
  return Number.isFinite(time) && time > 0 ? time : null;
}
function name(value) {
  return typeof value === "string" ? value.slice(0, 200) : "";
}
export function normalizeLesson(x) {
  const teacher = name(x.teacherName || x.teacher?.name || x.teacher);
  const title = name(x.courseName || x.course_name || x.name) || "正在上课";
  const classroomId = x.classroomId ?? x.classroom_id;
  const courseId = classroomId ?? x.courseId ?? x.course_id;
  const attendance = x.attendance_status ?? x.checkin_status;
  const allowed = {
    present: "已签到",
    signed: "已签到",
    late: "迟到",
    absent: "缺勤",
    leave: "请假",
    已签到: "已签到",
    迟到: "迟到",
    缺勤: "缺勤",
    请假: "请假",
  };
  return {
    id: String(x.lessonId ?? x.lesson_id ?? x.id ?? ""),
    title,
    teacher,
    courseId: courseId == null ? `name:${title}:${teacher}` : String(courseId),
    room: name(x.classroomName || x.classroom_name),
    startedAt: timestamp(x.startTime ?? x.start_time ?? x.lessonStartTime),
    officialAttendance:
      typeof attendance === "string" ? allowed[attendance] || null : null,
    officialJoined: [
      x.joined,
      x.isJoined,
      x.is_joined,
      x.checkedIn,
      x.isCheckedIn,
      x.is_checked_in,
      x.hasCheckedIn,
    ].some((v) => v === true || v === 1),
  };
}
export function normalizeCourse(x) {
  const id = x.classroom_id ?? x.classroomId;
  if (id == null) return null;
  return {
    id: String(id),
    title: name(x.course?.name || x.name) || "课程",
    teacher: name(x.teacher?.name || x.teacherName),
    term: x.term ?? null,
    source: "official",
  };
}
export function updateHistory(prior, lessons, now = Date.now()) {
  const history = prior || { since: now, updatedAt: now, records: [] };
  const records = new Map(history.records.map((x) => [x.id, x]));
  let changed = !prior;
  for (const lesson of lessons) {
    const old = records.get(lesson.id);
    const row = {
      ...old,
      ...lesson,
      firstSeenAt: old?.firstSeenAt || now,
      lastSeenAt:
        old?.lastSeenAt && now - old.lastSeenAt < 60000 ? old.lastSeenAt : now,
      appCheckin: old?.appCheckin || null,
    };
    if (JSON.stringify(old) !== JSON.stringify(row)) changed = true;
    records.set(row.id, row);
  }
  return {
    changed,
    history: {
      ...history,
      updatedAt: changed ? now : history.updatedAt,
      records: [...records.values()]
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
        .slice(0, 2000),
    },
  };
}
