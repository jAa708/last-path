'use strict';

// From the repository root: node bench/real-calendars/run.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { here, engine, calendars } = require('./paths');
const { LIMITS } = require(engine('extras.js'));
const { readPages } = require('./data');
const { sweep } = require('./sweep');
const { reduceStudy, busy } = require('./summary');
const { report, number, range } = require('./report');
const selfTest = require('./test');

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sourceHashes(directory) {
  // Hash text with LF line endings, as in the main benchmark. Git checkouts
  // may use CRLF on Windows. Generated audit files are hashed byte for byte.
  const hashText = file => sha256(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'));
  const files = {};
  for (const name of ['components.csv', 'pages.csv', 'maintenances.csv']) {
    files['data/' + name] = hashText(path.join(directory, name));
  }
  for (const name of ['index.js', 'generator.js', 'extras.js', 'rates.js']) {
    files['src/engine/' + name] = hashText(engine(name));
  }
  for (const name of ['PLAN.md', ...fs.readdirSync(__dirname).filter(x => x.endsWith('.js')).sort()]) {
    files[name] = hashText(here(name));
  }
  return files;
}

function smallCSV(records) {
  const keys = Object.keys(records[0]);
  const lines = [keys.join(',')];
  for (const record of records) {
    const line = keys.map(key => String(record[key]));
    assert.ok(line.every(cell => !/[,"\r\n]/.test(cell)));
    lines.push(line.join(','));
  }
  return lines.join('\n') + '\n';
}

// Page-invariant denominators live in pages.csv, avoiding 200 copies per
// setting. Only integers go into this part of the audit trail.
function drawFile(output) {
  const fields = Object.keys(output[0][0].rows[0]);
  const chunks = ['j,h,r,' + fields.join(',') + '\n'];
  for (const [j, blocks] of output.entries()) {
    for (const [h, { rows }] of blocks.entries()) {
      const lines = rows.map((row, r) => [j, h, r, ...fields.map(k => row[k])].join(','));
      chunks.push(lines.join('\n') + '\n');
    }
  }
  return gzipSync(chunks.join(''));
}

async function main() {
  selfTest();
  const directory = calendars();
  const sources = sourceHashes(directory);
  const pages = readPages(directory);
  console.log('Input reconciliation and synthetic checks passed. Running the registered study.');
  const output = await sweep(pages);
  const { data, checks } = reduceStudy(pages, output, LIMITS.services);
  assert.deepEqual(sourceHashes(directory), sources, 'Study sources changed during the run');
  const audit = {
    'pages.csv': smallCSV(pages.map(page => ({
      h: page.h, host: page.host, ...page.stats, busy: Number(busy(page)),
    }))),
    'checks.csv': smallCSV(checks.map(({ examples, ...row }) => row)),
    'draws.csv.gz': drawFile(output),
  };
  data.node = process.version;
  data.sourceSha256 = sources;
  data.auditSha256 = Object.fromEntries(Object.entries(audit).map(([name, bytes]) => [name, sha256(bytes)]));
  const markdown = report(data);
  for (const [name, bytes] of Object.entries(audit)) fs.writeFileSync(here(name), bytes);
  fs.writeFileSync(here('results.json'), JSON.stringify(data, null, 2) + '\n');
  fs.writeFileSync(here('RESULTS.md'), markdown);
  console.log(data.label + ', broad / some / mixed, per company per 30 days');
  console.log(`${number(data.checks.agree)} / ${number(data.checks.n)} sample agreements`);
  for (const { pages, per30: q } of [data.settings[data.headline], data.busy]) {
    console.log(`${pages} pages: calendar ${range(q.warnings)}, red ${range(q.red)}, amber ${range(q.amber)}, planned ${range(q.planned)}`);
    console.log(`Skippable ${range(q.noiseAll, true)}, net minutes saved at 5 ${range(q.saved5)}`);
  }
  if (data.checks.mismatches) {
    console.error('Reference discrepancies recorded in results.json');
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
