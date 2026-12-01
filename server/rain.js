import { randomUUID } from "node:crypto";
import { publicRequest } from "./network.js";
import { AppError } from "./errors.js";
import { updateLesson } from "./lesson-state.js";
import {
  normalizeLesson,
  normalizeCourse,
  updateHistory,
} from "./rain-history.js";

export const NODES = {
  yuketang: "https://www.yuketang.cn",
  pro: "https://pro.yuketang.cn",
  changjiang: "https://changjiang.yuketang.cn",
  huanghe: "https://huanghe.yuketang.cn",
};
export function mergeCookies(old, incoming = []) {
  const jar = new Map(
    (old || "")
      .split(";")
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => {
        const at = x.indexOf("=");
        return [x.slice(0, at), x.slice(at + 1)];
      }),
  );
  for (const line of [].concat(incoming || [])) {
    const first = line.split(";")[0],
      at = first.indexOf("=");
    if (at > 0) {
      const k = first.slice(0, at),
        v = first.slice(at + 1);
      if (/max-age=0(?:;|$)/i.test(line) || !v) jar.delete(k);
      else jar.set(k, v);
    }
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}
function plain(s) {
  return String(s || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}
function imageURL(s) {
  if (!s) return "";
  s = String(s);
  return s.startsWith("//")
    ? `https:${s}`
    : s.startsWith("https://")
      ? s
      : s.startsWith("http:")
        ? s.replace(/^http:/, "https:")
        : `https://qn-scd1.yuketang.cn/${s.replace(/^\//, "")}`;
}
export function normalizeProblem(raw, slide = {}, index = 0) {
  const id = String(raw.problemId || raw.problemid || raw.prob || raw.id || "").replace(/^prob-/, '');
  const options = raw.options || raw.Options || [];
  return {
    id,
    type:
      Number(
        raw.problemType ?? raw.problemtype ?? raw.problem_type ?? raw.type,
      ) || 1,
    text: plain(
      raw.body || raw.Body || raw.content || raw.stem || raw.title || "",
    ),
    options: Array.isArray(options)
      ? options.map((o, i) =>
          typeof o === "string"
            ? { key: String.fromCharCode(65 + i), text: plain(o) }
            : {
                key: String(
                  o.key || o.id || o.option || String.fromCharCode(65 + i),
                ),
                text: plain(o.body || o.content || o.text || o.value || ""),
              },
        )
      : Object.entries(options).map(([key, text]) => ({
          key,
          text: plain(text),
        })),
    images: [
      ...new Set(
        [
          slide.cover_url,
          slide.cover,
          raw.cover,
          raw.image,
          ...(Array.isArray(raw.images) ? raw.images : []),
          ...Array.from(
            String(raw.body || raw.Body || "").matchAll(
              /<img[^>]+src=["']([^"']+)["']/gi,
            ),
            (m) => m[1],
          ),
        ]
          .filter((x) => typeof x === "string" && x)
          .map(imageURL),
      ),
    ],
    multiple: Number(raw.pollingCount || raw.pollingLimit || 1) > 1,
    page: index + 1,
    dt: raw.dt ?? null,
    limit: Number(raw.limit || raw.timelimit || 0),
    published: false,
    closed: false,
  };
}
export function normalizePresentation(data) {
  const slides = (data.slides || data.Slides || []).map((s, i) => {
    const raw = s.problem || s.Problem || s.problemData;
    return {
      id: String(s.id || i),
      page: i + 1,
      cover: imageURL(s.cover_url || s.cover || s.Cover || s.image || ""),
      problem:
        raw && typeof raw === "object" ? normalizeProblem(raw, s, i) : null,
    };
  });
  return {
    id: String(data.id || data.presentationId || ""),
    title: data.title || data.Title || "课堂课件",
    slides,
  };
}
export class Rain {
  constructor(store, dependencies = {}) {
    this.store = store;
    this.request = dependencies.request || publicRequest;
    this.historyLocks = new Map();
    this.checkins = new Map();
    this.questionSyncs = new Map();
  }
  async account(uid, id) {
    const accounts = (await this.store.get(uid, "accounts")) || [];
    const a = accounts.find((x) => x.id === id) || (!id ? accounts[0] : null);
    if (!a) throw new AppError("请先绑定雨课堂账号", 401, "RAIN_AUTH_REQUIRED");
    return a;
  }
  async call(
    a,
    path,
    { method = "GET", body, auth = false, timeout = 15000 } = {},
  ) {
    const base = NODES[a.node];
    if (!base) throw new AppError("雨课堂节点无效");
    const jar = Object.fromEntries(
      (a.cookie || "")
        .split(";")
        .map((x) => x.trim())
        .filter(Boolean)
        .map((x) => {
          const i = x.indexOf("=");
          return [x.slice(0, i), x.slice(i + 1)];
        }),
    );
    const headers = {
      Accept: "application/json",
      "Content-Type": "application/json",
      Referer: `${base}/`,
      Cookie: a.cookie || "",
      "User-Agent": "Android",
      "x-client": "app",
      xtbz: "ykt",
      xtua: "client=app&tag=1.3.3&platform=Android",
      buildnumber: "1610",
    };
    if (jar.csrftoken) headers["x-csrftoken"] = jar.csrftoken;
    if (jar.sessionid) headers.sessionid = jar.sessionid;
    if (a.userId) headers["x-uid"] = String(a.userId);
    if (auth) {
      if (!a.bearer) throw new AppError("课堂凭据缺失，请重新进入课堂", 401);
      headers.Authorization = `Bearer ${a.bearer.replace(/^Bearer\s+/i, "")}`;
    }
    const r = await this.request(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      timeout,
    });
    a.cookie = mergeCookies(a.cookie, r.headers["set-cookie"]);
    let json;
    try {
      json = JSON.parse(r.bytes.toString("utf8"));
    } catch {
      throw new AppError("雨课堂返回非 JSON 数据", 502);
    }
    if (r.status === 401)
      throw new AppError(
        "雨课堂登录已失效，请重新绑定",
        401,
        "RAIN_AUTH_REQUIRED",
      );
    if (
      path === "/api/v3/user/login" &&
      r.status === 400 &&
      Number(json.code) === 50400
    )
      throw new AppError("二维码已过期", 400, "FLOW_EXPIRED");
    if (r.status < 200 || r.status >= 300)
      throw new AppError(`雨课堂服务异常（HTTP ${r.status}）`, 502);
    return { json, headers: r.headers };
  }
  ok(json) {
    const code = json.code ?? json.status_code;
    if ((code !== undefined && Number(code) !== 0) || json.success === false) {
      if (Number(code) === 50070)
        throw new AppError(
          "该课堂开启动态二维码签到，请在官方雨课堂扫码进入",
          409,
          "DYNAMIC_QR_REQUIRED",
        );
      throw new AppError(
        String(json.msg || json.message || `雨课堂返回 ${code ?? "失败"}`),
        400,
        `RAIN_${code ?? "ERROR"}`,
      );
    }
    return json.data ?? json;
  }
  async save(uid, a) {
    const safe = {
      id: a.id,
      node: a.node,
      cookie: a.cookie,
      userId: a.userId,
      profile: a.profile,
    };
    const list = (await this.store.get(uid, "accounts")) || [];
    const i = list.findIndex((x) => x.id === a.id);
    if (i >= 0 && JSON.stringify(list[i]) === JSON.stringify(safe)) return;
    if (i < 0) list.push(safe);
    else list[i] = safe;
    await this.store.put(uid, "accounts", list);
  }
  async summaries(uid) {
    return ((await this.store.get(uid, "accounts")) || []).map(
      ({ id, node, profile }) => ({
        id,
        node,
        profile,
      }),
    );
  }
  async finishLogin(uid, a, json) {
    if (!a.cookie)
      throw new AppError("登录响应未包含可用会话，请刷新二维码重试");
    const p = await this.call(a, "/v/course_meta/user_info");
    const d = this.ok(p.json);
    const profile = d.user_profile || d.user || d;
    const raw = json.data || json;
    a.userId = String(
      profile.user_id ||
        profile.id ||
        raw.user_id ||
        raw.userId ||
        raw.id ||
        "",
    );
    if (!a.userId) throw new AppError("无法读取雨课堂用户身份");
    a.id = `${a.node}:${a.userId}`;
    a.profile = {
      name: profile.name || profile.nickname || "雨课堂用户",
      avatar: profile.avatar || profile.avatar_96 || "",
      school: profile.school || d.school_name || "",
    };
    await this.save(uid, a);
    return { id: a.id, node: a.node, profile: a.profile };
  }
  async qrStart(uid, node) {
    const a = { node, cookie: "" };
    const r = await this.call(a, "/api/v3/user/login/pre-info");
    const d = this.ok(r.json);
    if (!d.token) throw new AppError("官方未返回登录票据");
    const flow = randomUUID();
    await this.store.put(uid, `flow:${flow}`, {
      ...a,
      token: d.token,
      expires: Date.now() + 180000,
    });
    return { flow, qrImage: d.qrImage || "", qrContent: d.qrContent || "" };
  }
  async flow(uid, id) {
    const a = await this.store.get(uid, `flow:${id}`);
    if (!a || a.expires < Date.now())
      throw new AppError("登录已过期，请重新开始", 400, "FLOW_EXPIRED");
    return a;
  }
  async qrPoll(uid, id) {
    const a = await this.flow(uid, id);
    if (a.completed) return { account: a.completed };
    const r = await this.call(a, "/api/v3/user/login", {
      method: "POST",
      body: { token: a.token },
      timeout: 38000,
    });
    await this.store.put(uid, `flow:${id}`, a);
    if (Number(r.json.code) === 50400)
      throw new AppError("二维码已过期", 400, "FLOW_EXPIRED");
    if ([50001, 50002, 50000, -1].includes(Number(r.json.code)))
      return { waiting: true };
    this.ok(r.json);
    const account = await this.finishLogin(uid, a, r.json);
    // Authorizing switches WeChat foreground; allow a lost response to be recovered.
    await this.store.put(uid, `flow:${id}`, {
      completed: account,
      expires: Date.now() + 180000,
    });
    return { account };
  }
  async lessons(uid, id) {
    const a = await this.account(uid, id);
    const r = await this.call(a, "/api/v3/classroom/on-lesson");
    const d = this.ok(r.json);
    await this.save(uid, a);
    const lessons = (d.onLessonClassrooms || [])
      .map(normalizeLesson)
      .filter((x) => x.id);
    const history = await this.recordHistory(uid, a.id, (prior) =>
      updateHistory(prior, lessons),
    );
    return lessons.map((x) => ({
      ...x,
      appCheckin:
        history.records.find((row) => row.id === x.id)?.appCheckin || null,
    }));
  }
  async recordHistory(uid, accountId, change) {
    const key = JSON.stringify([uid, accountId]);
    const pending = (this.historyLocks.get(key) || Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const name = `rain-history:${accountId}`;
        const prior = await this.store.get(uid, name);
        const { history, changed } = change(prior);
        if (changed) await this.store.put(uid, name, history);
        return history;
      });
    this.historyLocks.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.historyLocks.get(key) === pending) this.historyLocks.delete(key);
    }
  }
  async history(uid, id, refreshCatalog = false) {
    const a = await this.account(uid, id);
    let catalog = await this.store.get(uid, `rain-courses:${a.id}`);
    let catalogError = "";
    if (refreshCatalog && (!catalog || Date.now() - catalog.at > 300000)) {
      try {
        const r = await this.call(a, "/v2/api/web/courses/list?identity=2");
        if (Number(r.json.errcode || 0) !== 0)
          throw new AppError("官方课程列表暂时无法读取");
        const data = this.ok(r.json);
        if (!Array.isArray(data.list))
          throw new AppError("官方课程列表格式暂不支持");
        catalog = {
          at: Date.now(),
          courses: data.list.map(normalizeCourse).filter(Boolean),
        };
        await this.store.put(uid, `rain-courses:${a.id}`, catalog);
        await this.save(uid, a);
      } catch (error) {
        if (error.code === "RAIN_AUTH_REQUIRED") throw error;
        catalogError =
          error instanceof AppError
            ? error.message
            : "官方课程列表暂时无法读取";
      }
    }
    const history = await this.store.get(uid, `rain-history:${a.id}`);
    return {
      ...history,
      since: history?.since || null,
      records: history?.records || [],
      courses: catalog?.courses || [],
      catalogAt: catalog?.at || null,
      catalogError,
      officialHistoryAvailable: false,
    };
  }
  async lesson(uid, accountId, lessonId) {
    const a = await this.account(uid, accountId),
      l = await this.store.get(uid, `lesson:${a.id}:${lessonId}`);
    if (!l) throw new AppError("请先进入课堂");
    return { a: { ...a, bearer: l.bearer }, l };
  }
  async checkin(uid, id, lessonId, {refreshSession=false}={}) {
    const a = await this.account(uid, id);
    const key = JSON.stringify([uid, a.id, String(lessonId)]);
    const running = this.checkins.get(key);
    if (running) {
      const result = await running;
      if (!refreshSession || !result.cached) return result;
      return this.checkin(uid, a.id, lessonId, { refreshSession: true });
    }
    const pending = this.performCheckin(uid, a.id, lessonId, refreshSession);
    this.checkins.set(key, pending);
    try {
      return await pending;
    } finally {
      this.checkins.delete(key);
    }
  }
  async performCheckin(uid, id, lessonId, refreshSession) {
    const available = await this.lessons(uid, id);
    if (!available.some((x) => x.id === String(lessonId)))
      throw new AppError("该课堂不在本人正在上课列表中");
    const a = await this.account(uid, id);
    const lessonKey = `lesson:${a.id}:${lessonId}`;
    const existing = await this.store.get(uid, lessonKey);
    if (!refreshSession && existing?.token && Date.now() - existing.enteredAt < 4 * 3600000) {
      await this.recordCheckin(uid, a.id, String(lessonId), {
        state: "success",
        at: existing.firstEnteredAt || existing.enteredAt,
      });
      return { entered: true, lessonId: String(lessonId), cached: true };
    }
    try {
      const r = await this.call(a, "/api/v3/lesson/checkin", {
        method: "POST",
        body: { source: 21, lessonId: String(lessonId), joinIfNotIn: true },
      });
      const d = this.ok(r.json);
      if (!d.lessonToken) throw new AppError("入课未返回课堂凭据");
      const enteredAt = Date.now();
      const l = await updateLesson(this.store, uid, lessonKey, (lesson) => {
        lesson.id = String(lessonId);
        lesson.bearer = r.headers["set-auth"] || (lesson.token === d.lessonToken ? lesson.bearer : "") || "";
        lesson.token = d.lessonToken;
        lesson.firstEnteredAt = lesson.firstEnteredAt || lesson.enteredAt || enteredAt;
        lesson.enteredAt = enteredAt;
      }, { questions: {} });
      await this.save(uid, a);
      await this.recordCheckin(uid, a.id, String(lessonId), {
        state: "success",
        at: l.firstEnteredAt,
      });
      return { entered: true, lessonId: String(lessonId), reentered: !!existing?.token };
    } catch (error) {
      if (existing?.token) throw error;
      await this.recordCheckin(uid, a.id, String(lessonId), {
        state: error.code === "DYNAMIC_QR_REQUIRED" ? "dynamic" : "failed",
        at: Date.now(),
        message:
          error instanceof AppError
            ? error.message
            : "签到请求未确认成功，请重试",
      });
      throw error;
    }
  }
  async recordCheckin(uid, accountId, lessonId, result) {
    await this.recordHistory(uid, accountId, (prior) => ({
      changed: true,
      history: {
        ...(prior || { since: Date.now(), records: [] }),
        updatedAt: Date.now(),
        records: (prior?.records || []).map((row) =>
          row.id === lessonId ? { ...row, appCheckin: result } : row,
        ),
      },
    }));
  }
  async info(uid, id, lessonId) {
    const { a } = await this.lesson(uid, id, lessonId);
    const r = await this.call(
      a,
      `/v/lesson/lesson_info_v2?lesson_id=${encodeURIComponent(lessonId)}`,
    );
    return this.ok(r.json);
  }
  async presentation(uid, id, lessonId, presId) {
    const { a, l } = await this.lesson(uid, id, lessonId);
    const info = await this.info(uid, id, lessonId);
    const list = info.presentationList || [];
    if (
      !list.some(
        (p) =>
          String(p.id || p.presentationID || p.presentationId) ===
          String(presId),
      )
    )
      throw new AppError("课件不属于当前课堂");
    const r = await this.call(
      a,
      `/api/v3/lesson/presentation/fetch?presentation_id=${encodeURIComponent(presId)}`,
      { auth: true },
    );
    const deck = normalizePresentation(this.ok(r.json));
    deck.id = String(presId);
    await updateLesson(this.store, uid, `lesson:${a.id}:${lessonId}`, current => {
    for (const slide of deck.slides)
      if (slide.problem?.id) {
        const prior = current.questions[slide.problem.id];
        current.questions[slide.problem.id] = {
          ...slide.problem,
          published: prior?.published || false,
          closed: prior?.closed || false,
          dt: prior?.dt ?? slide.problem.dt,
          limit: prior?.limit ?? slide.problem.limit,
        };
      }
    });
    return deck;
  }
  async questions(uid, id, lessonId) {
    const { a, l } = await this.lesson(uid, id, lessonId);
    const ready = q => !!(q.text || q.images?.length);
    const missing = Object.values(l.questions || {}).filter(q => q.published && !ready(q));
    const signature = missing.map(q => q.id).sort().join(',');
    const key = JSON.stringify([uid, a.id, String(lessonId)]);
    if (missing.length && (l.questionSync?.signature !== signature || Date.now() - l.questionSync.at >= 5000)) {
      let pending = this.questionSyncs.get(key);
      if (!pending) {
        pending = this.hydrateQuestions(uid, a.id, lessonId, signature, l.questionSync);
        this.questionSyncs.set(key, pending);
      }
      try { await pending; }
      finally { if (this.questionSyncs.get(key) === pending) this.questionSyncs.delete(key); }
    }
    const current = (await this.lesson(uid, a.id, lessonId)).l;
    const questions = Object.values(current.questions || {}).filter(q => q.published)
      .map(q => ({ ...q, contentReady: ready(q) }));
    const syncPending = questions.some(q => !q.contentReady);
    return { questions, syncPending,
      syncError: syncPending ? '题目内容尚未同步，正在重试' : '' };
  }
  async hydrateQuestions(uid, id, lessonId, signature, previous) {
    const { a } = await this.lesson(uid, id, lessonId);
    const key = `lesson:${a.id}:${lessonId}`;
    let next = 0;
    try {
      const info = await this.info(uid, id, lessonId);
      const allIds = [...new Set((info.presentationList || []).map(p => String(p.id || p.presentationID || p.presentationId || '')).filter(Boolean))];
      const offset = previous?.signature === signature ? (previous.next || 0) % (allIds.length || 1) : 0;
      const ids = [...allIds.slice(offset), ...allIds.slice(0, offset)].slice(0, 4);
      next = (offset + ids.length) % (allIds.length || 1);
      // Only metadata is fetched; the phone never downloads or renders PPT slides.
      // Two workers keep one failed deck from blocking all other question sources.
      let cursor = 0;
      const worker = async () => {
        while (cursor < ids.length) {
          const presId = ids[cursor++];
          try {
            const { a: auth, l } = await this.lesson(uid, id, lessonId);
            if (!Object.values(l.questions || {}).some(q => q.published && !q.text && !q.images?.length)) return;
            const response = await this.call(auth,
              `/api/v3/lesson/presentation/fetch?presentation_id=${encodeURIComponent(presId)}`,
              { auth: true, timeout: 8000 });
            const deck = normalizePresentation(this.ok(response.json));
            await updateLesson(this.store, uid, key, current => {
              for (const slide of deck.slides) {
                const p = slide.problem, prior = p && current.questions?.[p.id];
                // Keep publication and timing from authenticated live events.
                if (prior?.published) current.questions[p.id] = {
                  ...p, ...prior, text: p.text || prior.text,
                  options: p.options.length ? p.options : (prior.options || []),
                  images: p.images.length ? p.images : (prior.images || []),
                  type: p.type, multiple: p.multiple,
                };
              }
            });
          } catch (e) {
            if (e.code === 'RAIN_AUTH_REQUIRED') throw e;
            // Other decks and existing live question bodies remain usable.
          }
        }
      };
      await Promise.all([worker(), worker()]);
    } catch (e) {
      if (e.code === 'RAIN_AUTH_REQUIRED') throw e;
    } finally {
      await updateLesson(this.store, uid, key, current => {
        current.questionSync = { signature, at: Date.now(), next };
      });
    }
  }
  async question(uid, id, lessonId, qid) {
    const initial = (await this.lesson(uid, id, lessonId)).l.questions[String(qid)];
    if (initial?.published && !initial.text && !initial.images?.length)
      await this.questions(uid, id, lessonId);
    const { a, l } = await this.lesson(uid, id, lessonId);
    const q = l.questions[String(qid)];
    if (!q) throw new AppError("尚未收到该题，请等待课堂同步");
    if (q.published && !q.text && !q.images?.length)
      throw new AppError("题目内容尚未同步，请稍后重试");
    return { a, l, q };
  }
  async answer(uid, id, { lessonId, questionId, result, retry }) {
    if (retry) throw new AppError("该题已结束", 409, "QUESTION_CLOSED");
    const { a, q } = await this.question(uid, id, lessonId, questionId);
    if (!q.published) throw new AppError("老师尚未发布该题");
    const dt = Number(q.dt);
    const start = dt >= 1e10 ? dt : dt * 1000;
    const limit = Number(q.limit);
    if (q.closed || (start > 0 && limit > 0 && Date.now() >= start + limit * 1000))
      throw new AppError("该题已结束", 409, "QUESTION_CLOSED");
    if (!Number.isFinite(dt) || dt <= 0) throw new AppError("缺少服务端作答时间，请等待课堂同步");
    const body = {
      problemId: q.id,
      problemType: q.type,
      dt: Math.floor(start / 1000),
      result,
    };
    if (q.type === 5) {
      if (
        !result ||
        typeof result.content !== "string" ||
        !Array.isArray(result.pics)
      )
        throw new AppError("主观题答案格式错误");
    } else if (!Array.isArray(result))
      throw new AppError("选项或填空答案格式错误");
    const r = await this.call(a, "/api/v3/lesson/problem/answer", { method: "POST", auth: true, body });
    return this.ok(r.json);
  }
  async uploadToken(uid, id) {
    const a = await this.account(uid, id);
    const r = await this.call(a, "/pc/generate_qiniu_token", {
      method: "POST",
      body: { bucket_name: "cms-attachment", expired_time: 3600 },
    });
    return this.ok(r.json);
  }
}
