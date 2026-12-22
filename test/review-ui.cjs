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

async function prepare(file, name, call, pathView = {}, bindings = {}) {
  const source = readFileSync(join(__dirname, '../src/frontend', file + '.jsx'), 'utf8');
  const code = source.split('ForgeReconciler.render(')[0]
    .replace(/^import [^;]+;/gm, '').replace(/^export /gm, '').replace(/\{\/\*.*?\*\/\}/g, '');
  const parts = {};
  const forms = await import('../src/frontend/forms.js');
  const time = await import('../src/backend/time.js');
  for (const [, list, path] of source.matchAll(/^import [^{]*\{([^}]+)\} from '([^']+)'/gm)) {
    const helpers = path.endsWith('/forms') ? forms : path.endsWith('/backend/time.js') ? time : null;
    for (const token of list.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (helpers) assert.ok(token in helpers, 'Missing export in ' + path + ': ' + token);
      parts[token] = helpers ? helpers[token] : token;
      if (path.endsWith('/api') && ['plural', 'ago'].includes(token)) parts[token] = forms[token];
    }
  }
  const environment = {
    ...parts,
    element: (tag, attrs, children) => ({ type: tag.name || tag, props: { ...attrs, children } }),
    call, tellPathView: pathView.tellPathView || (() => {}), onPathViewReady: pathView.onPathViewReady || (() => {}),
    xcss: (x) => x, appLinks: async () => ({}), useRovo: () => false, money: (v) => '$' + v,
    verdictOf: (status) => ({ text: status }),
    ...bindings,
  };
  const compile = compileFunction(lower(code) + '\nreturn ' + name, [...Object.keys(environment), 'useState', 'useRef', 'useEffect'], { filename: file + '.jsx' });
  return () => {
    const state = [];
    let index = 0;
    const useState = (initial) => {
      const i = index++;
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial;
      return [state[i], (next) => { state[i] = typeof next === 'function' ? next(state[i]) : next; }];
    };
    const useEffect = (effect, deps) => {
      const i = index++;
      const previous = state[i];
      if (deps && previous && deps.length === previous.length && deps.every((value, n) => Object.is(value, previous[n]))) return;
      state[i] = deps;
      effect();
    };
    const component = compile(...Object.values(environment), useState, (current) => useState({ current })[0], useEffect);
    // React stops drawing the whole page when a hook sits below an early return, so count them on every render.
    let hooks;
    return (props) => {
      index = 0;
      const drawn = component(props);
      assert.equal(index, hooks ??= index, `${file}.jsx ${name} calls a different number of hooks between renders`);
      return drawn;
    };
  };
}

function screen(tree) {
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
}

async function mount(file, name, props = {}, call = async () => {}, pathView, bindings) {
  const component = (await prepare(file, name, call, pathView, bindings))();
  const render = (next = props) => {
    props = next;
    return screen(component(props));
  };
  render();
  await new Promise((resolve) => setImmediate(resolve));
  return render;
}

// Render the given child components and reproduce UI Kit's retention of
// previously opened tab panels while excluding them from the visible screen.
async function mountTree(file, name, children, call, props = {}) {
  const factories = new Map(await Promise.all(Object.entries(children).map(async ([component, path]) =>
    [component, await prepare(path, component, call)])));
  const root = (await prepare(file, name, call))();
  const instances = new Map();
  const visitedTabs = new Map();
  function expand(node, path, active) {
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}/${i}`, active));
    if (!node?.props) return node;
    const { type, props } = node;
    const id = `${path}/${type}:${props.key ?? ''}`;
    if (factories.has(type)) {
      active.add(id);
      if (!instances.has(id)) instances.set(id, factories.get(type)());
      return expand(instances.get(id)(props), id, active);
    }
    if (type === 'Tabs') {
      const [list, ...panels] = props.children;
      const visited = visitedTabs.get(id) || new Set();
      if (props.shouldUnmountTabPanelOnChange) visited.clear();
      visited.add(props.selected);
      visitedTabs.set(id, visited);
      const rendered = panels.map((panel, index) => visited.has(index) ? expand(panel, `${id}/${index}`, active) : null);
      return { type, props: { ...props, children: [list, rendered[props.selected]] } };
    }
    return { type, props: { ...props, children: expand(props.children, id, active) } };
  }
  const render = () => {
    const active = new Set();
    const view = screen(expand(root(props), name, active));
    for (const key of instances.keys()) if (!active.has(key)) instances.delete(key);
    return view;
  };
  render();
  await new Promise((resolve) => setImmediate(resolve));
  return render;
}

module.exports = { mount, mountTree, text };
