// services/posts.js — репозиторий постов: MetadataCache → нормализованные посты (без чтения тел).
// На старте строим компактный индекс строковых исходящих путей + числовые счётчики входящих ссылок.
// Не создаём два глобальных графа с Map/Set на каждое ребро; массивы путей разделяются с объектами постов.
const { createPost } = require("model/post");
const { toPage } = require("services/notes");
const types = require("types");

const POST_CHUNK_SIZE = 256;
const LINK_CHUNK_SIZE = 512;
const yieldToMain = () => new Promise((resolve) => setTimeout(resolve, 0));

module.exports = function createPostsRepo({ app, config }) {
  let cache = null;
  let byPath = new Map();
  let positionByPath = new Map();
  let backlinkCounts = new Map();
  let outgoingByPath = new Map(); // path -> массив строк; массивы переиспользуются объектами постов
  let pending = null;
  let generation = 0;

  // Правила нормализуем один раз, а не создаём массивы/строки для каждого из 15k файлов.
  let sourceFolders = [];
  let excludedFolders = [];
  let excludedTags = new Set();
  function refreshRules() {
    sourceFolders = (config.sources || []).filter((s) => s.enabled !== false)
      .map((s) => String(s.folder || "").replace(/^\/+|\/+$/g, ""));
    excludedFolders = (config.excludeFolders || [])
      .map((f) => String(f || "").replace(/^\/+|\/+$/g, "")).filter(Boolean);
    excludedTags = new Set((config.excludeTags || []).map((t) => String(t || "").trim().replace(/^#+/, "").toLowerCase()));
  }
  refreshRules();

  function inSources(path) {
    if (!sourceFolders.length) return true;
    for (let i = 0; i < sourceFolders.length; i++) {
      const folder = sourceFolders[i];
      if (!folder || path === folder || path.startsWith(folder + "/")) return true;
    }
    return false;
  }
  function excluded(path) {
    for (let i = 0; i < excludedFolders.length; i++) {
      const folder = excludedFolders[i];
      if (path === folder || path.startsWith(folder + "/")) return true;
    }
    return false;
  }
  const isMarkdown = (file) => !!(file && typeof file.path === "string" && file.path.toLowerCase().endsWith(".md"));

  function includedPost(file, counts, outgoing) {
    if (!isMarkdown(file) || !inSources(file.path) || excluded(file.path)) return null;
    const post = createPost(toPage(app, file, counts, outgoing), config);
    for (const tag of post.tags) if (excludedTags.has(tag)) return null;
    post.type = types.resolve(post, null).id;
    return post;
  }

  function linkTargetsFor(path, resolved) {
    return Object.keys((resolved || {})[path] || {}).filter((target) => target && target !== path);
  }

  function makeLinkIndexSync(ignoredSources = null) {
    const resolved = (app.metadataCache && app.metadataCache.resolvedLinks) || {};
    const counts = new Map();
    const outgoing = new Map();
    for (const from of Object.keys(resolved)) {
      if (ignoredSources && ignoredSources.has(from)) continue;
      const targets = linkTargetsFor(from, resolved);
      if (targets.length) outgoing.set(from, targets);
      for (const to of targets) counts.set(to, (counts.get(to) || 0) + 1);
    }
    return { backlinkCounts: counts, outgoingByPath: outgoing };
  }

  async function makeLinkIndexAsync(isCancelled, ignoredSources = null) {
    const resolved = (app.metadataCache && app.metadataCache.resolvedLinks) || {};
    const paths = Object.keys(resolved);
    const counts = new Map();
    const outgoing = new Map();
    for (let i = 0; i < paths.length; i++) {
      if (isCancelled()) return null;
      const from = paths[i];
      if (!ignoredSources || !ignoredSources.has(from)) {
        const targets = linkTargetsFor(from, resolved);
        if (targets.length) outgoing.set(from, targets);
        for (const to of targets) counts.set(to, (counts.get(to) || 0) + 1);
      }
      if ((i + 1) % LINK_CHUNK_SIZE === 0) await yieldToMain();
    }
    return { backlinkCounts: counts, outgoingByPath: outgoing };
  }

  function addFile(file, counts, outgoing, posts, lookup, positions) {
    const post = includedPost(file, counts, outgoing);
    if (!post) return;
    positions.set(post.path, posts.length);
    posts.push(post);
    lookup.set(post.path, post);
  }

  function buildSync() {
    const links = makeLinkIndexSync();
    const posts = [], lookup = new Map(), positions = new Map();
    for (const file of app.vault.getMarkdownFiles()) addFile(file, links.backlinkCounts, links.outgoingByPath, posts, lookup, positions);
    return { posts, lookup, positions, ...links };
  }

  async function buildAsync(isCancelled) {
    const files = app.vault.getMarkdownFiles();
    const links = await makeLinkIndexAsync(isCancelled);
    if (!links || isCancelled()) return null;
    const posts = [], lookup = new Map(), positions = new Map();
    for (let i = 0; i < files.length; i++) {
      if (isCancelled()) return null;
      addFile(files[i], links.backlinkCounts, links.outgoingByPath, posts, lookup, positions);
      if ((i + 1) % POST_CHUNK_SIZE === 0) await yieldToMain();
    }
    return { posts, lookup, positions, ...links };
  }

  function store(result) {
    cache = result.posts;
    byPath = result.lookup;
    positionByPath = result.positions;
    backlinkCounts = result.backlinkCounts;
    outgoingByPath = result.outgoingByPath;
    return cache;
  }

  // Синхронный API оставлен для обратной совместимости и тестов. Интерфейс использует collectAsync().
  function collect(force = false) {
    if (force) markDirty();
    if (cache) return cache;
    return store(buildSync());
  }

  function collectAsync(force = false) {
    if (force) markDirty();
    if (cache) return Promise.resolve(cache);
    if (pending) return pending;

    const run = generation;
    const startedAt = Date.now();
    let task;
    task = (async () => {
      const result = await buildAsync(() => run !== generation);
      if (run !== generation || !result) {
        if (pending === task) pending = null;
        return collectAsync();
      }
      const posts = store(result);
      if (config.debug) console.info("[journal-stream:startup] PostsRepo готов", {
        posts: posts.length,
        linkSources: outgoingByPath.size,
        backlinkTargets: backlinkCounts.size,
        elapsedMs: Date.now() - startedAt,
      });
      return posts;
    })().finally(() => { if (pending === task) pending = null; });
    pending = task;
    return task;
  }

  function removePath(path) {
    const index = positionByPath.get(path);
    if (index == null) return false;
    cache.splice(index, 1);
    byPath.delete(path);
    positionByPath.delete(path);
    for (let i = index; i < cache.length; i++) positionByPath.set(cache[i].path, i);
    return true;
  }

  function changeBacklinkCounts(oldTargets, nextTargets, affectedTargets) {
    const oldSet = oldTargets instanceof Set ? oldTargets : new Set(oldTargets || []);
    const nextSet = nextTargets instanceof Set ? nextTargets : new Set(nextTargets || []);
    for (const target of oldSet) {
      if (nextSet.has(target)) continue;
      const next = Math.max(0, (backlinkCounts.get(target) || 0) - 1);
      if (next) backlinkCounts.set(target, next); else backlinkCounts.delete(target);
      affectedTargets.add(target);
    }
    for (const target of nextSet) {
      if (oldSet.has(target)) continue;
      backlinkCounts.set(target, (backlinkCounts.get(target) || 0) + 1);
      affectedTargets.add(target);
    }
  }

  // Удаляем группу за один проход. Последовательные splice/removePath на больших пачках
  // превращают массовую синхронизацию в O(N²) и надолго занимают главный поток.
  async function removePaths(paths, isCancelled = () => false) {
    const remove = paths instanceof Set ? paths : new Set(paths || []);
    if (!remove.size) return 0;
    let write = 0, deleted = 0;
    for (let read = 0; read < cache.length; read++) {
      if (isCancelled()) return deleted;
      const post = cache[read];
      if (remove.has(post.path)) {
        byPath.delete(post.path);
        positionByPath.delete(post.path);
        deleted++;
      } else {
        cache[write] = post;
        positionByPath.set(post.path, write++);
      }
      if ((read + 1) % POST_CHUNK_SIZE === 0) await yieldToMain();
    }
    cache.length = write;
    return deleted;
  }

  // Применяет пачку событий Obsidian/Syncthing к уже построенному списку.
  // Для обычного modify меняются только счётчики затронутых целей; полный проход по resolvedLinks
  // нужен только для структурных событий create/delete/rename, когда Obsidian мог переразрешить ссылки.
  async function applyChanges({ upsertPaths = [], deletePaths = [], rebuildLinks = false } = {}) {
    if (!cache) {
      markDirty();
      return { applied: false, upserted: 0, deleted: 0 };
    }

    const run = generation;
    const upserts = new Set(upsertPaths || []);
    const deletes = new Set(deletePaths || []);
    for (const path of deletes) upserts.delete(path);
    const affectedTargets = new Set();

    if (rebuildLinks) {
      const links = await makeLinkIndexAsync(() => run !== generation, deletes);
      if (!links || run !== generation) return { applied: false, upserted: 0, deleted: 0 };
      backlinkCounts = links.backlinkCounts;
      outgoingByPath = links.outgoingByPath;

      // При переразрешении ссылок проверяем посты порциями. Не создаём cache.slice() с
      // дополнительной копией 15k ссылок на объекты и не блокируем UI на одном длинном цикле.
      const removeAfterResolve = new Set();
      for (let i = 0; i < cache.length; i++) {
        if (run !== generation) return { applied: false, upserted: 0, deleted: 0 };
        const oldPost = cache[i];
        if (upserts.has(oldPost.path) || deletes.has(oldPost.path)) continue;
        const nextTargets = outgoingByPath.get(oldPost.path) || [];
        const previous = oldPost.outlinkPaths || [];
        const same = previous.length === nextTargets.length && previous.every((target, j) => target === nextTargets[j]);
        if (same) {
          oldPost.outlinkPaths = nextTargets;
          oldPost.links = nextTargets.length;
          oldPost.backlinks = backlinkCounts.get(oldPost.path) || 0;
        } else {
          const file = app.vault.getAbstractFileByPath(oldPost.path);
          const updated = includedPost(file, backlinkCounts, outgoingByPath);
          if (!updated) removeAfterResolve.add(oldPost.path);
          else { cache[i] = updated; byPath.set(oldPost.path, updated); }
        }
        if ((i + 1) % POST_CHUNK_SIZE === 0) await yieldToMain();
      }
      if (removeAfterResolve.size) deleted += await removePaths(removeAfterResolve, () => run !== generation);
    } else {
      const resolved = (app.metadataCache && app.metadataCache.resolvedLinks) || {};
      const changedPaths = new Set([...upserts, ...deletes]);
      let processed = 0;
      for (const path of changedPaths) {
        if (run !== generation) return { applied: false, upserted: 0, deleted: 0 };
        const oldTargets = outgoingByPath.get(path) || [];
        const nextTargets = deletes.has(path) ? [] : linkTargetsFor(path, resolved);
        changeBacklinkCounts(oldTargets, nextTargets, affectedTargets);
        if (nextTargets.length) outgoingByPath.set(path, nextTargets); else outgoingByPath.delete(path);
        if ((++processed) % POST_CHUNK_SIZE === 0) await yieldToMain();
      }
    }

    let upserted = 0, deleted = 0;
    if (deletes.size) deleted += await removePaths(deletes, () => run !== generation);

    const removeAfterUpsert = new Set();
    let processedUpserts = 0;
    for (const path of upserts) {
      if (run !== generation) return { applied: false, upserted, deleted };
      const file = app.vault.getAbstractFileByPath(path);
      const post = includedPost(file, backlinkCounts, outgoingByPath);
      const oldIndex = positionByPath.get(path);
      if (!post) {
        if (oldIndex != null) removeAfterUpsert.add(path);
      } else if (oldIndex == null) {
        positionByPath.set(path, cache.length);
        cache.push(post);
        byPath.set(path, post);
        upserted++;
      } else {
        cache[oldIndex] = post;
        byPath.set(path, post);
        upserted++;
      }
      if ((++processedUpserts) % POST_CHUNK_SIZE === 0) await yieldToMain();
    }
    if (removeAfterUpsert.size) deleted += await removePaths(removeAfterUpsert, () => run !== generation);

    // Обновляем backlink-счётчики заметок, на которые указывал изменённый документ.
    if (!rebuildLinks) {
      let processedTargets = 0;
      for (const path of affectedTargets) {
        const post = byPath.get(path);
        if (post) post.backlinks = backlinkCounts.get(path) || 0;
        if ((++processedTargets) % POST_CHUNK_SIZE === 0) await yieldToMain();
      }
    }
    return { applied: true, upserted, deleted, affected: affectedTargets.size };
  }

  function markDirty() {
    generation++;
    cache = null;
    byPath = new Map();
    positionByPath = new Map();
    backlinkCounts = new Map();
    outgoingByPath = new Map();
    pending = null;
    refreshRules();
  }

  return {
    collect,
    collectAsync,
    find: (path) => byPath.get(path) || null,
    applyChanges,
    refresh: () => { markDirty(); },
    markDirty,
    isCached: () => !!cache,
    isBuilding: () => !!pending,
    cacheStats: () => ({ posts: cache ? cache.length : 0, backlinkTargets: backlinkCounts.size, linkSources: outgoingByPath.size }),
  };
};
