// services/notes.js — чтение заметок через MetadataCache Obsidian (без Dataview и тел заметок).
// Внутреннему репозиторию нужны только количество обратных ссылок, исходящие пути и число задач:
// не создаём массивы объектов inlinks/outlinks и массив всех задач для каждой заметки.
const normFmTags = (v) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\s]+/) : []).map((t) => String(t).trim()).filter(Boolean);

function backlinkMap(app) {
  // Совместимый вспомогательный метод для возможных внешних потребителей.
  const res = (app.metadataCache && app.metadataCache.resolvedLinks) || {};
  const back = new Map();
  for (const from of Object.keys(res)) for (const to of Object.keys(res[from] || {})) {
    if (to === from) continue;
    let a = back.get(to); if (!a) back.set(to, (a = [])); a.push(from);
  }
  return back;
}

function toPage(app, file, backlinkCounts, outgoingByPath) {
  const cache = (app.metadataCache.getFileCache && app.metadataCache.getFileCache(file)) || {};
  const fm = cache.frontmatter || {};
  const res = outgoingByPath ? null : ((app.metadataCache.resolvedLinks && app.metadataCache.resolvedLinks[file.path]) || {});
  const tags = [...(cache.tags || []).map((t) => t.tag), ...normFmTags(fm.tags), ...normFmTags(fm.tag)];
  let taskCount = 0;
  for (const item of cache.listItems || []) if (item.task !== undefined && item.task !== null) taskCount++;
  const rawBacklinks = backlinkCounts && typeof backlinkCounts.get === "function" ? backlinkCounts.get(file.path) : 0;
  const inlinkCount = Array.isArray(rawBacklinks) ? rawBacklinks.length : Math.max(0, Number(rawBacklinks) || 0);
  const st = file.stat || {};
  const cday = st.ctime ? new Date(new Date(st.ctime).setHours(0, 0, 0, 0)).getTime() : 0;
  const page = {
    ...fm,
    file: {
      path: file.path, name: file.basename || file.name.replace(/\.md$/, ""), tags,
      // Строковые пути переиспользуются из общего индекса; не создаём массив объектов {path}.
      outlinks: outgoingByPath ? (outgoingByPath.get(file.path) || []) : Object.keys(res).filter((target) => target && target !== file.path),
      inlinkCount, taskCount,
      size: st.size || 0, ctime: st.ctime || 0, mtime: st.mtime || 0, cday,
    },
  };
  return page;
}

module.exports = { toPage, backlinkMap };
