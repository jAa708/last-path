const test = require('node:test');
const assert = require('node:assert/strict');
const { mount, text } = require('./review-ui.cjs');

const options = () => {
  const datetimeFields = [{ id: 'start', name: 'Start' }, { id: 'end', name: 'End' }, { id: 'later', name: 'Later' }];
  const ciFields = [{ id: 'labels', kind: 'labels', name: 'Labels' }, { id: 'assets', kind: 'assets', name: 'Inventory' }];
  return {
    sourceVersion: 'v1', ciFields, datetimeFields,
    current: {
      mode: 'jira', jql: 'project = OPS OR project = WEB ORDER BY created',
      startField: datetimeFields[0], endField: datetimeFields[1], ciField: ciFields[0], ciPrefix: 'ci:',
    },
  };
};
const input = (value) => ({ target: { value } });
const checkbox = 'Leave out work items that have an issue security level';
const source = (opts, request = assert.fail) => mount('connect', 'ChangeSource', { tz: 'UTC' },
  async (name, payload) => name === 'sourceOptions' ? opts : request(name, payload));

test('F10/F25/F39/F41 · checkbox under change JQL, permission-safe preview, save and refresh of both searches', async () => {
  const opts = options();
  const calls = [];
  const render = await source(opts, (name, payload) => {
    calls.push([name, payload]);
    if (name === 'sourcePreview') return {
      ok: true, count: 3, sample: [
        { key: 'OPS-1', rolling: true, pinned: true, searchPinned: true },
        { key: 'OPS-2', pinned: true, labelPinned: true },
        { key: 'OPS-3', pinned: true, searchPinned: true, labelPinned: true },
      ],
    };
    opts.current = { ...payload };
    opts.sourceVersion = 'v2';
    return { ok: true, sync: { matched: 3, tracked: 3, pinWarning: 'Pin search unavailable' } };
  });
  const screen = render();
  const order = screen.nodes.map((n) => n.props);
  assert.ok(order.indexOf(screen.id('lp-jql')) < order.indexOf(screen.label(checkbox)));
  assert.ok(order.indexOf(screen.label(checkbox)) < order.indexOf(screen.id('lp-pin-jql')));
  assert.doesNotMatch(screen.text, /add AND level/);
  assert.match(screen.text, /Keep-in-place search.*components, options.*never edits an Assets field/);
  assert.doesNotMatch(screen.text, /last-path-rolling/);
  screen.button('Label shortcuts').onClick();
  const shortcuts = render().child('DynamicTable').rows.map((row) => row.cells[0].content);
  assert.deepEqual(shortcuts, ['last-path-rolling', 'last-path-batch-2 / last-path-batch-25pct',
    'last-path-downtime-20m / last-path-downtime-1h30m', 'last-path-pinned']);
  render().button('Hide label shortcuts').onClick();
  screen.label(checkbox).onChange();
  const pinJql = 'status = "Awaiting implementation"';
  render().id('lp-pin-jql').onChange(input(pinJql));
  await render().button('Preview').onClick();
  const preview = render();
  const [a, b, both] = preview.child('DynamicTable').rows;
  const message = (row) => text(row.cells.at(-1).content);
  assert.equal(message(a), 'Missing configuration items Pinned by the keep-in-place search');
  assert.equal(message(b), 'Missing configuration items Pinned by label');
  assert.equal(message(both), 'Missing configuration items Pinned by the keep-in-place search Pinned by label');
  assert.match(preview.text, /Rolling \(one item at a time\)/);
  await preview.button('Save and sync').onClick();
  const payload = { ...options().current, sourceVersion: 'v1', excludeRestricted: true, pinJql };
  delete payload.mode;
  assert.deepEqual(calls, [['sourcePreview', payload], ['sourceSave', { mode: 'jira', ...payload }]]);
  const saved = render();
  assert.equal(saved.label(checkbox).isChecked, true);
  assert.equal(saved.id('lp-pin-jql').value, pinJql);
  assert.match(saved.text, /Pin search unavailable/);
  assert.doesNotMatch(saved.text, /OPS-1/);
  await saved.button('Stop syncing').onClick();
  assert.equal(calls.length, 2);
  assert.equal(render().find((p) => p.title === 'Stop reading changes from Jira?', 'stop confirmation').appearance, 'warning');
  assert.match(render().text, /Changes on the schedule stay but no longer update/);
  render().button('Cancel').onClick();
  assert.equal(calls.length, 2);
  render().button('Stop syncing').onClick();
  await render().button('Stop reading changes').onClick();
  assert.deepEqual(calls[2], ['sourceSave', { mode: 'manual', sourceVersion: 'v2' }]);
});

test('F28 / F37 · an edited draft ignores late preview results and errors for any search, field or checkbox', async () => {
  for (const field of ['lp-jql', 'lp-pin-jql', 'lp-ci', 'lp-start', 'lp-end', 'lp-prefix', 'excludeRestricted']) for (const failed of [false, true]) {
    const pending = Promise.withResolvers();
    const render = await source(options(), () => pending.promise);
    const request = render().button('Preview').onClick();
    if (field === 'excludeRestricted') render().label(checkbox).onChange();
    else if (field === 'lp-start' || field === 'lp-end') render().id(field).onChange({ value: 'later' });
    else render().id(field).onChange(field === 'lp-ci' ? { value: 'assets' } : input('fresh:'));
    if (failed) pending.reject(new Error('Old query failure'));
    else pending.resolve({ ok: true, count: 2, sample: [{ key: 'OPS-1' }] });
    await request;
    assert.doesNotMatch(render().text, /OPS-1|Old query failure|visible matches/);
    assert.equal(render().button('Preview').isLoading, false);
  }
});

test('F7 · a blank rollback cannot disable coverage, but explicit zero can', async () => {
  const writes = [];
  const render = await mount('connect', 'BufferSetting', { value: 30 }, async (name, payload) => {
    writes.push([name, payload]);
    return { ok: true };
  });
  for (const value of ['', '   ', '-1', '1.5', '481', '0e3']) {
    render().id('lp-buffer').onChange(input(value));
    await render().button('Save').onClick();
    assert.deepEqual(writes, []);
    assert.match(render().text, /whole minutes from 0 to 480/);
  }
  render().id('lp-buffer').onChange(input('0'));
  await render().button('Save').onClick();
  assert.deepEqual(writes, [['setBuffer', { minutes: 0, previous: 30 }]]);
  assert.match(render().text, /Saved 0 minutes/);
});

test('F20 · all window and freeze inputs stay locked through the save and reload', async () => {
  const write = Promise.withResolvers();
  const read = Promise.withResolvers();
  const base = {
    rules: [{ id: 'r', name: 'Night', weekday: 2, start: '01:00', end: '02:00' }],
    freezes: [{ id: 'f', name: 'Fold', start: Date.parse('2027-11-07T05:30Z'), end: Date.parse('2027-11-07T06:30Z') }],
    revision: 'before',
  };
  let loads = 0;
  const render = await mount('connect', 'WindowsEditor', { tz: 'America/New_York' }, async (name, payload) => {
    if (name === 'windowsGet') return loads++ ? read.promise : base;
    assert.equal(name, 'windowsSave');
    assert.equal(payload.rules[0].name, 'Sent');
    return write.promise;
  });
  const controls = () => render().nodes.filter((n) => ['Button', 'Textfield', 'TypedField', 'Select', 'TimePicker', 'DatePicker'].includes(n.type));
  render().label('Window name').onChange(input('Sent'));
  const staleEdit = render().label('Window name').onChange;
  const saving = render().button('Save windows and freezes').onClick();
  for (const pending of [write, read]) {
    assert.equal(controls().length, 15);
    assert.ok(controls().every((n) => n.props.isDisabled));
    staleEdit(input('Late'));
    assert.equal(render().label('Window name').value, 'Sent');
    if (pending === write) write.resolve({ ok: true });
    else read.resolve({ ...base, revision: 'after', rules: [{ ...base.rules[0], name: 'Sent' }] });
    await new Promise((resolve) => setImmediate(resolve));
  }
  await saving;
  assert.equal(render().label('Window name').value, 'Sent');
  assert.ok(controls().every((n) => !n.props.isDisabled));
  assert.match(render().text, /Saved/);
});

test('F22 · the group selector submits the exact map revision shown', async () => {
  const writes = [];
  const group = { id: 'g', name: 'Pair', k: 1, n: 2, members: ['a', 'b'] };
  const render = await mount('setup', 'App', {}, async (name, payload) => {
    if (name === 'setup') return { settings: { tz: 'UTC', topologyVersion: 17 }, groups: [group], services: [] };
    if (name === 'projects') return [];
    if (name === 'mapHealth') return null;
    if (name === 'mapDrafts') return [];
    writes.push([name, payload]);
    return {};
  });
  const k = render().label('Members that must stay up for Pair');
  assert.equal(k.value.value, 1);
  await k.onChange({ value: 2 });
  assert.deepEqual(writes, [['setGroupK', { groupId: 'g', k: 2, topologyVersion: 17 }]]);
});

test('F3/F40 · reject oversized pasted text, reserved prefixes, empty sort and repeated fields before invoking Forge', async () => {
  for (const [field, value, error] of [
    ['lp-jql', 'x'.repeat(16001), /16,000 .*change search/],
    ['lp-pin-jql', 'x'.repeat(16001), /16,000 .*keep-in-place/],
    ['lp-prefix', 'q'.repeat(100) + ':', /100 characters/],
    ['lp-prefix', 'Last-PaTh-', /reserves last-path/],
    ['lp-pin-jql', ' ORDER BY created', /condition before ORDER BY/],
    ['lp-end', 'start', /three different/],
  ]) {
    let called = false;
    const render = await source(options(), () => { called = true; });
    render().id(field).onChange(field === 'lp-end' ? { value } : input(value));
    const screen = render();
    assert.match(screen.text, error);
    for (const label of ['Preview', 'Save and sync']) {
      assert.ok(screen.button(label).isDisabled);
      await screen.button(label).onClick(); // a stale UI event cannot submit it either
    }
    assert.equal(called, false);
  }
  const render = await source(options());
  render().id('lp-jql').onChange(input('q'.repeat(16000)));
  render().id('lp-pin-jql').onChange(input('r'.repeat(16000)));
  render().id('lp-prefix').onChange(input('p'.repeat(99) + ':'));
  assert.equal(render().button('Preview').isDisabled, false);
});

test('pantallas-18 · setup labels the redacted search and a legacy prefix warning separately', async () => {
  const opts = options();
  opts.current.pinJql = opts.current.jql = 'key = [restricted]';
  opts.prefixWarning = 'Previously reserved prefix';
  const render = await source(opts);
  assert.match(render().text, /Previously reserved prefix.*The change search names.*The keep-in-place search names/);
  render().id('lp-pin-jql').onChange(input(''));
  assert.doesNotMatch(render().text, /The keep-in-place search names/);
  assert.equal(render().button('Preview').isDisabled, true);
});

test('F24 · fresh setup uses browser time for the demo and first map, while an explicit UTC stays UTC', async (t) => {
  const browser = 'America/New_York';
  const read = Intl.DateTimeFormat.prototype.resolvedOptions;
  t.mock.method(Intl.DateTimeFormat.prototype, 'resolvedOptions', function () { return { ...read.call(this), timeZone: browser }; });
  for (const tzSet of [false, true]) {
    const expected = tzSet ? 'UTC' : browser;
    const calls = [];
    const settings = { tz: 'UTC', tzSet };
    const request = async (name, payload) => {
      if (name === 'setup') return { settings: { ...settings }, groups: [], services: [],
        mapCsv: tzSet ? '# Last Path service map.\ntype,id,name,extra-json\nci,a,A,{}' : 'type,id,name,extra' };
      if (name === 'projects') return [{ key: 'OPS', name: 'Operations' }];
      if (name === 'mapHealth') return null;
      if (name === 'mapDrafts') return [];
      if (name === 'importPreview') return { format: 'csv', ok: true, report: { errors: [], warnings: [] } };
      calls.push([name, payload]);
      if (name === 'seed') { settings.seeded = true; settings.tzSet = true; settings.tz = payload.tz; }
      return { ok: true, count: 25 };
    };
    const render = await mount('setup', 'App', {}, request);
    assert.equal(render().id('lp-zone').value.value, expected);
    render().button('Copy the map as CSV').onClick();
    assert.equal(render().id('lp-export').isReadOnly, true);
    assert.match(render().text, /escapes names/);
    assert.equal(render().text.includes('Keep the extra-json column.'), tzSet);
    const importer = await mount('setup/serviceMap', 'MapImport', render().child('MapImport'), request);
    importer().id('lp-map').onChange(input('type,id,name,extra'));
    await importer().button('Preview').onClick();
    const review = await mount('setup/serviceMap', 'MapPreview', importer().child('MapPreview'));
    await review().button('Use this map').onClick();
    await new Promise((resolve) => setImmediate(resolve));
    render().id('lp-project').onChange({ value: 'OPS' });
    await render().button('Load demo').onClick();
    assert.deepEqual(calls.map(([name, p]) => [name, p.tz]), [['importApply', expected], ['seed', expected]]);
    assert.equal(render().nodes.some((node) => node.props.id === 'lp-zone'), false);
    assert.equal(render().text.includes('Save time zone'), false);
  }
});

test('F41 · the zone picker sends the previous saved state and shows the actual setup receipt', async () => {
  const settings = { tz: 'UTC', tzSet: false };
  let saved;
  const render = await mount('setup', 'App', {}, async (name, payload) => {
    if (name === 'setup') return { settings: { ...settings }, groups: [], services: [] };
    if (name === 'projects') return [];
    if (name === 'mapHealth') return null;
    if (name === 'setTimeZone') {
      saved = payload;
      settings.tzSet = true;
      settings.tz = payload.tz;
      return settings;
    }
    throw Error(name);
  });
  render().id('lp-zone').onChange({ value: 'UTC' });
  assert.equal(render().button('Save time zone').isDisabled, false);
  await render().button('Save time zone').onClick();
  assert.deepEqual(saved, { tz: 'UTC', previous: 'UTC', previousSet: false });
  assert.ok(render().button('Save time zone').isDisabled);
  render().id('lp-zone').onChange({ value: 'America/New_York' });
  await render().button('Save time zone').onClick();
  assert.deepEqual(saved, { tz: 'America/New_York', previous: 'UTC', previousSet: true });
  const notice = await mount('setup', 'Note', render().child('Note'));
  assert.match(notice().text, /Times now use America\/New_York/);
});
