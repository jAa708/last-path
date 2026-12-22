// Jira also puts planning and approval in "In Progress". Require a sign of
// execution in the name, with preparation taking precedence in any language.
// Patterns use lower-case, accent-free words (English, ES, FR, DE and PT).
export const EXECUTION_STATUS = {
  active: [
    /\b(?:implement\w*|in progress|deploying|deployment|executing|under ?way|rolling out)\b/,
    /\b(?:en (?:curso|progreso|proceso|marcha)|ejecu(?:cion|tando)|desplegando|despliegue)\b/,
    /\b(?:mise en (?:oeuvre|production)|en cours|deploiement|execution)\b/,
    /\b(?:umsetzung|in arbeit|bearbeitung|durchfuhrung|ausfuhrung|bereitstellung|wird (?:ausgefuhrt|durchgefuhrt|umgesetzt|bereitgestellt|ausgerollt)|rollout)\b/,
    /\b(?:em (?:andamento|progresso|curso)|execu(?:cao|tando)|implanta(?:cao|ndo))\b/,
  ],
  exclude: [
    /\b(?:await\w*|waiting|pending|plan\w*|review\w*|approv\w*|schedul\w*|ready|draft|not|completed?|finished)\b/,
    /\b(?:esper\w*|pendient\w*|pendente\w*|aguard\w*|revis\w*|aprob\w*|aprov\w*|programad\w*|agendad\w*)\b/,
    /\b(?:attente|prevu\w*|revue|approb\w*|validation|programme\w*)\b/,
    /\b(?:wart\w*|ausstehend\w*|geplant\w*|prufung|uberprufung|freigabe|genehmigung|vorgesehen)\b/,
  ],
};

export function mayBeUnderWay(status) {
  const category = status?.statusCategory;
  const inProgress = category?.key ? /^indeterminate$/i.test(category.key)
    : category?.id != null ? String(category.id) === '4' : /^in progress$/i.test(category?.name);
  if (!inProgress || !status.name) return false;
  const name = String(status.name).toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/œ/g, 'oe').replace(/[^a-z0-9]+/g, ' ');
  return !EXECUTION_STATUS.exclude.some((re) => re.test(name)) && EXECUTION_STATUS.active.some((re) => re.test(name));
}

// A draft with neither date can wait for its scheduling edit. A partial
// window or a status suggesting work has begun cannot be treated as a draft.
export const brokenDates = (parsed) => parsed?.problem === 'badDates' || !!parsed?.partialDates || !!parsed?.possiblyActive;

// Only this private coverage index crosses Jira search pages. The map has
// at most 2,000 items. Positions in map order bound the stored array even
// when thousands of drafts repeat the same long Assets names.
export function undatedPositions(ids, topology) {
  return topology.cis.flatMap(({ id }, index) => ids.has(id) ? [index] : []);
}

export function hasUndated(settings) {
  const report = settings.source?.lastSync;
  return settings.source?.mode === 'jira' && !!(report?.brokenDates ||
    report?.undatedCis?.length || report?.unscopedUndated || report?.undatedPending);
}

export function unscopedDateWarning(settings) {
  const count = settings.source?.mode === 'jira' && settings.source.lastSync?.unscopedUndated;
  if (!count) return '';
  return count === 1 ? '1 change that may be running now has no dates or known items, so it was not checked.'
    : `${count} changes that may be running now have no dates or known items, so they were not checked.`;
}

export function undatedItems(settings, topology) {
  if (!hasUndated(settings)) return [];
  return (settings.source.lastSync.undatedCis || []).map((i) => topology.cis[i]?.id).filter(Boolean);
}
