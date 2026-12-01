"""Isolated adapter around the original notifier. JSON stdin/stdout; no shared state files."""
import base64
import contextlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import smtplib
import socket
import ssl
import checker
import mail_batch


def stored_session(config_root):
    session = {}
    total = 0
    if config_root.exists():
        for path in config_root.rglob('*.json'):
            if path.is_symlink() or not path.is_file():
                continue
            content = path.read_bytes()
            total += len(content)
            if total > 1024 * 1024:
                raise ValueError('Session exceeds limit')
            session[str(path.relative_to(config_root)).replace('\\', '/')] = base64.b64encode(content).decode()
    return session


def run(data):
    op = data.get('op', 'sync')
    if op in ('send', 'smtp-check'):
        if op == 'send':
            mail = mail_batch.filter_queued_mail(data['mail'], set(data.get('archivedAssignmentIds', [])))
            if mail is None:
                return {'suppressed': True}
        cfg = dict(checker.DEFAULTS)
        cfg.update(data['smtp'])
        # Pin the Node-validated public address while retaining TLS hostname checks.
        class PinnedSMTP(smtplib.SMTP):
            def _get_socket(self, host, port, timeout):
                return socket.create_connection((cfg['ADDRESS'], port), timeout)
        class PinnedSSL(smtplib.SMTP_SSL):
            def _get_socket(self, host, port, timeout):
                raw = socket.create_connection((cfg['ADDRESS'], port), timeout)
                return ssl.create_default_context().wrap_socket(raw, server_hostname=host)
        original_ssl = checker.smtplib.SMTP_SSL
        def transport(host, port, timeout=30):
            if int(port) == 587:
                client = PinnedSMTP(host, port, timeout=min(timeout, 30))
                client.starttls(context=ssl.create_default_context())
                return client
            return PinnedSSL(host, port, timeout=min(timeout, 30))
        checker.smtplib.SMTP_SSL = transport
        try:
            if op == 'smtp-check':
                with transport(cfg['SMTP_HOST'], int(cfg['SMTP_PORT'])) as client:
                    client.login(cfg['SMTP_USER'], cfg['SMTP_PASS'])
            else:
                checker.send_mail(cfg, mail['subject'], mail['html'], mail['plain'])
        finally:
            checker.smtplib.SMTP_SSL = original_ssl
        return {'authenticated': True} if op == 'smtp-check' else {'accepted': True}
    with tempfile.TemporaryDirectory(prefix='bb-user-') as directory:
        # Keep each user’s CLI state in an isolated temporary directory.
        os.environ['XDG_CONFIG_HOME'] = directory
        prefix = os.environ.get('BB_PROVIDER_ENV_PREFIX', 'CAMPUS')
        os.environ[prefix + '_DISABLE_UPDATE_CHECK'] = '1'
        config_root = Path(directory) / Path(os.environ.get('BB_CLI_STATE_DIR', 'campus-cli')).name
        for name, encoded in data.get('session', {}).items():
            relative = Path(name)
            if relative.is_absolute() or '..' in relative.parts:
                raise ValueError('Invalid stored session path')
            target = config_root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(base64.b64decode(encoded, validate=True))
        cfg = dict(checker.DEFAULTS)
        cfg.update(data.get('config', {}))
        cfg['COMMAND_TIMEOUT'] = '120'
        cfg['BB_SINGLE_PASS'] = '1'
        if op == 'auth-check':
            executable = checker.shutil.which(os.environ.get('BB_CLI_COMMAND', 'campus-cli'))
            if not executable:
                return {'authenticated': False, 'reason': 'CLI_MISSING', 'session': {}}
            env = dict(os.environ)
            env.update(checker.cli_login_env(cfg))
            try:
                result = checker.subprocess.run([executable, 'auth', 'check', '--service', 'bb', '--json'],
                    capture_output=True, text=True, encoding='utf-8', env=env, timeout=45)
                try:
                    output = json.loads(result.stdout)
                except ValueError:
                    output = {}
                authenticated = result.returncode == 0 and output.get('data', {}).get('authenticated') is True
                return {'authenticated': authenticated, 'reason': '' if authenticated else checker.cli_error_code(result),
                        'session': stored_session(config_root) if authenticated else {}}
            except checker.subprocess.TimeoutExpired:
                return {'authenticated': False, 'reason': 'NETWORK_TIMEOUT', 'session': {}}
        def calendar(_url):
            if data.get('icsText') is None:
                raise ValueError('Calendar unavailable')
            return data['icsText']
        checker.fetch_ics = calendar
        state = data.get('state') or {'sent': {}, 'grades': {}, 'auth': {'failures': 0, 'until': ''}}
        # Original CLI diagnostics can include private fields; never forward them.
        with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
            items, degraded, grades = checker.acquire_items(cfg, state)
        now = checker.now(cfg)
        items = checker.upcoming(items, now, int(cfg['LOOKAHEAD_DAYS']))
        mails = []
        next_mail_at = None
        summary = state.get('sourceSummary', {})
        safe_ids = set(summary.get('mailSafeIds') or [])
        partial_mail = bool(cfg['SCHOOL_PASSWORD'] and degraded and summary.get('selectiveMail') is True and safe_ids)
        mail_allowed = not cfg['SCHOOL_PASSWORD'] or not degraded or partial_mail
        mail_items = [item for item in items if item['id'] in safe_ids] if partial_mail else items
        archived_ids = set(data.get('archivedAssignmentIds', []))
        if archived_ids:
            mail_items = [item for item in mail_items if item['id'] not in archived_ids]
        if data.get('enabled') and mail_allowed:
            mails, next_mail_at = mail_batch.plan(mail_items, state, now,
                [int(x) for x in cfg['TIER_HOURS'].split(',')], data.get('digestTime', '08:00'),
                degraded=degraded and not partial_mail, partial=partial_mail, grades=grades)
        session = stored_session(config_root)
        for item in items:
            item['due'] = item['due'].isoformat()
        reason = state.get('auth', {}).get('reason', '')
        if cfg['SCHOOL_PASSWORD'] and degraded and not reason:
            reason = 'AUTH_BACKOFF' if state.get('auth', {}).get('until') else 'BB_READ_FAILED'
        return {'items': items, 'degraded': degraded, 'state': state, 'session': session, 'mails': mails,
                'schoolReason': reason if cfg['SCHOOL_PASSWORD'] and degraded else '', 'mailPaused': not mail_allowed,
                'partialMail': partial_mail, 'nextMailAt': next_mail_at}


if __name__ == '__main__':
    try:
        value = json.loads(sys.stdin.read(4 * 1024 * 1024))
        result = run(value)
        print(json.dumps({'ok': True, 'result': result}, ensure_ascii=False))
    except Exception as error:
        # No raw error text, credentials, cookies, calendar URL or CLI output escapes.
        print(json.dumps({'ok': False, 'code': 'SMTP_FAILED' if 'value' in locals() and value.get('op') == 'send' else 'BB_SYNC_FAILED',
                          'errorType': type(error).__name__}))
        sys.exit(1)
