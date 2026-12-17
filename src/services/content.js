// services/content.js — общий кэш анализа заметок на время жизни плагина.
// Храним компактные признаки анализа и ограниченный LRU-кэш результатов карточек.
// Полнотекстовый поиск читает тела лениво и не сохраняет их в отдельном кэше плагина.
const { analyze } = require("model/analyzer");
const { enrichPost, refreshAttrs } = require("model/post");
const types = require("types");
const { norm } = require("lib/search");
const { stripFrontmatter } = require("lib/text");
const { mapPool } = require("lib/async");

const FEATURE_CACHE_LIMIT = 96;
const INDEX_CONCURRENCY = 2;
const YIELD_EVERY = 4;
const SEARCH_CONCURRENCY = 3;
const SEARCH_PROGRESS_EVERY = 16;
const SEARCH_YIELD_EVERY = 128;

module.exports = function createContent({ app, config = {} }) {
  // Пользовательское значение можно уменьшить, но не поднять выше безопасного лимита.
  const READ_CONCURRENCY = Math.max(1, Math.min(3, Number(config.concurrency) || 3));
  // path -> компактные признаки анализа; полного текста здесь нет.
  const summaryCache = new Map();
  // path + mtime -> полный объект analyze(); ограничен по размеру.
  const featureCache = new Map();
  const inFlight = new Map();
  let generation = 0;
  const pathGenerations = new Map();
  let activeReads = 0;
  const readQueue = [];

  const fileOf = (post) => app.vault.getAbstractFileByPath(post.path);
  const mtimeOf = (file) => file && file.stat ? file.stat.mtime : 0;
  const featureKey = (path, mtime) => `${path}\u0000${mtime}`;
  const yieldToMain = () => new Promise((resolve) => setTimeout(resolve, 8));
  const yieldSearchToMain = () => new Promise((resolve) => setTimeout(resolve, 0));

  async function withReadSlot(task, isCancelled = () => false) {
    if (activeReads >= READ_CONCURRENCY) await new Promise((resolve) => readQueue.push(resolve));
    else activeReads++;
    try {
      // Пока задача ждала свободный слот, запрос мог устареть — не читаем файл зря.
      if (isCancelled()) return null;
      return await task();
    } finally {
      const next = readQueue.shift();
      if (next) next();
      else activeReads--;
    }
  }

  function touchFeatures(key, feats) {
    featureCache.delete(key);
    featureCache.set(key, feats);
    while (featureCache.size > FEATURE_CACHE_LIMIT) featureCache.delete(featureCache.keys().next().value);
  }

  function getFeatures(path, file, mtime) {
    const key = featureKey(path, mtime);
    if (featureCache.has(key)) {
      const feats = featureCache.get(key);
      touchFeatures(key, feats);
      return Promise.resolve(feats);
    }
    if (inFlight.has(key)) return inFlight.get(key);

    const startedAt = generation;
    const pathGeneration = pathGenerations.get(path) || 0;
    const task = withReadSlot(async () => analyze(await app.vault.cachedRead(file)))
      .then((feats) => {
        if (startedAt === generation && pathGeneration === (pathGenerations.get(path) || 0)) touchFeatures(key, feats);
        return feats;
      })
      .finally(() => {
        if (inFlight.get(key) === task) inFlight.delete(key);
        const prefix = path + "\u0000";
        // Версию пути держим только пока по нему действительно выполняется чтение.
        if (![...inFlight.keys()].some((activeKey) => activeKey.startsWith(prefix))) pathGenerations.delete(path);
      });
    inFlight.set(key, task);
    return task;
  }

  function compact(post, feats, config) {
    enrichPost(post, feats, config);
    post.type = types.resolve(post, feats).id;
    post.readMin = feats.readMin;
    return {
      mtime: post.mtime,
      words: feats.words,
      readMin: feats.readMin,
      mediaKinds: [...new Set((feats.media || []).map((m) => m.kind).filter(Boolean))],
      taskCount: feats.tasks ? feats.tasks.total : 0,
      quoteCount: (feats.quotes || []).length,
      quoteRatio: feats.quoteRatio || 0,
      externalCount: (feats.external || []).length,
      type: post.type,
    };
  }

  function saveSummary(path, mtime, summary) {
    summaryCache.set(path, { ...summary, mtime });
  }

  // Воссоздаём все признаки, нужные фильтрам и автоопределению типа, без хранения
  // полного тела заметки на каждом объекте post.
  function applySummary(post, summary, config) {
    post.words = summary.words;
    post.readMin = summary.readMin;

    const media = (summary.mediaKinds || []).map((kind) => ({ kind }));
    const minimalFeats = {
      media,
      byKind: (kind) => media.filter((m) => m.kind === kind),
      tasks: { total: summary.taskCount || 0 },
      quotes: new Array(summary.quoteCount || 0),
      quoteRatio: summary.quoteRatio || 0,
      external: new Array(summary.externalCount || 0),
      words: summary.words || 0,
    };
    // refreshAttrs учитывает настройки текущего вида (например, пользовательские теги цитат).
    const previousFeats = post.feats;
    post.feats = minimalFeats;
    refreshAttrs(post, config);
    post.type = types.resolve(post, minimalFeats).id;
    post.feats = previousFeats || null;
  }

  function inspectPost(post, config, out) {
    const file = fileOf(post);
    if (!file) return;
    const mtime = mtimeOf(file);
    const summary = summaryCache.get(post.path);
    if (summary && summary.mtime === mtime) applySummary(post, summary, config);
    else out.push(post);
  }

  function pending(posts, config) {
    const out = [];
    for (const post of posts || []) inspectPost(post, config, out);
    return out;
  }

  // Повторное открытие тоже может включать десятки тысяч файлов. Применяем готовые
  // компактные записи порциями, отдавая главный поток Obsidian между порциями.
  async function pendingAsync(posts, config, isCancelled = () => false) {
    const out = [];
    const list = posts || [];
    for (let i = 0; i < list.length; i++) {
      if (isCancelled()) return null;
      inspectPost(list[i], config, out);
      if ((i + 1) % 256 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return out;
  }

  async function load(post, config = {}, attempt = 0) {
    const startedAt = generation;
    const file = fileOf(post);
    if (!file) return null;
    const mtime = mtimeOf(file);
    const pathGeneration = pathGenerations.get(post.path) || 0;
    const summary = summaryCache.get(post.path);
    if (summary && summary.mtime === mtime) applySummary(post, summary, config);

    const feats = await getFeatures(post.path, file, mtime);
    const currentFile = fileOf(post);
    const changedDuringRead = startedAt !== generation ||
      pathGeneration !== (pathGenerations.get(post.path) || 0) ||
      !currentFile || mtimeOf(currentFile) !== mtime;
    if (changedDuringRead) {
      // Не сохраняем результат чтения, начатого до внешней синхронизации.
      return attempt < 2 && currentFile ? load(post, config, attempt + 1) : null;
    }

    const compactSummary = compact(post, feats, config);
    saveSummary(post.path, mtime, compactSummary);
    // Полный объект нужен только тем карточкам, которые действительно отображаются.
    post.feats = feats;
    post.type = types.resolve(post, feats).id;
    post.readMin = feats.readMin;
    return feats;
  }

  async function preload(posts, onProgress, config = {}, alreadyPending = false, isCancelled = () => false) {
    const startedAt = generation;
    const work = alreadyPending ? (posts || []) : pending(posts, config);
    const total = work.length;
    let completed = 0;
    let failed = 0;
    if (onProgress) onProgress(0, total);

    await mapPool(work, INDEX_CONCURRENCY, async (post) => {
      if (isCancelled()) return;
      try {
        const file = fileOf(post);
        if (file) {
          const mtime = mtimeOf(file);
          const pathGeneration = pathGenerations.get(post.path) || 0;
          const feats = await getFeatures(post.path, file, mtime);
          if (isCancelled()) return;
          const currentFile = fileOf(post);
          const changedDuringRead = startedAt !== generation ||
            pathGeneration !== (pathGenerations.get(post.path) || 0) ||
            !currentFile || mtimeOf(currentFile) !== mtime;
          if (!changedDuringRead) {
            const summary = compact(post, feats, config);
            saveSummary(post.path, mtime, summary);
            // Вне видимой области оставляем только компактные признаки для фильтров.
            post.feats = null;
          }
        }
      } catch (e) {
        failed++;
        console.warn("[journal-stream] не удалось прочитать", post.path, e);
      } finally {
        completed++;
        if (onProgress) onProgress(completed, total);
        // Не позволяем длинной цепочке Promise/microtask вытеснить отрисовку интерфейса.
        if (completed % YIELD_EVERY === 0) await yieldToMain();
      }
    });
    return { total: (posts || []).length, pending: total, indexed: total - failed, failed };
  }

  function invalidate(path) {
    if (!path) return;
    const clean = String(path);
    const prefix = clean + "\u0000";
    const hasInflight = [...inFlight.keys()].some((key) => key.startsWith(prefix));
    if (hasInflight) pathGenerations.set(clean, (pathGenerations.get(clean) || 0) + 1);
    summaryCache.delete(clean);
    for (const key of featureCache.keys()) if (key.startsWith(prefix)) featureCache.delete(key);
    for (const key of inFlight.keys()) if (key.startsWith(prefix)) inFlight.delete(key);
  }

  function clear() {
    generation++;
    pathGenerations.clear();
    summaryCache.clear();
    featureCache.clear();
    inFlight.clear();
  }

  // Полнотекстовый поиск — ленивый: читаем только заметки, прошедшие остальные фильтры.
  // В отличие от прежней версии, поиск не делает искусственную паузу после каждых 8 файлов
  // и публикует найденные совпадения порциями, не дожидаясь окончания всего прохода.
  // Тела не помещаются в отдельный кэш плагина; cachedRead использует механизм Obsidian.
  function makeBodyMatchers(words) {
    return words.map((word) => {
      // Query уже нормализован (ё -> е). В теле допускаем обе буквы, без копирования
      // и lowerCase() всего содержимого каждого Markdown-файла.
      const escaped = String(word).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/е/g, "[её]");
      return new RegExp(escaped, "i");
    });
  }

  async function search(posts, query, isCancelled = () => false, onProgress = null) {
    const words = norm(String(query || "").trim()).split(/\s+/).filter(Boolean);
    const matches = new Set();
    const list = posts || [];
    if (!words.length) return { matches, scanned: 0, failed: 0 };

    const bodyMatchers = makeBodyMatchers(words);
    let completed = 0;
    let failed = 0;
    const concurrency = Math.min(SEARCH_CONCURRENCY, READ_CONCURRENCY);
    await mapPool(list, concurrency, async (post) => {
      if (isCancelled()) return;
      try {
        const metadata = post.search || "";
        // Слова, уже найденные в метаданных, не нужно повторно проверять в теле.
        const missingMatchers = [];
        for (let i = 0; i < words.length; i++) {
          if (!metadata.includes(words[i])) missingMatchers.push(bodyMatchers[i]);
        }
        if (!missingMatchers.length) {
          matches.add(post.path);
          return;
        }

        const file = fileOf(post);
        if (!file) return;
        const mtime = mtimeOf(file);
        const key = featureKey(post.path, mtime);
        let body = null;

        // Видимая карточка или недавний анализ уже могли загрузить тело. Используем его,
        // но не создаём отдельный поисковый кэш и не удерживаем новые копии текста.
        const cachedFeats = featureCache.get(key);
        if (cachedFeats) {
          touchFeatures(key, cachedFeats);
          body = cachedFeats.body;
        } else {
          // post.feats может пережить внешнюю синхронизацию с тем же mtime.
          // Поэтому после промаха LRU читаем актуальный файл через Obsidian.
          const raw = await withReadSlot(() => app.vault.cachedRead(file), isCancelled);
          if (isCancelled() || raw == null) return;
          body = stripFrontmatter(raw);
        }

        if (missingMatchers.every((matcher) => matcher.test(body))) matches.add(post.path);
      } catch (e) {
        failed++;
        // Одна нечитаемая заметка не прерывает поиск по остальным.
      } finally {
        completed++;
        if (onProgress && (completed % SEARCH_PROGRESS_EVERY === 0 || completed === list.length)) {
          onProgress(completed, list.length, failed, matches);
        }
        // cachedRead обычно сам отдаёт управление event loop. Дополнительный yield нужен
        // только при часто уже-кэшированных Promise, но раз в 128 заметок, а не каждые 8.
        if (completed % SEARCH_YIELD_EVERY === 0) await yieldSearchToMain();
      }
    });
    if (onProgress && completed !== list.length && !isCancelled()) onProgress(completed, list.length, failed, matches);
    return { matches, scanned: completed, failed };
  }

  return {
    load, preload, pending, pendingAsync, search, invalidate, clear,
    cacheStats: () => ({ summaries: summaryCache.size, features: featureCache.size, inFlight: inFlight.size }),
  };
};
