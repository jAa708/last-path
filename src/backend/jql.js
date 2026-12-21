// Read literal operands without treating a quoted string as another
// predicate. Jira still parses and evaluates the complete query.
export function literals(jql) {
  const tokens = [...jql.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[!=<>~]+|[(),]|[^\s"'!=<>~(),]+/g)];
  const text = (i) => tokens[i]?.[0] || '';
  const value = (i) => text(i).replace(/^(['"])(.*)\1$/s, '$2').replace(/\\(.)/g, '$1');
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const field = value(i).toLowerCase();
    let j = i + 1;
    if (/^not$/i.test(text(j))) j++;
    const list = /^in$/i.test(text(j)) && text(j + 1) === '(';
    if (!list && !/^(?:[!=<>~]+|is|was)$/i.test(text(j))) continue;
    j += list ? 2 : 1;
    while (text(j) && !/^[(),]$/.test(text(j)) && text(j + 1) !== '(') {
      const start = tokens[j].index;
      out.push({ field, value: value(j), start, end: start + text(j).length });
      if (!list || text(j + 1) !== ',') break;
      j += 2;
    }
  }
  return out;
}
