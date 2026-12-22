'use strict';

const labels = {
  R0: 'R0 · Any overlap', R1: 'R1 · Same service', R2: 'R2 · Same item',
  R3: 'R3 · Same redundancy group', R4: 'R4 · Below group minimum', lastPath: 'Last Path',
};
const n = (value, decimals = 0) => value.toLocaleString('en-US', {
  minimumFractionDigits: decimals, maximumFractionDigits: decimals,
});
const share = (fraction) => fraction === null ? '—' : `${n(100 * fraction, 2)}%`;
const byCause = ({ belonging, missed }) => `${n(belonging)} / ${n(missed)}`;
const totals = ({ warnings, belonging, missed }) => `${n(warnings)} / ${n(belonging)} / ${n(missed)}`;

function report({ meta, companies, demo, patterns, cases }) {
  const { rules, truth, plannedR1 } = companies;
  const { pooled, rows } = patterns;
  const lines = [
    '# Overlap rules versus Last Path', '',
    'Post-hoc comparison on the existing benchmark inputs.', '',
    `## ${n(companies.count)} generated companies · ${meta.bufferMin}-minute rollback`, '',
    '| Rule | Warnings per company | Warnings | Belonging | Share belonging | Missed | Cause of 2: B / M | Cause of 3+: B / M |',
    '|:--|--:|--:|--:|--:|--:|--:|--:|',
  ];
  for (const [id, row] of Object.entries(rules)) {
    lines.push(`| ${labels[id]} | ${n(row.warningsPerSchedule, 2)} | ${n(row.warnings)} | ${n(row.belonging)} | ${share(row.warningShare)} | ${n(row.missed)} | ${byCause(row.byShortestCause.two)} | ${byCause(row.byShortestCause.threePlus)} |`);
  }
  lines.push('', `${n(truth.outages)} joint outages: ${n(truth.two)} with a shortest cause of two changes and ${n(truth.threePlus)} of three or more. B = warnings belonging to an outage. M = outages with no warning.`,
    `R1 gives ${n(plannedR1.warnings)} planned warnings (${n(plannedR1.warningsPerSchedule, 2)} per company) and ${n(rules.R1.warnings)} with rollback (${n(rules.R1.warningsPerSchedule, 2)}), matching [Part B](../RESULTS.md#b-what-the-calendar-flags).`,
    '', '## Shipped demo and pattern replays', '',
    '| Rule | Demo W / B / M | Demo 2: B / M | Demo 3+: B / M | Four patterns W / B / M | Patterns 2: B / M | Patterns 3+: B / M |',
    '|:--|--:|--:|--:|--:|--:|--:|');
  for (const id of Object.keys(rules)) {
    const d = demo.rules[id];
    const p = pooled.rules[id];
    lines.push(`| ${labels[id]} | ${totals(d)} | ${byCause(d.byShortestCause.two)} | ${byCause(d.byShortestCause.threePlus)} | ${totals(p)} | ${byCause(p.byShortestCause.two)} | ${byCause(p.byShortestCause.threePlus)} |`);
  }
  lines.push('', '| Pattern · W / B / M | R0 | R1 | R2 | R3 | R4 | Last Path |',
    '|:--|--:|--:|--:|--:|--:|--:|');
  for (const { file, rules } of rows) {
    lines.push(`| [${file.replace(/\.csv$/, '').replaceAll('-', ' ')}](../../samples/real-world/${file}) | ${Object.values(rules).map(totals).join(' | ')} |`);
  }
  lines.push('', `W = warnings. The demo has ${demo.truth.two} two-change outages and ${demo.truth.threePlus} three-or-more-change outage. Each replay has one two-change outage. The maps and schedules are illustrative.`,
    '', '## What the numbers measure', '',
    `R3 counts a pair when both jobs touch a common mapped threshold group in a service dependency tree. A threshold group specifies a minimum number of live members. Named and inline groups count at every nesting level, including explicit groups that require all members. An item belongs to every group above it, through nested groups and through series branches. Two items in the same series branch also qualify for R3. A series branch is a single member of its parent and needs all its children. R4 asks whether taking only the pair's items down puts any shared group below its minimum, evaluating nested thresholds recursively. When work rolls one item at a time, a feasible combination of phases must breach the threshold.`,
    '', `All rules use half-open booked windows plus rollback for scoring. The planned R1 check uses the engine's \`naive\` pairs. Each pair rule produces one warning per unordered pair, even across services or groups. Last Path produces one warning per joint-outage finding, including findings that span services. Planned outages and loss-of-redundancy findings are tracked separately by the engine.`,
    '', `Pair membership follows Part B. Both tickets must appear in the combined list for the same reference event. A pair counts once overall and may count in both shortest-cause columns if it matches both kinds of event. A warning with no matching outage has no shortest cause. Requiring both tickets to appear together in one minimal alternative credits ${n(rules.R3.inAlternative)} R3 warnings and ${n(rules.R4.inAlternative)} R4 warnings. See [results.json](results.json) for every pair rule.`,
    '', `For the companies, [brute force](../bruteforce.js) supplies joint service-time slices. We enumerate their minimal causes, join adjacent slices on each service and group segments with the same participant list across services. A Last Path alert matches an event with the same participants and a positive time overlap on a common service. The shipped demo and the [four replay schedules](../../test/realworld.test.mjs) use engine findings as truth, so Last Path's own match rate there follows by construction. The demo includes unfixed bookings.`,
    '', '## When a group warning helps', '',
    `R4 caught every two-change outage and all four pattern replays with ${share(rules.R4.warningShare)} of its generated warnings belonging to an outage. Last Path also caught the ${n(rules.R4.byShortestCause.threePlus.missed)} generated outages (${share(rules.R4.byShortestCause.threePlus.missed / truth.outages)}) that needed three or more changes and R4 missed. The [generator](../../src/engine/generator.js) plants both kinds of outage and avoids overlapping work on the same item, which explains the absence of R2 warnings in this workload. These shares describe the generated schedules.`,
    '', `R3 and R4 flag a pair from a common group and a booking overlap. Last Path can tell the manager which services actually stop, for how many minutes, which minimal combinations of changes cause each outage, and which surviving items would take the service down if they failed. For example, the unfixed SSO reboots put Customer login and HR at risk for up to 70 minutes each. The separate domain-controller finding names the one controller left for Payroll and Email. See the [shipped demo benchmark](../RESULTS.md#e-demo-service-impact).`,
    '', '## Small cases checked independently', '');
  for (const { title, explanation } of cases) lines.push(`- **${title}.** ${explanation}`);
  lines.push('', 'R3 warned on every joint outage in the measured schedules and the small cases. In this model, follow a failed service through its required series links to the first failed threshold. If only one job touched that threshold, that job alone would stop the service. Therefore at least two contemporaneous jobs touch the same group. With exactly two necessary jobs, that group also passes R4’s breach test.',
    '', 'Run `node bench/simple-rules/run.js` from the repository root. [Raw results](results.json) include every seed in order, both R1 checks, per-pattern counts and the four fixture inputs and reference slices.', '');
  return lines.join('\n');
}

module.exports = { report };
