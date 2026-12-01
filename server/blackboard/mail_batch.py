"""Plan notifications using the first trigger plus one fixed hour, without waiting."""
import datetime as dt
import checker

WINDOW = dt.timedelta(hours=1)


def render_mail(items, kinds, now, degraded, partial, notes):
    mode = 'escalate' if 'escalate' in kinds else 'digest' if items else 'grades'
    subject, html, plain = checker.render_email(mode, items, now, degraded, notes)
    if 'digest' in kinds:
        label = '作业提醒与汇总' if 'escalate' in kinds else '作业汇总'
        subject = ('已核实' if partial else '') + label + f'：{len(items)}项'
    if notes and items:
        subject += ' · 成绩更新'
    return {'subject': subject, 'html': html, 'plain': plain}


def filter_queued_mail(mail, archived_ids):
    if not archived_ids:
        return mail
    detail = mail.get('render')
    if detail is None:
        # Older jobs have no reliable assignment membership. Never send an
        # unidentifiable assignment reminder once any assignments are muted.
        return mail if mail.get('kind') == 'grades' else None
    remaining = [item for item in detail['items'] if item['id'] not in archived_ids]
    if len(remaining) == len(detail['items']):
        return mail
    if not remaining and not detail['notes']:
        return None
    ids = {item['id'] for item in remaining}
    kinds = {kind for kind, members in detail['groups'].items() if ids.intersection(members)}
    if detail['notes']:
        kinds.add('grades')
    items = [{**item, 'due': dt.datetime.fromisoformat(item['due'])} for item in remaining]
    return render_mail(items, kinds, dt.datetime.fromisoformat(detail['at']),
                       detail['degraded'], detail['partial'], detail['notes'])


def plan(items, state, now, tiers, digest_time, degraded=False, partial=False, grades=''):
    working = {'sent': dict(state.setdefault('sent', {}))}
    before = set(working['sent'])
    current = checker.pick_escalations(items, working, now, tiers)
    events = []
    for item in current:
        prefix = f"esc:{item['id']}:{item['due'].isoformat()}:"
        keys = sorted(key for key in working['sent'] if key not in before and key.startswith(prefix))
        events.append({'at': now, 'keys': keys, 'kind': 'escalate', 'items': [item]})
    title_counts = {}
    for item in items:
        title_counts[item['title']] = title_counts.get(item['title'], 0) + 1
    for item in items:
        for tier in sorted(set(tiers), reverse=True):
            at = item['due'] - dt.timedelta(hours=tier)
            key = f"esc:{item['id']}:{item['due'].isoformat()}:{tier}h"
            legacy = f"esc:t:{item['title']}:{item['due'].isoformat()}:{tier}h"
            if title_counts[item['title']] == 1 and legacy in working['sent']:
                working['sent'].setdefault(key, working['sent'][legacy])
            if at > now and key not in working['sent']:
                events.append({'at': at, 'keys': [key], 'kind': 'escalate', 'items': [item]})
    hour, minute = map(int, digest_time.split(':'))
    for day in (0, 1):
        scheduled = (now + dt.timedelta(days=day)).replace(hour=hour, minute=minute, second=0, microsecond=0)
        key = checker.digest_key_today(scheduled)
        if key in working['sent']:
            continue
        pending = [item for item in items if not item.get('submitted') and item['due'] >= max(now, scheduled)]
        if pending:
            events.append({'at': max(now, scheduled), 'keys': [key], 'kind': 'digest', 'items': pending})
        elif scheduled <= now and not partial:
            working['sent'][key] = now.date().isoformat()
    if grades:
        key = 'grades:' + checker.hashlib.sha256(grades.encode()).hexdigest()
        if key not in working['sent']:
            events.append({'at': now, 'keys': [key], 'kind': 'grades', 'items': [], 'grades': grades})
    events.sort(key=lambda event: (event['at'], event['kind'], event['keys']))
    mails = []
    while events and events[0]['at'] <= now:
        anchor = events[0]['at']
        cut = 0
        while cut < len(events) and events[cut]['at'] <= anchor + WINDOW:
            cut += 1
        batch, events = events[:cut], events[cut:]
        keys = sorted({key for event in batch for key in event['keys']})
        unique = {(item['id'], item['due']): item for event in batch for item in event['items']}
        chosen = sorted(unique.values(), key=lambda item: (item['due'], item['id']))
        kinds = {event['kind'] for event in batch}
        kind = next(iter(kinds)) if len(kinds) == 1 else 'combined'
        notes = '\n'.join(dict.fromkeys(event['grades'] for event in batch if event.get('grades')))
        groups = {kind: sorted({item['id'] for event in batch if event['kind'] == kind
                                for item in event['items']}) for kind in kinds}
        detail = {'items': [{**item, 'due': item['due'].isoformat()} for item in chosen],
                  'groups': groups, 'notes': notes, 'at': now.isoformat(),
                  'degraded': degraded, 'partial': partial}
        mails.append({'id': '|'.join(keys), 'kind': kind, 'plannedAt': anchor.isoformat(),
                      'render': detail, **render_mail(chosen, kinds, now, degraded, partial, notes)})
        for key in keys:
            working['sent'][key] = now.date().isoformat()
    state['sent'] = working['sent']
    return mails, events[0]['at'].isoformat() if events else None
