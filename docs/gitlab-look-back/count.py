"""Counts what PLAN.md asks for, from the CSV files next to it. Usage: python count.py"""
import collections
import csv
from datetime import datetime, timedelta
from pathlib import Path

HERE = Path(__file__).parent


def read(name):
    with (HERE / name).open(encoding='utf-8', newline='') as f:
        return list(csv.DictReader(f))


needs = collections.defaultdict(set)
for r in read('service-map.csv'):
    needs[r['service']].add(r['needs'])


def everything(service, seen=None):
    seen = seen or {service}
    for n in needs.get(service, ()):
        if n not in seen:
            seen.add(n)
            everything(n, seen)
    return seen


users = collections.defaultdict(set)
for s in set(needs) | {n for v in needs.values() for n in v}:
    for part in everything(s):
        users[part].add(s)

changes = []
for r in read('changes.csv'):
    start = datetime.fromisoformat(r['start_utc'])
    changes.append(dict(id=r['change'], start=start, end=start + timedelta(minutes=int(r['minutes'])), minutes=int(r['minutes']), aborted=r['aborted'] == '1',
                        services=set(r['services'].split()), clusters=set(r['database_clusters'].split()), stops=r['says_something_stops'] == '1', title=r['title']))
owners = {frozenset((r['change_a'], r['change_b'])): r['owners'] for r in read('same-owner.csv')}


def needs_both(a, b):
    return any(users.get(p, {p}) & users.get(q, {q}) for p in a['services'] for q in b['services'])


def count(label, group):
    group = sorted(group, key=lambda c: (c['start'], int(c['id'])))
    pairs = [(a, b) for i, a in enumerate(group) for b in group[i + 1:] if b['start'] < a['end']]
    shared = [p for p in pairs if needs_both(*p)]
    same = [p for p in pairs if p[0]['clusters'] & p[1]['clusters']]
    print(f"{label}\n  changes {len(group)}\n  pairs that overlap {len(pairs)}, with different owners {sum(owners[frozenset((a['id'], b['id']))] == 'different' for a, b in pairs)}"
          f"\n  pairs that name the same service {sum(bool(a['services'] & b['services']) for a, b in pairs)}"
          f"\n  pairs with a service that needs both {len(shared)}"
          f"\n  of those, both changes stop something {sum(a['stops'] and b['stops'] for a, b in shared)}"
          f"\n  pairs on the same database cluster {len(same)}: {', '.join(a['id'] + ' and ' + b['id'] for a, b in same) or 'none'}")


kept = [c for c in changes if not c['aborted']]
count('Changes of 24 hours or less', [c for c in kept if c['minutes'] <= 1440])
count('Changes of any length', kept)
count('24 hours or less, with the aborted ones', [c for c in changes if c['minutes'] <= 1440])
steps = [r for r in read('overlap-step.csv') if r['risky'] == '1' and r['complete'] == '1']
print(f"The step that asks a person to confirm there is no overlap\n  completed risky changes that carried it {len(steps)}, left unticked {sum(r['overlap_step_ticked'] == '0' for r in steps)}")
