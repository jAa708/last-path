// From how many maintenance windows a month do overlaps and joint outages appear?
// Reads the committed results of run.js (pages.csv and draws.csv.gz) and writes BY_VOLUME.md. It runs no new simulation.
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const at = (name) => new URL(name, import.meta.url);
const table = (text) => {
  const [head, ...lines] = text.trim().split(/\r?\n/).map((line) => line.split(','));
  return lines.map((cells) => Object.fromEntries(head.map((name, i) => [name, cells[i]])));
};
const median = (values) => {
  const v = [...values].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

export function byVolume() {
  const { headline } = JSON.parse(readFileSync(at('results.json'), 'utf8'));
  const sums = new Map();
  for (const draw of table(gunzipSync(readFileSync(at('draws.csv.gz'))).toString('utf8'))) {
    if (Number(draw.j) !== headline) continue;
    const sum = sums.get(draw.h) ?? { outages: 0, spare: 0, draws: 0 };
    sum.outages += Number(draw.red);
    sum.spare += Number(draw.amber);
    sum.draws++;
    sums.set(draw.h, sum);
  }
  const pages = table(readFileSync(at('pages.csv'), 'utf8')).map((page) => {
    const months = Number(page.days) / 30;
    const sum = sums.get(page.h);
    return { host: page.host, windows: Number(page.windows) / months, pairs: Number(page.pairs) / months,
      outages: sum.outages / sum.draws / months, spare: sum.spare / sum.draws / months };
  });
  return [['Fewer than 5', 0, 5], ['5 to 10', 5, 10], ['10 or more', 10, Infinity]].map(([label, from, to]) => {
    const group = pages.filter((page) => page.windows >= from && page.windows < to);
    return { label, calendars: group.length, overlapping: group.filter((page) => page.pairs > 0).length,
      pairs: median(group.map((page) => page.pairs)), outages: median(group.map((page) => page.outages)),
      spare: median(group.map((page) => page.spare)) };
  });
}

export function report(rows = byVolume()) {
  const n = (value) => value.toFixed(value < 10 ? 2 : 1);
  return `# Is your calendar busy enough?

Rows group the 74 public calendars by the maintenance windows they published per 30 days. Windows and overlaps are
**observed**. Joint outages are **simulated**: they use the middle setting of the [registered study](RESULTS.md), 200 maps per
calendar. Each figure is the median calendar of its row, per 30 days.

| Windows a month | Calendars | With any overlap | Overlapping pairs | Joint outages (simulated) | No spare left (simulated) |
| --- | ---: | ---: | ---: | ---: | ---: |
${rows.map((r) => `| ${r.label} | ${r.calendars} | ${r.overlapping} | ${n(r.pairs)} | ${n(r.outages)} | ${n(r.spare)} |`).join('\n')}

**Rule of thumb: ten windows a month.** Every calendar above that line had overlaps. Below five a month there was almost
nothing to find, and a person reading the calendar is enough.

We chose these groups after seeing the results, so read the line as a guide and not as a tested threshold. A public calendar
only lists work that customers were told about. An internal change calendar usually holds more. Run **Look back** on your own
closed changes to get your own number.

Rebuild with \`node bench/real-calendars/by-volume.js\`.
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(at('BY_VOLUME.md'), report());
  console.log(byVolume());
}
