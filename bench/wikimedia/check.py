"""Recounts every figure of run.js by another route: minute by minute, without the Last Path engine.

    python check.py        compares with results.json and exits with 1 if any figure differs

It shares only the two input files with run.js. A pool is a list of minutes; a minute holds the servers that are out.
"""
import collections
import csv
import datetime as dt
import json
import random
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
BASE = dt.datetime(2025, 11, 1)
DAY = 1440


def minute(text):
    shape = '%Y-%m-%dT%H:%MZ' if 'T' in text else '%Y-%m-%d'
    return int((dt.datetime.strptime(text, shape) - BASE).total_seconds() // 60)


results = json.loads((HERE / 'results.json').read_text(encoding='utf-8'))
first, stop = map(minute, results['period'])
spells = json.loads((HERE / 'data' / 'pools.json').read_text(encoding='utf-8'))
listed = collections.defaultdict(dict)          # day -> pool -> (minimum, servers)
for s in spells:
    for day in range(minute(s['from']) // DAY, minute(s['to']) // DAY):
        listed[day][s['pool']] = (s['k'], frozenset(s['servers']))
edge_low, edge_high = min(listed), max(listed)
jobs = collections.defaultdict(list)
for row in csv.DictReader(open(HERE / 'data' / 'jobs.csv', encoding='utf-8')):
    jobs[row['reading']].append((minute(row['start_utc']), minute(row['end_utc']), row['server']))


def settled(pool, server, day):
    """Listed on each of the 14 days before and after, as far as the map reaches."""
    span = range(max(edge_low, day - 14), min(edge_high, day + 13) + 1)
    return all(server in listed[d].get(pool, (0, ()))[1] for d in span)


def count(work, keep=None, largest=None):
    by_minute = collections.defaultdict(lambda: collections.defaultdict(set))   # pool -> minute -> jobs that are out
    mapped = set()
    for n, (start, end, server) in enumerate(work):
        for day in range(start // DAY, (end - 1) // DAY + 1):
            for pool, (k, servers) in listed[day].items():
                if server not in servers or (largest and len(servers) > largest):
                    continue
                mapped.add(n)
                if len(servers) > 1 and (keep is None or keep(pool, server, day)):
                    for m in range(max(start, day * DAY), min(end, (day + 1) * DAY)):
                        by_minute[pool][m].add(n)
    out = collections.Counter(jobs=len(mapped))
    pairs, same = set(), set()
    day_jobs = collections.defaultdict(list)
    for n in mapped:
        for day in range(work[n][0] // DAY, (work[n][1] - 1) // DAY + 1):
            day_jobs[day].append(n)
    for day, group in day_jobs.items():
        here = [n for n in group if any(work[n][2] in servers and not (largest and len(servers) > largest)
                                        for _, servers in listed[day].values())]
        for i, a in enumerate(here):
            for b in here[i + 1:]:
                if work[a][2] != work[b][2] and work[a][0] < work[b][1] and work[b][0] < work[a][1]:
                    pairs.add((min(a, b), max(a, b)))
    matter = set()
    for pool, minutes in by_minute.items():
        before = {'belowFloor': None, 'noSpare': None}
        for m in sorted(minutes):
            down = minutes[m]
            k, servers = listed[m // DAY][pool]
            spare = len(servers) - k
            if len(down) > 1:
                same.update((a, b) for a in down for b in down if a < b)
            out_now = len({work[n][2] for n in down})       # in the shuffled years one server can hold two jobs
            if out_now < 2 or spare < 1 or out_now < spare:
                continue
            state = 'belowFloor' if out_now > spare else 'noSpare'
            out[state + 'Minutes'] += 1
            out[state] += before[state] != m - 1
            before[state] = m
            matter.update((a, b) for a in down for b in down if a < b)
    out.update(overlappingPairs=len(pairs), samePoolPairs=len(same), pairsThatMatter=len(matter))
    return out


bad = 0
for reading, work in jobs.items():
    said = results['readings'][reading]
    mine, calm = count(work), count(work, settled)
    for key in ('jobs', 'overlappingPairs', 'samePoolPairs', 'pairsThatMatter', 'belowFloor', 'belowFloorMinutes', 'noSpare', 'noSpareMinutes'):
        ok = said[key] == mine[key]
        bad += not ok
        print(reading, key, said[key], mine[key], 'ok' if ok else 'DIFFERENT')
    for key, value in said['withoutServersBeingAddedOrRetired'].items():
        ok = value == calm[key]
        bad += not ok
        print(reading, 'settled servers,', key, value, calm[key], 'ok' if ok else 'DIFFERENT')

    small = count(work, largest=100)
    for key, value in said['poolsUpTo100Servers'].items():
        ok = value == small[key]
        bad += not ok
        print(reading, 'pools up to 100 servers,', key, value, small[key], 'ok' if ok else 'DIFFERENT')

# Chance, with other random numbers: the means must agree within the noise of 200 draws.
rng, work, totals = random.Random(7), jobs['main'], collections.defaultdict(list)
same_kind = collections.defaultdict(list)
for day in range(first // DAY, stop // DAY):
    date = BASE + dt.timedelta(days=day)
    same_kind[date.year, date.month, date.weekday() > 4].append(day)
for _ in range(200):
    moved = []
    for start, end, server in work:
        date = BASE + dt.timedelta(days=start // DAY)
        day = rng.choice(same_kind[date.year, date.month, date.weekday() > 4])
        moved.append((day * DAY + start % DAY, day * DAY + start % DAY + end - start, server))
    drawn = count(moved)
    totals['belowFloor'].append(drawn['belowFloor'])
    totals['noSpare'].append(drawn['noSpare'])
for key, values in totals.items():
    mean = sum(values) / len(values)
    error = (sum((v - mean) ** 2 for v in values) / (len(values) - 1) / len(values)) ** 0.5
    said = results['readings']['main']['chance'][key]['mean']
    ok = abs(said - mean) <= 4 * error + 1e-9
    bad += not ok
    print('chance', key, round(said, 2), round(mean, 2), 'standard error', round(error, 2), 'ok' if ok else 'DIFFERENT')
print('differences:', bad)
sys.exit(bad > 0)
