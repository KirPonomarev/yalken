// The overview is a ranked sample. Keep its order and never infer an entity
// type from a pair participant: the corresponding entity can be outside the sample.
export const ATLAS_OVERVIEW_LIMIT = 20;
export const ATLAS_OVERVIEW_PREVIEW = 5;

function name(value, fallback) {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function fold(value) {
  return value.trim().normalize('NFC').toLowerCase().replace(/\s+/gu, ' ');
}

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

export function atlasOverviewKindLabel(kind) {
  switch (kind) {
    case 'character': return 'Персонаж';
    case 'place': return 'Место';
    case 'object': return 'Предмет';
    case 'entity': return 'Сущность';
    default: return kind;
  }
}

function group(key, title, rows, total) {
  const names = new Set(), duplicates = new Set();
  for (const row of rows) {
    if (names.has(row.search)) duplicates.add(row.search);
    names.add(row.search);
  }
  // Rank belongs to the original sample, never to the currently filtered subset.
  rows.forEach((row, i) => {
    if (duplicates.has(row.search)) row.label += ' · №' + (i + 1);
  });
  return { key, title, rows, total };
}

export function atlasOverviewGroups(state) {
  const entities = [], pairs = [];
  for (const item of state.topEntities.slice(0, ATLAS_OVERVIEW_LIMIT)) {
    if (!validId(item.entityId)) continue;
    const label = name(item.name, item.entityId);
    entities.push({
      entityId: item.entityId, label, search: fold(label), kind: name(item.entityKind, 'entity'),
      detail: `Упоминаний ${item.appearanceCount || 0} · сцен ${item.sceneCount || 0}`,
    });
  }
  for (const item of state.topRelations.slice(0, ATLAS_OVERVIEW_LIMIT)) {
    const { pairId, leftEntityId, rightEntityId } = item;
    if (![pairId, leftEntityId, rightEntityId].every(validId) || leftEntityId === rightEntityId) continue;
    const left = name(item.leftName, leftEntityId), right = name(item.rightName, rightEntityId);
    pairs.push({
      pairId, leftEntityId, rightEntityId, label: `${left} ↔ ${right}`, search: fold(left + ' ' + right),
      detail: `Общих сцен ${item.sceneCount || 0} · совпадений ${item.occurrenceCount || 0}`,
    });
  }
  return [
    group('entities', 'Сущности', entities, state.summary.entityCount),
    group('pairs', 'Пары', pairs, state.summary.cooccurrencePairCount),
  ];
}

export function filterAtlasOverview(groups, term, filter) {
  const needle = fold(term);
  return groups.map(group => {
    const matches = group.rows.filter(row => (filter === 'all' || filter === group.key || (row.kind && filter === 'kind:' + row.kind))
      && row.search.includes(needle));
    return { ...group, matches };
  });
}
