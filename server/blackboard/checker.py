#!/usr/bin/env python3
"""BB Deadline Notifier — Blackboard 截止日期邮件提醒（单文件，仅标准库）。

两种数据平面，自动降级：
  full  : campus CLI (`bb deadlines --json`) —— 带课程名、可过滤已提交（全保真）
  ics   : Blackboard 日历 ICS feed —— 私密订阅链接备用源（仍可能失效）

两种运行模式：
  escalate : 检查哪些作业进入了 48/24/12 小时提醒窗口，首次进入才发信（按状态去重）
  digest   : 每日汇总所有临近未提交作业（每天最多一封）

状态持久化在 state/sent.json（由 CI 回写仓库），邮件经 QQ 邮箱 SMTP 授权码发出。
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import hashlib
import os
import re
import shutil
import smtplib
import subprocess
import sys
import urllib.request
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.utils import formataddr
from html import escape
from pathlib import Path

# ---------------------------------------------------------------- 配置

DEFAULTS = {
    "ICS_URL": "",                # Blackboard 日历 feed（secret）
    "SMTP_HOST": "smtp.qq.com",
    "SMTP_PORT": "465",
    "SMTP_USER": "",              # 发件 QQ 邮箱
    "SMTP_PASS": "",              # SMTP 授权码（不是邮箱密码）
    "FROM_ADDR": "",              # 信头 From 显示地址（如英文别名），默认同 SMTP_USER
    "MAIL_TO": "",                # 收件地址，默认同 SMTP_USER
    "FROM_NAME": "BB Deadline Bot",
    "SCHOOL_PASSWORD": "",        # 学校统一认证密码；留空 = 纯 ICS 模式
    "CAMPUS_SID": "",            # 学号（SCHOOL_PASSWORD 自动登录所需）
    "LOOKAHEAD_DAYS": "14",       # 汇总展望天数
    "TIER_HOURS": "48,24,12",     # 提醒分档（小时）
    "ENABLE_GRADES": "0",         # 出分提醒开关（仅全保真模式）
    "BB_DEADLINES_FIXTURE": "",   # 测试用：用 JSON 文件代替 CLI 输出
    "BB_GRADES_FIXTURE": "",      # 测试用：成绩数据
    "TEST_NOW": "",               # 测试用：伪造当前时间
}

STATE_PATH = Path(__file__).resolve().parent / "state" / "sent.json"
AUTH_BACKOFF_AFTER_FAILS = 3
AUTH_BACKOFF_HOURS = 12


class AuthBackoff(Exception):
    """A scheduled pause is not a new failed login."""


class FullModeError(Exception):
    def __init__(self, message, code="BB_READ_FAILED"):
        super().__init__(message)
        self.code = code


def cli_error_code(result) -> str:
    for text in (result.stdout, result.stderr):
        try:
            code = json.loads(text).get('error', {}).get('code', '')
            if re.fullmatch(r'[A-Z][A-Z0-9_]{2,63}', code):
                return code
        except (ValueError, AttributeError, TypeError):
            pass
    return 'BB_READ_FAILED'


def assignment_id(record: dict, course: str | None = None, source: str = "cli") -> str:
    stable = next((str(record[k]) for k in ("id", "columnId", "gradableItemId", "assignmentId", "uid")
                   if record.get(k) not in (None, "")), None)
    course_key = str(record.get("courseId") or record.get("course_id") or course or "")
    if source == 'ics' and stable:
        match = re.search(r'_blackboard\.platform\.gradebook2\.GradableItem-_(\d+)_', stable)
        if match:
            return 'bb:column:' + match.group(1)
    if record.get('columnId'):
        match = re.fullmatch(r'_?(\d+)(?:_1)?', str(record['columnId']))
        if match:
            return 'bb:column:' + match.group(1)
    if stable:
        return source + ":" + course_key + ":" + stable
    title = str(record.get("title") or record.get("name") or "")
    return source + ":fallback:" + hashlib.sha256((course_key + "\0" + title).encode()).hexdigest()


def load_env() -> dict:
    cfg = dict(DEFAULTS)
    env_file = Path(__file__).resolve().parent / ".env"
    if env_file.exists():  # 本地开发用；CI 全部走真实环境变量
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, _, v = line.partition("=")
                cfg[k.strip()] = v.strip().strip('"').strip("'")
    for k in DEFAULTS:
        if os.environ.get(k):
            cfg[k] = os.environ[k]
    return cfg


def now(cfg: dict) -> dt.datetime:
    if cfg["TEST_NOW"]:
        return dt.datetime.fromisoformat(cfg["TEST_NOW"])
    return dt.datetime.now(tz=tz())


def tz() -> dt.tzinfo:
    try:
        from zoneinfo import ZoneInfo
        return ZoneInfo("Asia/Shanghai")
    except Exception:  # Windows 无 tzdata 时退回固定偏移（中国现行无夏令时）
        return dt.timezone(dt.timedelta(hours=8), "Asia/Shanghai+8")


def as_shanghai(naive: dt.datetime) -> dt.datetime:
    if naive.tzinfo is None:
        return naive.replace(tzinfo=tz())
    return naive.astimezone(tz())


# ---------------------------------------------------------------- ICS 数据平面

def fetch_ics(url: str) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "bb-deadline-notifier/1.0"})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return resp.read().decode("utf-8", errors="replace")


def unfold_ical(text: str) -> list[str]:
    """RFC5545 折行还原：续行以单个空格或制表符开头。"""
    lines: list[str] = []
    for raw in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if raw[:1] in (" ", "\t") and lines:
            lines[-1] += raw[1:]
        else:
            lines.append(raw)
    return lines


GRADABLE_UID = re.compile(r"_blackboard\.platform\.gradebook2\.GradableItem-_(\d+)_")


def parse_ics(text: str) -> list[dict]:
    events, cur, in_event = [], None, False
    for line in unfold_ical(text):
        name, _, value = line.partition(":")
        prop = name.split(";", 1)[0].upper()
        params = name.split(";", 1)[1] if ";" in name else ""
        if prop == "BEGIN" and value.strip().upper() == "VEVENT":
            in_event, cur = True, {}
            continue
        if prop == "END" and value.strip().upper() == "VEVENT":
            if cur:
                events.append(cur)
            in_event, cur = False, None
            continue
        if not in_event or cur is None:
            continue  # 跳过 VTIMEZONE 等块（其中也有 DTSTART）
        if prop == "SUMMARY":
            cur["title"] = value.strip()
        elif prop == "UID":
            cur["uid"] = value.strip()
        elif prop == "DTSTART":
            cur["start"] = _parse_ical_dt(value.strip(), params)
    items = []
    for ev in events:
        start, title = ev.get("start"), ev.get("title", "(untitled)")
        if start is None:
            continue
        # id 采用标题键而非 ICS 内部 ID，与 campus CLI 平面统一——
        # 避免降级/全保真切换时因 ID 体系不同而重复发信（去重键另含截止时刻与档位）
        items.append({
            "id": assignment_id({"uid": ev.get("uid"), "title": title}, source="ics"), "title": title, "course": None,
            "due": start, "submitted": None, "source": "ics",
        })
    return items


def _parse_ical_dt(value: str, params: str) -> dt.datetime | None:
    params = params.upper()
    if "VALUE=DATE" in params and re.fullmatch(r"\d{8}", value):
        return as_shanghai(dt.datetime.strptime(value, "%Y%m%d") + dt.timedelta(hours=23, minutes=59))
    if value.endswith("Z"):
        try:
            return dt.datetime.strptime(value, "%Y%m%dT%H%M%SZ").replace(tzinfo=dt.timezone.utc).astimezone(tz())
        except ValueError:
            return None
    try:
        return as_shanghai(dt.datetime.strptime(value, "%Y%m%dT%H%M%S"))
    except ValueError:
        return None


# ---------------------------------------------------------------- 全保真数据平面（campus CLI）

SUBMITTED_WORDS = ("submitted", "graded", "attempted", "needs_grading_complete", "complete")
NOT_SUBMITTED_WORDS = ("not_", "unsubmitted", "no_attempt", "none")


def looks_submitted(state) -> bool | None:
    """对 CLI 各种可能的提交状态字段做保守判断；判断不了返回 None（不过滤）。"""
    if state is None:
        return None
    if isinstance(state, bool):
        return state
    s = str(state).strip().lower()
    if not s:
        return None
    if any(w in s for w in NOT_SUBMITTED_WORDS):
        return False
    if any(w in s for w in SUBMITTED_WORDS):
        return True
    return None


def _iter_deadline_records(obj, inherited_course: str | None = None):
    """递归找出形似“作业条目”的 dict：含标题类字段 + 截止时间类字段。

    CLI 的 JSON schema 未固化，这里按字段名模糊匹配，宁可多识别再靠内容筛选。
    课程名常见于父级节点（如 {"courseName": ..., "items": [...]}），沿递归向下传递。
    """
    TITLE_KEYS = ("title", "name", "assignment", "assignmentName", "assignment_name", "display")
    DUE_KEYS = ("due", "dueAt", "due_at", "deadline", "dueDate", "due_date", "dueTime", "end")
    COURSE_KEYS = ("course", "courseName", "course_name", "courseId", "course_id",
                   "courseTitle", "course_title", "externalName")
    STATE_KEYS = ("submissionState", "submission_state", "submission", "status", "attempt",
                  "attempted", "submitted", "gradebookStatus")
    if isinstance(obj, dict):
        code = next((obj[k] for k in ("courseCode", "course_code") if isinstance(obj.get(k), str)), "")
        course = next((obj[k] for k in COURSE_KEYS if isinstance(obj.get(k), str) and obj.get(k)),
                      None) or inherited_course
        if code and course and code not in course:
            course = f"{code} {course}"
        title = next((obj[k] for k in TITLE_KEYS if isinstance(obj.get(k), str) and obj.get(k)), None)
        due_raw = next((obj[k] for k in DUE_KEYS if obj.get(k) not in (None, "")), None)
        if title and due_raw is not None:
            due = _coerce_due(due_raw)
            if due is not None:
                st = next((obj[k] for k in STATE_KEYS if k in obj), None)
                yield {"id": assignment_id({**obj, "title": title}, course), "title": title, "course": course,
                       "due": due, "submitted": looks_submitted(st)}
                return  # 本层已消费，不再深入
        for v in obj.values():
            yield from _iter_deadline_records(v, course)
    elif isinstance(obj, list):
        for v in obj:
            yield from _iter_deadline_records(v, inherited_course)


def _coerce_due(v) -> dt.datetime | None:
    if isinstance(v, dict):
        v = v.get("value") or v.get("iso") or v.get("datetime") or v.get("date")
    if isinstance(v, (int, float)) and v > 10**12:  # epoch 毫秒
        return as_shanghai(dt.datetime.fromtimestamp(v / 1000, dt.timezone.utc))
    if isinstance(v, (int, float)) and v > 10**9:  # epoch 秒
        return as_shanghai(dt.datetime.fromtimestamp(v, dt.timezone.utc))
    if not isinstance(v, str) or not v.strip():
        return None
    s = v.strip()
    try:  # ISO 8601（含 +08:00 / Z / 毫秒）
        return as_shanghai(dt.datetime.fromisoformat(s.replace("Z", "+00:00")))
    except ValueError:
        pass
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M", "%Y/%m/%d %H:%M:%S"):
        try:
            return as_shanghai(dt.datetime.strptime(s, fmt))
        except ValueError:
            continue
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s) or re.fullmatch(r"\d{4}/\d{2}/\d{2}", s):
        d = dt.datetime.strptime(s.replace("/", "-"), "%Y-%m-%d")
        return as_shanghai(d + dt.timedelta(hours=23, minutes=59))  # 纯日期按当天死线算
    return None


def _native_deadlines(raw_text: str, state: str = "") -> list[dict] | None:
    """按 campus CLI bb deadlines 的已固化 schema（schemaVersion 1）解析。

    state 为本次拉取的 --submission-state 值，写入条目用于分流：
    日报只收未提交的；分档提醒已提交也发（防状态误标/漏交的保险）。
    返回 None 表示不是该 schema（退回启发式）；返回 [] 是合法空集，
    绝不能当失败处理。
    """
    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError:
        return None
    if not (isinstance(data, dict) and data.get("ok") is True
            and isinstance(data.get("data"), dict)
            and isinstance(data["data"].get("deadlines"), list)):
        return None
    items = []
    if data['data'].get('partial'):
        raise FullModeError('课程读取不完整', 'BB_PARTIAL')
    for d in data["data"]["deadlines"]:
        due = _coerce_due(d.get("dueAt"))
        if not due or not d.get("title"):
            continue
        course = " ".join(str(x) for x in (d.get("courseCode"), d.get("courseName")) if x)
        items.append({"id": assignment_id(d, course), "title": str(d["title"]), "course": course or None,
                      "due": due, "submitted": state == "submitted",
                      "submissionState": state, "source": "cli"})
    return items


def _native_assignments(raw: str, cfg: dict | None = None, state: dict | None = None) -> tuple[list[dict], list[dict]]:
    try:
        payload = json.loads(raw)
    except (TypeError, ValueError):
        raise FullModeError('学校数据格式不兼容', 'BB_READ_FAILED')
    report = payload.get('data', {})
    if payload.get('ok') is not True or not isinstance(report.get('assignments'), list):
        raise FullModeError('学校数据格式不兼容', 'BB_READ_FAILED')
    items, grades, columns = [], [], {}
    for entry in report['assignments']:
        assignment = entry.get('assignment') or {}
        attempt = entry.get('attemptSummary') or {}
        course = ' '.join(str(x) for x in (entry.get('courseCode'), entry.get('courseName')) if x)
        title = assignment.get('title')
        submission = attempt.get('state')
        submitted = True if submission in ('submitted', 'completed') else False if submission in ('not_attempted', 'in_progress') else None
        if submission == 'mixed' and (attempt.get('submittedAttempts', 0) > 0 or attempt.get('completedAttempts', 0) > 0):
            submitted = True
        due_raw = (assignment.get('grading') or {}).get('due')
        due = _coerce_due(due_raw)
        column = assignment_id({'columnId': assignment.get('id')}, course)
        columns[column] = {'due': due, 'hasDue': due_raw not in (None, ''), 'hasState': bool(submission)}
        if due and title:
            items.append({'id': assignment_id({'columnId': assignment.get('id')}, course),
                          'title': title, 'course': course or None, 'due': due,
                          'submitted': submitted, 'submissionState': submission, 'source': 'cli'})
        grade = attempt.get('latestDisplayGradeText')
        if title and grade not in (None, ''):
            grades.append({'title': title, 'course': course, 'displayGrade': grade})
    failures = report.get('failures') or []
    critical = []
    excluded = 0
    start = now(cfg) if cfg else None
    horizon = start + dt.timedelta(days=int(cfg['LOOKAHEAD_DAYS'])) if cfg else None
    for failure in failures:
        column = assignment_id({'columnId': failure.get('columnId')}) if failure.get('columnId') else None
        info = columns.get(column)
        # A missing attempt on an unrelated historic grade column does not invalidate
        # verified deadlines in the requested window. Course-level failures still do.
        if cfg and failure.get('stage') == 'attempts' and info and (
                not info['hasDue'] or info['due'] and not start <= info['due'] <= horizon):
            excluded += 1
        else:
            critical.append(failure)
    if cfg:
        for column, info in columns.items():
            if info['due'] and start <= info['due'] <= horizon and not info['hasState']:
                if not any(str(f.get('columnId')) == column.removeprefix('bb:column:') for f in critical):
                    critical.append({'stage': 'attempts', 'columnId': column.removeprefix('bb:column:'), 'code': 'MISSING_SUBMISSION_STATE'})
    blocked, unscoped = set(), []
    for failure in critical:
        column = assignment_id({'columnId': failure.get('columnId')}) if failure.get('columnId') else None
        info = columns.get(column)
        if cfg and failure.get('stage') == 'attempts' and info and info['due'] and start <= info['due'] <= horizon:
            blocked.add(column)
        else:
            unscoped.append(failure)
    safe = {item['id'] for item in items if cfg and start <= item['due'] <= horizon
            and item['id'] not in blocked and item['submitted'] is not None}
    if unscoped or (blocked and not safe) or report.get('partial') and (not cfg or not failures):
        error = FullModeError('当前作业窗口读取不完整', 'BB_PARTIAL')
        error.details = {
            'coursesScanned': report.get('coursesScanned', 0), 'assignments': len(report['assignments']),
            'excludedOutsideWindow': excluded,
            'failures': [{key: value for key in ('stage', 'status', 'code', 'courseName', 'courseCode', 'columnId')
                          if isinstance((value := failure.get(key)), (str, int, float))}
                         for failure in critical[:64]],
        }
        raise error
    if state is not None:
        state['sourceSummary'] = {'coursesScanned': report.get('coursesScanned', 0),
                                  'assignments': len(report['assignments']), 'excludedOutsideWindow': excluded,
                                  'windowComplete': not blocked, 'selectiveMail': bool(blocked),
                                  'mailSafeIds': sorted(safe),
                                  'unavailableCount': len(blocked)}
    for item in items:
        if item['id'] in blocked:
            item['submitted'] = None
            item['submissionState'] = None
    return items, grades


def cli_login_env(cfg):
    prefix = os.environ.get("BB_PROVIDER_ENV_PREFIX", "CAMPUS")
    return {
        prefix + "_SID": cfg["CAMPUS_SID"],
        prefix + "_PASSWORD": cfg["SCHOOL_PASSWORD"],
        prefix + "_MASTER_PASSWORD": cfg["SCHOOL_PASSWORD"],
    }


def run_full_mode(cfg: dict, state: dict) -> tuple[list[dict], str]:
    """返回 (items, detail)。任何失败抛 FullModeError，由调用方降级。"""

    # Windows 上 npm 装的是 校务 CLI 的 .cmd 文件，subprocess 需要完整路径（shutil 会按 PATHEXT 解析）
    cli_bin = shutil.which(os.environ.get("BB_CLI_COMMAND", "campus-cli"))
    if not cli_bin:
        raise FullModeError("未找到学校 CLI 命令（未安装或不在 PATH）")

    def sh(args: list[str], stdin: str | None = None, timeout: int = 120) -> subprocess.CompletedProcess:
        env = dict(os.environ)
        if cfg["SCHOOL_PASSWORD"]:
            env.update(cli_login_env(cfg))
        return subprocess.run([cli_bin] + args, input=stdin, capture_output=True, text=True,
                              timeout=min(timeout, int(cfg.get("COMMAND_TIMEOUT", "120"))), env=env)

    def get_json(args: list[str]) -> str:
        p = sh(args)
        if p.returncode != 0:
            raise FullModeError('学校数据读取失败', cli_error_code(p))
        return p.stdout

    # 认证退避：连续失败后暂停尝试，避免每小时撞登录
    auth = state.get("auth", {"failures": 0, "until": ""})
    if auth.get('reason') in ('NETWORK_TIMEOUT', 'NETWORK_ERROR', 'BB_PARTIAL', 'BB_READ_FAILED'):
        # A slow data scan is not a rejected password; it must not disable login for 12h.
        auth = {'failures': 0, 'until': ''}
        state['auth'] = auth
    if auth.get("until"):
        until = dt.datetime.fromisoformat(auth["until"])
        if now(cfg) < until:
            raise AuthBackoff(f"认证退避中，至 {auth['until']}")

    if cfg.get('BB_SINGLE_PASS') == '1' and not cfg['BB_DEADLINES_FIXTURE']:
        # One authenticated scan supplies deadlines, submission states and grades.
        # The old three filtered scans repeated every course and attempt request.
        raw = get_json(['bb', 'assignments', '--with-attempts', '--json'])
        items, grade_records = _native_assignments(raw, cfg, state)
        had_grade_baseline = state.get('gradeBaselineReady') or bool(state.get('grades'))
        partial = state.get('sourceSummary', {}).get('selectiveMail') is True
        grades = diff_grades(json.dumps(grade_records), state) if cfg['ENABLE_GRADES'] == '1' and not partial else []
        if cfg['ENABLE_GRADES'] == '1' and not partial:
            state['gradeBaselineReady'] = True
            if not had_grade_baseline:
                grades = []  # First successful read establishes a baseline, not a historical mail blast.
        state['auth'] = {'failures': 0, 'until': ''}
        if partial:
            state['auth']['reason'] = 'BB_PARTIAL'
        return items, '\n'.join(grades)

    days = cfg["LOOKAHEAD_DAYS"]

    def fetch_parts() -> list[tuple[str, str]]:
        # 按提交状态分批拉取（真实输出不含逐条状态字段）：
        # not_attempted/in_progress → 日报 + 分档提醒；submitted → 仅分档提醒（保险复核）。
        return [(st, get_json(["bb", "deadlines", "--json", "--days", str(days),
                               "--submission-state", st]))
                for st in ("not_attempted", "in_progress", "submitted")]

    if cfg["BB_DEADLINES_FIXTURE"]:
        parts = [("", Path(cfg["BB_DEADLINES_FIXTURE"]).read_text(encoding="utf-8"))]
    else:
        try:
            parts = fetch_parts()
        except FullModeError as first:
            # The CLI authenticates from the per-process credential environment.
            # A failed authentication must not be immediately retried via keyring login.
            print(f"[full-mode] {first.code}", file=sys.stderr)
            raise

    items: list[dict] = []
    native_ok = False
    seen_ids: set[str] = set()
    for st, part in parts:
        native = _native_deadlines(part, st)
        if native is None:
            continue
        native_ok = True
        for it in native:
            if it["id"] not in seen_ids:
                seen_ids.add(it["id"])
                items.append(it)
    if not native_ok:
        # 未知 schema：退回启发式解析（老行为），仍解析不出才算失败
        heuristic = _normalize_cli_json("[" + ",".join(part.strip() for _, part in parts) + "]")
        if not heuristic:
            raise FullModeError("campus CLI 输出无法解析（schema 可能已变化）")
        items = heuristic

    # 出分提醒（可选，仅全保真）
    grades_lines = []
    if cfg["ENABLE_GRADES"] == "1":
        raw_g = Path(cfg["BB_GRADES_FIXTURE"]).read_text(encoding="utf-8") if cfg["BB_GRADES_FIXTURE"] \
            else get_json(["bb", "grades", "--json"])
        grades_lines = diff_grades(raw_g, state)

    auth = {"failures": 0, "until": ""}
    state["auth"] = auth
    return items, (grades_lines and "\n".join(grades_lines)) or ""


def _normalize_cli_json(raw: str) -> list[dict]:
    def parse(text: str):
        text = text.strip()
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            objs = []
            for ln in text.splitlines():  # 容忍 JSONL
                ln = ln.strip()
                if ln.startswith("{") and ln.endswith("}"):
                    try:
                        objs.append(json.loads(ln))
                    except json.JSONDecodeError:
                        pass
            return objs or None
    data = parse(raw)
    if data is None:
        return []
    items = []
    for rec in _iter_deadline_records(data):
        ident = rec["id"] or f"cli-{abs(hash((rec['title'], rec['due'].isoformat())))}"
        items.append({"id": ident, "title": rec["title"], "course": rec["course"],
                      "due": rec["due"], "submitted": rec["submitted"], "source": "cli"})
    return items


def diff_grades(raw: str, state: dict) -> list[str]:
    lines = []
    seen: dict = state.setdefault("grades", {})
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return lines

    def walk(o, inherited_course=None):
        if isinstance(o, dict):
            score = next((o[k] for k in ("score", "grade", "points", "displayGrade", "finalGrade")
                          if isinstance(o.get(k), (str, int, float))), None)
            title = next((o[k] for k in ("title", "name", "assignment", "column") if isinstance(o.get(k), str)), None)
            course = next((o[k] for k in ("course", "courseName", "course_name") if isinstance(o.get(k), str)),
                          None) or inherited_course
            if score is not None and title:
                key = f"{course or ''}|{title}"
                val = str(score)
                if seen.get(key) != val:
                    if seen.get(key) is not None:
                        lines.append(f"[{course or '?'}] {title}: {seen[key]} → {val}")
                    else:
                        lines.append(f"[{course or '?'}] {title}: {val}")
                    seen[key] = val
                return
            for v in o.values():
                walk(v, course)
        elif isinstance(o, list):
            for v in o:
                walk(v, inherited_course)
    walk(data)
    return lines


# ---------------------------------------------------------------- 状态

def load_state() -> dict:
    if STATE_PATH.exists():
        try:
            return json.loads(STATE_PATH.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            pass
    return {"sent": {}, "grades": {}, "auth": {"failures": 0, "until": ""}}


def save_state(state: dict) -> None:
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    temporary = STATE_PATH.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(temporary, STATE_PATH)


# ---------------------------------------------------------------- 提醒逻辑

def upcoming(items: list[dict], n: dt.datetime, lookahead_days: int) -> list[dict]:
    horizon = n + dt.timedelta(days=lookahead_days)
    return sorted((i for i in items if n <= i["due"] <= horizon),
                  key=lambda i: i["due"])


def pick_escalations(items: list[dict], state: dict, n: dt.datetime, tiers: list[int]) -> list[dict]:
    """跨入某档窗口边界且从未就该 (作业, 截止时刻, 档位) 提醒过的条目。

    档位按小时降序解释为 (下一档, 本档] 的区间，如 48/24/12：
    (24,48] 触发 48h 档，(12,24] 触发 24h 档，(0,12] 触发 12h 档——
    每条作业在每个区间最多提醒一次，deadline 顺延则因截止时刻变化重新触发。
    """
    chosen, sent = [], state.setdefault("sent", {})
    for old_key, value in list(sent.items()):
        match = re.search(r'^esc:ics:.*_blackboard\.platform\.gradebook2\.GradableItem-_(\d+)_.*?:(\d{4}-\d{2}-\d{2}T.*:\d+h)$', old_key)
        if match:
            sent.setdefault('esc:bb:column:' + match.group(1) + ':' + match.group(2), value)
    title_counts = {}
    for item in items:
        title_counts[item['title']] = title_counts.get(item['title'], 0) + 1
    ordered = sorted(set(tiers), reverse=True)
    for item in items:  # 已提交的也提醒（邮件中标注），防 BB 状态误标或漏交
        hours_left = (item["due"] - n).total_seconds() / 3600
        for idx, tier in enumerate(ordered):
            lower = ordered[idx + 1] if idx + 1 < len(ordered) else 0
            if lower < hours_left <= tier:
                key = f"esc:{item['id']}:{item['due'].isoformat()}:{tier}h"
                legacy = f"esc:t:{item['title']}:{item['due'].isoformat()}:{tier}h"
                if title_counts[item['title']] == 1 and legacy in sent:
                    sent[key] = sent[legacy]
                if key not in sent:
                    sent[key] = n.date().isoformat()
                    chosen.append(item)
                break
    return chosen


def digest_key_today(n: dt.datetime) -> str:
    return f"dig:{n.date().isoformat()}"


# ---------------------------------------------------------------- 邮件

def fmt_due(d: dt.datetime) -> str:
    return d.strftime("%m-%d %H:%M")


def countdown(due: dt.datetime, n: dt.datetime) -> str:
    delta = due - n
    hours = delta.total_seconds() / 3600
    if hours < 1:
        return f"{max(0, int(delta.total_seconds() // 60))} 分钟"
    if hours < 24:
        return f"{hours:.1f} 小时"
    return f"{hours / 24:.1f} 天"


def render_email(mode: str, items: list[dict], n: dt.datetime, degraded: bool,
                 grades_note: str) -> tuple[str, str, str]:
    """Concise plain/HTML mail: assignment, due time, remaining time and submission state."""
    if mode == 'grades':
        subject = 'Blackboard 成绩更新'
    elif mode == 'escalate' and items:
        first = min(items, key=lambda item: item['due'])
        label = ((first.get('course') or '') + ' ' + first['title']).strip()
        subject = '作业提醒：' + label + (f' 等{len(items)}项' if len(items) > 1 else '')
    else:
        subject = f'作业汇总：{len(items)}项'
    blocks = []
    for item in items:
        label = ' · '.join(str(x) for x in [item.get('course'), item['title']] if x)
        lines = [label, f"截止 {fmt_due(item['due'])}，剩余 {countdown(item['due'], n)}"]
        if item.get('submitted') is True:
            lines.append('已提交，请复核')
        elif item.get('submitted') is False:
            lines.append('未提交')
        blocks.append('\n'.join(lines))
    if grades_note:
        blocks.append(grades_note)
    if degraded:
        blocks.append('日历数据，提交状态未知。')
    plain = '\n\n'.join(blocks)
    html = '<div>' + ''.join('<p>' + escape(block).replace('\n', '<br>') + '</p>' for block in blocks) + '</div>'
    return subject, html, plain


def send_mail(cfg: dict, subject: str, html: str, plain: str) -> None:
    msg = MIMEMultipart("alternative")
    msg["Subject"] = subject
    msg["From"] = formataddr((cfg['FROM_NAME'], cfg['FROM_ADDR'] or cfg['SMTP_USER']))
    msg["To"] = cfg["MAIL_TO"] or cfg["SMTP_USER"]
    msg.attach(MIMEText(plain, "plain", "utf-8"))
    msg.attach(MIMEText(html, "html", "utf-8"))
    with smtplib.SMTP_SSL(cfg["SMTP_HOST"], int(cfg["SMTP_PORT"]), timeout=60) as s:
        s.login(cfg["SMTP_USER"], cfg["SMTP_PASS"])
        s.sendmail(cfg["SMTP_USER"], [msg["To"]], msg.as_string())


# ---------------------------------------------------------------- 主流程

def acquire_items(cfg: dict, state: dict) -> tuple[list[dict], bool, str]:
    """返回 (items, degraded, grades_note)。全保真失败自动降级 ICS。"""
    # Old summaries must not authorize mail after a later whole-source failure.
    state.pop('sourceSummary', None)
    if cfg["SCHOOL_PASSWORD"] or cfg["BB_DEADLINES_FIXTURE"]:
        try:
            items, grades_note = run_full_mode(cfg, state)
            return items, state.get('sourceSummary', {}).get('selectiveMail') is True, grades_note
        except AuthBackoff:
            pass  # Keep the original retry deadline; do not perpetually extend it.
        except Exception as e:  # noqa: BLE001 —— 任何失败都降级，降级层永不抛
            code = 'NETWORK_TIMEOUT' if isinstance(e, subprocess.TimeoutExpired) else getattr(e, 'code', 'BB_READ_FAILED')
            print(f"[full-mode] {code}", file=sys.stderr)
            auth = state.setdefault("auth", {"failures": 0, "until": ""})
            if code in ('AUTHENTICATION_FAILED', 'CAS_INTERACTIVE_CHALLENGE_REQUIRED'):
                auth['failures'] = int(auth.get('failures', 0)) + 1
            else:
                auth['failures'] = 0
                auth['until'] = ''
            auth['reason'] = code
            auth['details'] = getattr(e, 'details', {})
            if auth["failures"] >= AUTH_BACKOFF_AFTER_FAILS:
                auth["until"] = (now(cfg) + dt.timedelta(hours=AUTH_BACKOFF_HOURS)).isoformat()
                print(f"[full-mode] 连续失败 {auth['failures']} 次，认证退避至 {auth['until']}", file=sys.stderr)
    if not cfg["ICS_URL"]:
        raise SystemExit("既无认证通道又无 ICS_URL，无法获取数据（检查 Secrets）")
    text = fetch_ics(cfg["ICS_URL"])
    return parse_ics(text), True, ""


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--mode", choices=["escalate", "digest"], required=True)
    ap.add_argument("--dry-run", action="store_true", help="打印邮件而不发送（状态不落盘）")
    args = ap.parse_args()

    cfg = load_env()
    for req in ("SMTP_USER", "SMTP_PASS"):
        if not cfg[req] and not args.dry_run:
            raise SystemExit(f"缺少 {req}（Secrets 未配置？）")

    state = load_state()
    n = now(cfg)
    items, degraded, grades_note = acquire_items(cfg, state)
    if degraded and cfg['SCHOOL_PASSWORD']:
        print('[school-login] 学校登录未完成，本轮邮件暂停')
        if not args.dry_run:
            save_state(state)
        return 0
    items = upcoming(items, n, int(cfg["LOOKAHEAD_DAYS"]))

    if args.mode == "escalate":
        tiers = [int(t) for t in cfg["TIER_HOURS"].split(",") if t.strip()]
        chosen = pick_escalations(items, state, n, tiers)  # 含已提交（保险复核）
        if not chosen and not grades_note:
            print(f"[escalate] {n:%F %T} 无新增进入窗口的条目（窗口内共 {len(items)} 项在跟踪）")
            if not args.dry_run:
                save_state(state)  # 顺带持久化认证退避等状态
            return 0
        subject, html, plain = render_email("escalate" if chosen else "grades", chosen, n, degraded, grades_note)
    else:
        items = [i for i in items if not i["submitted"]]  # 日报只看未提交
        key = digest_key_today(n)
        if key in state.get("sent", {}) and not args.dry_run and not grades_note:
            print(f"[digest] {key} 已发送过，跳过")
            return 0
        if not items and not grades_note:
            print(f"[digest] 窗口内无临近作业，跳过发信")
            if not args.dry_run:
                state.setdefault("sent", {})[key] = n.date().isoformat()
                save_state(state)
            return 0
        subject, html, plain = render_email("digest", items, n, degraded, grades_note)
        state.setdefault("sent", {})[key] = n.date().isoformat()

    if args.dry_run:
        print("=" * 60, f"\nDRY-RUN [{args.mode}] degraded={degraded}\nSubject: {subject}\n")
        print(plain)
        print("=" * 60)
        return 0

    send_mail(cfg, subject, html, plain)
    save_state(state)
    print(f"[{args.mode}] 已发送: {subject}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
