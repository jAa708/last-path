"""Turn the public log and the public configuration into two small files: data/jobs.csv and data/pools.json.

    python collect.py <folder with the saved log pages> <bare clone of operations/puppet>
    python collect.py <folder with the saved log pages> --batches     how many findings were one person's batch

The log pages are the wikitext of "Server Admin Log/Archive 100" to "112", saved as arch_100.txt to arch_112.txt.
Needs PyYAML. Operator names are used in memory to match a start with its end. They are not written anywhere.
"""
import collections
import csv
import datetime as dt
import json
import math
import re
import subprocess
import sys
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
FROM, TO = dt.datetime(2025, 12, 1), dt.datetime(2026, 12, 1)
LIMIT = dt.timedelta(hours=24)
REPOOL = dt.timedelta(days=7)
ENTRY = re.compile(r'\*\s*(\d\d):(\d\d)\s+(\S+?):\s+(START|END \((\w+)\)|DONE \((\w+)\))\s+-\s+Cookbook\s+(\S+)\s*(.*)')
DAY = re.compile(r'==\s*(\d{4}-\d\d-\d\d)\s*==')
HOST = r'[a-zA-Z][\w-]*(?:\[[\d,-]+\][\w-]*)*(?:\.[a-z0-9-]+)*'
SHAPES = {
    'sre.hosts.reboot-single': re.compile(rf'for host ({HOST})'),
    'sre.hosts.reimage': re.compile(rf'for host ({HOST})'),
    'sre.ganeti.reboot-vm': re.compile(rf'for VM ({HOST})'),
}
USED = {*SHAPES, 'sre.hardware.upgrade-firmware', 'sre.k8s.pool-depool-node', 'sre.hosts.downtime', 'sre.hosts.remove-downtime'}
MAIN = {**{k: k.split('.')[-1] for k in SHAPES}, 'sre.hardware.upgrade-firmware': 'upgrade-firmware'}


def expand(text):
    """cp[4037-4039].ulsfo.wmnet,db1001 -> short host names."""
    out, depth, part = [], 0, ''
    for ch in text + ',':
        if ch == ',' and depth == 0:
            if part.strip():
                out.append(part.strip())
            part = ''
            continue
        depth += {'[': 1, ']': -1}.get(ch, 0)
        part += ch
    names = []
    for item in out:
        found = re.search(r'\[([\d,-]+)\]', item)
        if not found:
            names.append(item.split('.')[0])
            continue
        for bit in found[1].split(','):
            low, _, high = bit.partition('-')
            for n in range(int(low), int(high or low) + 1):
                names += expand(item[:found.start()] + str(n).zfill(len(low)) + item[found.end():])
    return names


def read_log(folder):
    entries, counts = [], collections.Counter()
    for number in range(100, 113):
        day, block = None, []
        for line in (Path(folder) / f'arch_{number}.txt').read_text(encoding='utf-8').splitlines():
            head = DAY.match(line)
            if head:
                day = dt.datetime.strptime(head[1], '%Y-%m-%d')
                continue
            found = ENTRY.match(line)
            if found and day:
                block.append((day.replace(hour=int(found[1]), minute=int(found[2])), found[3], found[4].split()[0], found[7],
                              re.sub(r'</?nowiki>|\(exit_code=\d+\)\s*', '', found[8]).strip()))
                counts['entries'] += 1
        entries += reversed(block)      # the pages list the newest entry first
    entries.sort(key=lambda e: e[0])    # stable: keeps the order inside a minute
    return entries, counts


def match_runs(entries, counts):
    """A start pairs with the next end of the same operator, job type and text."""
    open_runs, runs = collections.defaultdict(list), []
    for when, who, mark, kind, text in entries:
        key = (who, kind, text)
        if mark == 'START':
            open_runs[key].append(when)
        elif mark == 'END' and open_runs[key]:
            runs.append((kind, text, open_runs[key].pop(0), when))
        elif mark == 'END':
            counts[f'end without a start: {kind}'] += 1
    for (_, kind, _), left in open_runs.items():
        counts[f'start without an end: {kind}'] += len(left)
    return runs


def main_jobs(runs, counts):
    jobs, depools, pools = [], [], collections.defaultdict(list)
    for kind, text, start, end in runs:
        if kind in SHAPES:
            found = SHAPES[kind].match(text)
            hosts = expand(found[1]) if found else []
        elif kind == 'sre.hardware.upgrade-firmware':
            hosts = expand(re.sub(r"^upgrade firmware for hosts |[\['\] ]", '', text) if '[\'' in text
                           else text.replace('upgrade firmware for hosts ', '').split(' ')[0])
        elif kind == 'sre.k8s.pool-depool-node':
            found = re.match(rf'(pool|depool) for host ((?:{HOST},?)+)', text)
            if not found:
                counts['unread text: ' + kind] += 1
                continue
            for host in expand(found[2]):
                depools.append((host, end)) if found[1] == 'depool' else pools[host].append(start)
            continue
        else:
            continue
        if len(hosts) != 1:
            counts[f'names {"several servers" if hosts else "no server"}: {kind}'] += 1
            continue
        jobs.append((MAIN[kind], hosts[0], start, end))
    for host, start in depools:
        back = min((t for t in pools[host] if t >= start), default=None)
        if back is None or back - start > REPOOL:
            counts['depool with no pool within 7 days'] += 1
        else:
            jobs.append(('depooled', host, start, back))
    return jobs


def booked_windows(entries, counts):
    booked, ended = [], collections.defaultdict(list)
    for when, _, mark, kind, text in entries:
        if kind == 'sre.hosts.remove-downtime' and mark != 'START':
            for host in expand(re.sub(r'^for ', '', text).split(' ')[0]):
                ended[host].append(when)
        if kind != 'sre.hosts.downtime' or mark == 'START':
            continue
        found = re.match(r'for (?:(\d+) days?, )?(\d+):(\d\d):(\d\d) on (.+?)(?: with reason: .*)?$', text)
        if not found:
            counts['downtime: unread text'] += 1
            continue
        length = dt.timedelta(days=int(found[1] or 0), hours=int(found[2]), minutes=int(found[3]), seconds=int(found[4]))
        if re.match(r'\d+ hosts', found[5]):
            counts['downtime: servers not named'] += 1
            continue
        for host in expand(found[5].replace(' ', '')):
            booked.append((host, when, when + length))
    jobs = []
    for host, start, end in booked:
        early = min((t for t in ended[host] if start <= t < end), default=end)
        jobs.append(('booked', host, start, early))
    return jobs


def joined(jobs, counts, name):
    """Steps that overlap on one server are one job."""
    kept = collections.defaultdict(list)
    for kind, host, start, end in jobs:
        if not FROM <= start < TO:
            continue
        if end - start > LIMIT and kind != 'depooled':
            counts[f'{name}: longer than 24 hours'] += 1
        elif end <= start:
            counts[f'{name}: under a minute'] += 1
        else:
            kept[host].append((start, end, kind))
            counts[f'{name}: steps read'] += 1
    out = []
    for host, spans in kept.items():
        spans.sort()
        current = None
        for start, end, kind in spans:
            if current and start < current[1]:
                current[1] = max(current[1], end)
                current[2].add(kind)
            else:
                current = [start, end, {kind}]
                out.append((host, current))
    return sorted((s[0], s[1], host, '+'.join(sorted(s[2]))) for host, s in out)


def git(repo, *args):
    return subprocess.run(['git', '-C', repo, *args], capture_output=True, check=True).stdout.decode('utf-8')


def read_pools(repo):
    """Every pool as spells: from which day, to which day, its minimum and its servers."""
    catalog_path, nodes_path = 'hieradata/common/service.yaml', 'conftool-data/node'
    log = git(repo, 'log', '--first-parent', '--format=%H %ct', 'production', '--', catalog_path, nodes_path).split('\n')
    commits = sorted((int(line.split()[1]), line.split()[0]) for line in log if line)
    cache, spells, open_spells, day, used = {}, [], {}, FROM - dt.timedelta(days=15), set()

    def load(path):
        blob = git(repo, 'rev-parse', path).strip()
        if blob not in cache:
            cache[blob] = yaml.safe_load(git(repo, 'cat-file', 'blob', blob))
        return cache[blob]

    built = {}
    while day < TO + dt.timedelta(days=16):
        stamp = day.replace(tzinfo=dt.timezone.utc).timestamp()
        before = [sha for when, sha in commits if when <= stamp]
        sha = before[-1] if before else commits[0][1]
        used.add(sha)
        if sha not in built:
            catalog, found = load(f'{sha}:{catalog_path}')['service::catalog'], {}
            wanted = collections.defaultdict(list)
            for service, entry in catalog.items():
                lvs = entry.get('lvs')
                if entry.get('state') == 'production' and lvs and lvs.get('enabled', True):
                    for site in entry['sites']:
                        wanted[site, lvs['conftool']['cluster'], lvs['conftool']['service']].append((float(lvs['depool_threshold']), service))
            for name in git(repo, 'ls-tree', '--name-only', sha, nodes_path + '/').split():
                for site, clusters in load(f'{sha}:{name}').items():
                    for cluster, nodes in clusters.items():
                        for pool in {p for listed in nodes.values() for p in listed}:
                            if (site, cluster, pool) in wanted:
                                hosts = sorted(h.split('.')[0] for h, listed in nodes.items() if pool in listed)
                                share = max(t for t, _ in wanted[site, cluster, pool])
                                found[f'{site}/{cluster}/{pool}'] = (math.ceil(share * len(hosts) - 1e-9), share, tuple(hosts),
                                                                   tuple(sorted(s for _, s in wanted[site, cluster, pool])))
            built[sha] = found
        now = built[sha]
        for pool in set(open_spells) | set(now):
            if pool in open_spells and open_spells[pool][1] != now.get(pool):
                start, value = open_spells.pop(pool)
                spells.append((pool, start, day, value))
            if pool in now and pool not in open_spells:
                open_spells[pool] = (day, now[pool])
        day += dt.timedelta(days=1)
    spells += [(pool, start, day, value) for pool, (start, value) in open_spells.items()]
    return sorted(spells), len(used), git(repo, 'rev-parse', 'production').strip()


def batches(entries):
    """Counts the findings of results.json whose jobs were all started by one operator. Prints no names."""
    started = collections.defaultdict(set)
    for when, who, _, _, text in entries:
        for host in set(re.findall(r'[a-z][a-z0-9-]*\d{4}', text)):
            started[host, when.strftime('%Y-%m-%dT%H:%MZ')].add(who.split('@')[0])
    results = json.loads((HERE / 'results.json').read_text(encoding='utf-8'))
    for reading, r in results['readings'].items():
        people = []
        for finding in r['findings']['belowFloor']:
            people.append(len(set().union(*(started[j.split(' ')[0], j.split(' ')[2].split('/')[0]] for j in finding['jobs']))))
        print(f'{reading}: {people.count(1)} of {len(people)} findings below the floor were started by one person')


if __name__ == '__main__':
    entries, counts = read_log(sys.argv[1])
    if sys.argv[2] == '--batches':
        batches(entries)
        sys.exit()
    main = joined(main_jobs(match_runs(entries, counts), counts), counts, 'main')
    booked = joined(booked_windows(entries, counts), counts, 'booked')
    spells, versions, head = read_pools(sys.argv[2])
    listed = {h for _, _, _, value in spells for h in value[2]}
    (HERE / 'data').mkdir(exist_ok=True)
    with open(HERE / 'data' / 'jobs.csv', 'w', newline='', encoding='utf-8') as f:
        out = csv.writer(f, lineterminator='\n')
        out.writerow(['reading', 'start_utc', 'end_utc', 'server', 'kind'])
        for name, jobs in (('main', main), ('booked', booked)):
            for start, end, host, kind in jobs:
                if host in listed:
                    out.writerow([name, start.strftime('%Y-%m-%dT%H:%MZ'), end.strftime('%Y-%m-%dT%H:%MZ'), host, kind])
    (HERE / 'data' / 'pools.json').write_text('[\n' + ',\n'.join(json.dumps(
        {'pool': p, 'from': a.strftime('%Y-%m-%d'), 'to': b.strftime('%Y-%m-%d'), 'k': v[0], 'threshold': v[1],
         'servers': list(v[2]), 'services': list(v[3])}) for p, a, b, v in spells) + '\n]\n', encoding='utf-8', newline='\n')
    summary = {'period': [FROM.strftime('%Y-%m-%d'), TO.strftime('%Y-%m-%d')], 'puppetHead': head, 'mapVersionsUsed': versions,
               'jobs': {'main': len(main), 'booked': len(booked)},
               'jobsOnListedServers': {'main': sum(j[2] in listed for j in main), 'booked': sum(j[2] in listed for j in booked)},
               'reading': {k: v for k, v in sorted(counts.items()) if v and (':' not in k or k.split(':')[0] in ('main', 'booked', 'downtime')
                                                                             or k.split(': ')[1] in USED)}}
    (HERE / 'data' / 'collected.json').write_text(json.dumps(summary, indent=2) + '\n', encoding='utf-8', newline='\n')
    print(json.dumps(summary, indent=1))
