// Text fields must not depend on the round trip between the browser and the app: with a tied value,
// "45" typed over "30" reached the app as "305".
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { mount } from '../review-ui.cjs';

const typed = (value) => ({ target: { value } });

test('Typed field · keeps the browser text while the app catches up, and follows changes made by the app', async () => {
  const seen = [];
  const props = (value, extra = {}) => ({ id: 'f', value, onChange: (e) => seen.push(e.target.value), ...extra });
  const field = await mount('parts', 'TypedInput', props('30'));
  const first = field().nodes[0];
  assert.equal(first.type, 'Textfield');
  assert.equal('value' in first.props, false);
  assert.equal(first.props.defaultValue, '30');

  first.props.onChange(typed('4'));
  first.props.onChange(typed('45'));
  assert.deepEqual(seen, ['4', '45']);
  const second = field(props('45')).nodes[0];
  assert.equal(second.props.key, first.props.key);
  assert.equal(second.props.defaultValue, '30');

  const reset = field(props('30')).nodes[0];
  assert.notEqual(reset.props.key, first.props.key);
  assert.equal(reset.props.defaultValue, '30');
  assert.equal(field(props(null)).nodes[0].props.defaultValue, '');
  assert.equal(field(props('x', { isLong: true })).nodes[0].type, 'TextArea');
});

// DynamicTable runs `cell.content.type(props)` itself. A component with hooks there breaks the page as soon as
// somebody adds a row, because the table then uses more hooks than before.
test('Typed field · components placed straight into table cells do not use hooks', () => {
  const root = new URL('../../src/frontend/', import.meta.url);
  const sources = readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith('.jsx'))
    .map((f) => readFileSync(new URL(f.replaceAll('\\', '/'), root), 'utf8'));
  const bodies = new Map();
  for (const source of sources) {
    for (const [, name, body] of source.matchAll(/^(?:export )?function ([A-Z]\w*)\(([\s\S]*?\n\})/gm)) bodies.set(name, body);
  }
  const used = new Set(['TypedField', ...sources.flatMap((s) => [...s.matchAll(/content: <([A-Z]\w*)/g)].map((m) => m[1]))]);
  const own = [...used].filter((name) => bodies.has(name));
  assert.ok(own.includes('TypedField'));
  for (const name of own) assert.doesNotMatch(bodies.get(name), /\buse[A-Z]\w*\(/, name);
});

// UI Kit serializes elements passed in props. One of our own components there reaches Jira as an unknown
// component and the whole page fails. Only Forge components can go in an action slot.
test('UI Kit · action slots only receive Forge components', () => {
  const root = new URL('../../src/frontend/', import.meta.url);
  let slots = 0;
  for (const name of readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith('.jsx'))) {
    const source = readFileSync(new URL(name.replaceAll('\\', '/'), root), 'utf8');
    const forge = new Set([...source.matchAll(/\{([^{}]*)\} from '@forge\/react'/g)].flatMap((m) => m[1].split(',').map((s) => s.trim())));
    for (const line of source.split(/\r?\n/)) {
      const slot = line.match(/\b(?:actions|primaryAction|secondaryAction|tertiaryAction)=\{(.*)$/);
      if (!slot) continue;
      slots += 1;
      const inside = slot[1].split('</SectionMessage>')[0];
      for (const [, tag] of inside.split(/\]\}?>|\} *>/)[0].matchAll(/<([A-Z]\w*)/g)) assert.ok(forge.has(tag), `${name}: ${tag} in ${slot[0].slice(0, 60)}`);
    }
  }
  assert.ok(slots >= 6);
});

test('Typed field · no screen ties a text field people type in to the app state', () => {
  const root = new URL('../../src/frontend/', import.meta.url);
  const files = readdirSync(root, { recursive: true }).map((f) => String(f).replaceAll('\\', '/')).filter((f) => f.endsWith('.jsx'));
  assert.ok(files.length > 8);
  for (const file of files) {
    const source = readFileSync(new URL(file, root), 'utf8');
    for (const [tag] of source.matchAll(/<(?:Textfield|TextArea)\b[\s\S]*?\/>/g)) {
      assert.ok(!(/\bvalue=\{/.test(tag) && /\bonChange=\{/.test(tag)), `${file}: ${tag.slice(0, 80)}`);
    }
  }
});
