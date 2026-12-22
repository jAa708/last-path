// Recognize whole map aliases in a title. Keep compound tokens together so
// a short id cannot match part of a hostname, asset key or qualified name.
const words = /[\p{L}\p{M}\p{N}_]+(?:(?:[-/:@+#\u2010\u2011]+|\.)[\p{L}\p{M}\p{N}_]+)*|[^\s]/gu;
const tokens = (value) => String(value ?? '').toLowerCase().match(words) || [];
const digit = /\p{Nd}/u;
const separator = /[^\p{L}\p{M}\p{N}]/u;
const word = /[\p{L}\p{N}]/u;
const range = /^(?:\.{2,}|…|–|—|to|through|thru|until|up to|-)$/u;
const rangeToId = /^(?:\.{2,}|…|–|—|(?:to|through|thru|until|up to|-)\s+)\s*[\p{L}\p{M}\p{N}_]*(?:\p{Nd}|[-_./:@][\p{L}\p{N}])/u;
const listGap = /^[\s,]*(?:(?:and|or|&)\s*)?$/u;
const clause = /[;.!?]|\b(?:but|however|then|instead)\b/iu;
const negation = /\b(?:without|except(?:ing)?|excluding|exclude[sd]?|skip(?:ping)?|omit(?:ting)?|leave|no|not|never|avoid(?:ing)?|(?:don|doesn|won|wouldn|shouldn|mustn|can)['’]t)\b/iu;
const localNegation = /(?<![\p{L}\p{M}\p{N}_])(?:sin\s+(?:tocar|afectar)|excepto|salvo|menos|no\s+tocar|sem\s+tocar|exceto|sans\s+toucher|sauf|ohne|außer)(?![\p{L}\p{M}\p{N}_])/iu;
const afterNegation = /^(?:\(\s*)?(?:is |are |will (?:be |remain )?|stays? |remains? )?(?:not (?:be |being )?(?:touched|affected|changed|included|in scope)\b|unaffected\b|untouched\b|unchanged\b|excluded\b|out of scope\b|no impact\b(?!\s+on\b)|won['’]t be (?:touched|affected|changed)\b)/iu;

export const unclearTitleRange = 'The range in the title is unclear. Check which items the change takes down.';
export const titleRangeHistory = 'Some titles mention an unclear range. Last Path used only the items named in full.';
export const titleFindingNote = 'Items read from the title';
export const titleReadLine = (count = 0) => `Last Path read items from the ${count === 1 ? 'title of 1 checked change' : `titles of ${count} checked changes`}.`;
export const titleRow = (row) => row.origin === 'jira' && !row.demo && row.itemsBlank === true;

export function titleItemReader(topology) {
  const root = { next: new Map() };
  function add(value, id, allowed) {
    const parts = tokens(value);
    if (!parts.length) return;
    let node = root;
    for (const part of parts) {
      if (!node.next.has(part)) node.next.set(part, { next: new Map() });
      node = node.next.get(part);
    }
    // Even an alias ineligible on its own can make an eligible alias
    // ambiguous. Group and service aliases can only mask a match.
    if (node.owner !== undefined && node.owner !== id) node.owner = null;
    else node.owner = id;
    node.allowed ||= allowed;
  }
  for (const { id, name, assetKey } of topology.cis || []) {
    for (const alias of [id, assetKey].filter(Boolean)) add(alias, id, word.test(alias) && (digit.test(alias) || separator.test(alias.trim())));
    if (name) add(name, id, digit.test(name) || name.trim().split(/\s+/u).filter((part) => word.test(part)).length > 1);
  }
  for (const { id, name } of [...(topology.groups || []), ...(topology.services || [])]) {
    add(id, null, false);
    add(name, null, false);
  }

  return (title) => {
    const text = String(title ?? '').toLowerCase();
    const parts = [...text.matchAll(words)];
    const items = new Set();
    const excluded = new Set();
    const list = new Set();
    let unclear = false, negative = false, previous = 0;
    for (let i = 0; i < parts.length;) {
      let node = root;
      let match, end;
      for (let j = i; j < parts.length && (node = node.next.get(parts[j][0])); j++) {
        if (node.owner !== undefined && (node.allowed || (node.owner === null && j > i))) { match = node; end = j; }
      }
      if (!match) { i++; continue; }
      const first = parts[i].index;
      const gap = text.slice(previous, first);
      const openedRange = previous > 0 && range.test(gap.trim());
      i = end + 1;
      previous = parts[end].index + parts[end][0].length;
      const after = text.slice(previous).trimStart();
      const closesRange = rangeToId.test(after);
      if (match.allowed) unclear ||= openedRange || closesRange;
      if (!openedRange && clause.test(gap)) negative = false;
      const currentClause = gap.split(clause).at(-1);
      if (negation.test(currentClause) || localNegation.test(currentClause)) negative = true;
      if (!listGap.test(gap) && !openedRange) list.clear();
      if (!match.owner || !match.allowed) continue;
      // Do not mistake the suffix of an abbreviated range for another item.
      if (openedRange && /^\p{Nd}+$/u.test(parts[end][0]) && parts[end].index === first) continue;
      list.add(match.owner);
      if (afterNegation.test(after)) for (const id of list) excluded.add(id);
      if (negative) excluded.add(match.owner);
      else items.add(match.owner);
    }
    return { items: [...items].filter((id) => !excluded.has(id)), unclear };
  };
}
