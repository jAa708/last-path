// Offline shallow renderer for these UI Kit screens. The worktree has no
// JSX compiler, React or Forge runtime. Turn the JSX syntax used here into
// ordinary element() calls, retaining the actual expressions, callbacks
// and component bodies. A missing field or wrong handler fails the tests.
// This exercises the screens' logic, not Atlassian's DOM or layout.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { compileFunction } = require('node:vm');

function lower(source) {
  let pos = 0;
  const at = (value) => source.startsWith(value, pos);
  const take = (rx) => {
    rx.lastIndex = pos;
    const result = rx.exec(source);
    assert.ok(result, 'Expected ' + rx + ' near ' + source.slice(pos, pos + 50));
    pos = rx.lastIndex;
    return result[0];
  };
  function js(embedded = false) {
    let out = '';
    let depth = 0;
    while (pos < source.length) {
      if (source[pos] === '<' && /[A-Z]/.test(source[pos + 1])) out += tag();
      else {
        const ch = source[pos++];
        if (embedded && ch === '}' && !depth) return out;
        if (ch === '{') depth++;
        if (ch === '}') depth--;
        out += ch;
      }
    }
    assert.equal(embedded, false, 'Missing end of JSX expression');
    return out;
  }
  function expression() {
    take(/\{/y);
    return js(true);
  }
  function tag() {
    take(/</y);
    const name = take(/\w+/y);
    const props = [];
    const children = [];
    take(/\s*/y);
    while (!at('>') && !at('/>')) {
      if (at('{...')) {
        props.push(expression());
        take(/\s*/y);
        continue;
      }
      const key = take(/[\w-]+/y);
      let value = 'true';
      if (at('=')) {
        pos++;
        value = at('{') ? expression() : take(/"[^"]*"/y);
      }
      props.push(JSON.stringify(key) + ':(' + value + ')');
      take(/\s*/y);
    }
    if (at('/>')) pos += 2;
    else {
      pos++;
      while (!at('</')) {
        if (at('<')) children.push(tag());
        else if (at('{')) children.push('(' + expression() + ')');
        else {
          const text = take(/[^<{]+/y).trim().replace(/&apos;/g, "'");
          if (text) children.push(JSON.stringify(text));
        }
      }
      assert.equal(take(/<\/\w+>/y), '</' + name + '>');
    }
    return 'element(' + name + ',{' + props.join(',') + '},[' + children.join(',') + '])';
  }
  return js();
}

function contents(node) {
  if (Array.isArray(node)) return node.flatMap(contents);
  if (node == null || typeof node === 'boolean') return [];
  const table = node.props?.rows?.flatMap((row) => (row.cells || []).map((cell) => cell.content)) || [];
  return [node, ...contents(node.props?.children), ...contents(table)];
}
const text = (node) => contents(node).filter((n) => typeof n === 'string').join(' ');

async function mount(file, name, props = {}, call = async () => {}) {
  const source = readFileSync(join(__dirname, '../src/frontend', file + '.jsx'), 'utf8');
  const code = source.split('ForgeReconciler.render(')[0]
    .replace(/^import [^;]+;/gm, '').replace(/^export /gm, '').replace(/\{\/\*.*?\*\/\}/g, '');
  const parts = {};
  const helpers = { './forms': await import('../src/frontend/forms.js'), '../backend/time.js': await import('../src/backend/time.js') };
  for (const [, list, path] of source.matchAll(/^import [^{]*\{([^}]+)\} from '([^']+)'/gm)) {
    for (const token of list.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (helpers[path]) assert.ok(token in helpers[path], 'Missing export in ' + path + ': ' + token);
      parts[token] = helpers[path] ? helpers[path][token] : token;
      if (path === './api' && ['plural', 'ago'].includes(token)) parts[token] = helpers['./forms'][token];
    }
  }
  const state = [];
  let index = 0;
  const useState = (initial) => {
    const i = index++;
    if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
    return [state[i], (next) => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
  };
  const environment = {
    ...parts,
    element: (tag, attrs, children) => ({ type: tag.name || tag, props: { ...attrs, children } }),
    useState, useRef: (current) => useState({ current })[0],
    useEffect(effect, deps) {
      assert.deepEqual(deps, []);
      const i = index++;
      if (!(i in state)) { state[i] = true; effect(); }
    },
    call, xcss: (x) => x, appLinks: async () => ({}), useRovo: () => false, money: (v) => '$' + v,
    verdictOf: (status) => ({ text: status }),
  };
  const component = compileFunction(lower(code) + '\nreturn ' + name, Object.keys(environment), { filename: file + '.jsx' })(...Object.values(environment));
  const render = (next = props) => {
    props = next;
    index = 0;
    const tree = component(props);
    const nodes = contents(tree).filter((n) => n?.props);
    const find = (predicate, label) => {
      const hits = nodes.filter((n) => predicate(n.props, n));
      assert.equal(hits.length, 1, 'Expected one ' + label + ', got ' + hits.length);
      return hits[0].props;
    };
    return {
      nodes, text: text(tree), find,
      id: (id) => find((p) => p.id === id, id),
      label: (s) => find((p) => p['aria-label'] === s || p.label === s, s),
      button: (s) => find((p, n) => n.type.endsWith('Button') && text(p.children) === s, s),
      child: (s) => find((p, n) => n.type === s, s),
    };
  };
  render();
  await new Promise((resolve) => setImmediate(resolve));
  return render;
}
module.exports = { mount, text };
