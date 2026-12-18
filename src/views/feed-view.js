// views/feed-view.js — фабрика экранов-лент (Лента, Бенто).
// Полнотекстовый поиск выполняется лениво: сначала фильтры по MetadataCache,
// затем cachedRead только для оставшихся кандидатов. Тела заметок не сохраняются.
const { h, clear } = require("lib/dom");
const { norm } = require("lib/search");
const toolbar = require("ui/feed/toolbar");
const quickbar = require("ui/filters/quickbar");
const filterPanel = require("ui/filters/filter-panel");
const feed = require("ui/feed/feed");
const pipeline = require("filters/pipeline");
const mobileBar = require("ui/feed/mobile-bar");

module.exports = function createFeedView({ id, title, icon, fixedLayout }) {
  return {
    id, title, icon,
    async render(ctx, el) {
      const { store, config } = ctx;
      const posts = await ctx.repo.collectAsync();
      if (!posts || (ctx.isRenderCurrent && !ctx.isRenderCurrent())) return () => {};

      const refresh = () => { ctx.repo.refresh(); ctx.content.clear(); ctx.indexer.reset(); ctx.reload(); };
      const env = { config, flags: ctx.flags };

      // Небольшой канал состояния для поля поиска (не индексатор заметок).
      const searchListeners = new Set();
      ctx.searchStatus = {
        state: { running: false, completed: 0, total: 0 },
        set(next) {
          this.state = { ...this.state, ...next };
          searchListeners.forEach((cb) => cb(this.state));
        },
        subscribe(cb) {
          searchListeners.add(cb);
          cb(this.state);
          return () => searchListeners.delete(cb);
        },
      };
      const searchStatus = ctx.searchStatus;

      // Мобильная версия: только «Фильтры»; на десктопе — шапка и панели.
      const mobile = !!(ctx.rootEl && ctx.rootEl.classList.contains("is-mobile"));
      const top = mobile
        ? (() => { const b = mobileBar(ctx, { posts, withLayouts: !fixedLayout, onRefresh: refresh }); return { els: [b.el], setCount: b.setCount, dispose: b.dispose }; })()
        : (() => {
          const tb = toolbar(ctx, { title, posts, withLayouts: !fixedLayout, onRefresh: refresh });
          const qb = quickbar(ctx, { posts }), fp = filterPanel(ctx, { posts, variant: "stream" });
          return { els: [tb.el, qb.el, fp.el], setCount: tb.setCount, dispose: () => { tb.dispose(); qb.dispose(); fp.dispose(); } };
        })();
      const region = h("div", { class: "sf-feed-region" });
      el.append(...top.els, region);

      let current = null;
      let keepTimer = null;
      let searchGeneration = 0;
      let featureGeneration = 0;
      let featureKey = null;
      let featurePendingKey = null;
      let disposed = false;
      let searchKey = null;
      let searchMatches = null;
      let partialRenderTimer = null;
      let lastPartialRenderCount = -1;

      function clearPartialRender() {
        if (partialRenderTimer !== null) clearTimeout(partialRenderTimer);
        partialRenderTimer = null;
        lastPartialRenderCount = -1;
      }

      function schedulePartialRender(myGeneration, matches) {
        if (myGeneration !== searchGeneration || disposed || ctx.destroyed) return;
        searchMatches = matches;
        if (partialRenderTimer !== null) return;
        partialRenderTimer = setTimeout(() => {
          partialRenderTimer = null;
          if (myGeneration !== searchGeneration || disposed || ctx.destroyed) return;
          const count = searchMatches ? searchMatches.size : 0;
          if (count !== lastPartialRenderCount) {
            lastPartialRenderCount = count;
            renderFeed(searchMatches);
          }
        }, 180);
      }

      function renderFeed(textMatches) {
        const s = store.get();
        // Пока лента перестраивается, держим прежнюю высоту — иначе прокрутка прыгает.
        const prevH = region.offsetHeight;
        if (prevH) {
          region.style.minHeight = prevH + "px";
          clearTimeout(keepTimer);
          keepTimer = setTimeout(() => { region.style.minHeight = ""; }, 700);
        }
        const { list } = pipeline.run(posts, s, { ...env, textMatches });
        top.setCount(list.length);
        ctx.navList = list.map((p) => p.path);
        if (current && current.sfDispose) current.sfDispose();
        clear(region);
        current = feed(ctx, { posts: list, layout: fixedLayout || s.layout, page: s.page });
        region.append(current);
      }

      // Ключ зависит только от запроса и фильтров, сокращающих список кандидатов.
      // Сортировка, раскладка и пагинация не требуют повторного чтения Markdown.
      function makeSearchKey(state) {
        const f = state.filter || {};
        const candidateFilter = {
          any: f.any || [], all: f.all || [], not: f.not || [], attrs: f.attrs || [],
          types: f.types || [], sources: f.sources || [], period: f.period || "all",
          day: f.day || "", dateFrom: f.dateFrom || "", dateTo: f.dateTo || "",
          minBacklinks: f.minBacklinks || 0,
        };
        return norm(String(f.text || "").trim()) + "\u0000" + JSON.stringify(candidateFilter);
      }

      function bodyFeatureRequest(state) {
        const f = state.filter || {};
        const bodyAttrs = (f.attrs || []).filter((a) => a === "quote" || a === "link");
        const bodyTypes = (f.types || []).filter((t) => t === "quote" || t === "link");
        if (!bodyAttrs.length && !bodyTypes.length) return null;
        // Эти признаки нельзя достоверно определить только по MetadataCache.
        // Убираем их на время отбора кандидатов и анализируем тела только после явного выбора.
        const coarseFilter = {
          ...f,
          attrs: (f.attrs || []).filter((a) => a !== "quote" && a !== "link"),
          types: (f.types || []).filter((t) => t !== "quote" && t !== "link"),
          text: "",
        };
        const candidates = pipeline.searchCandidates(posts, { ...state, filter: coarseFilter }, env);
        const key = JSON.stringify({
          any: coarseFilter.any || [], all: coarseFilter.all || [], not: coarseFilter.not || [],
          attrs: coarseFilter.attrs || [], types: coarseFilter.types || [], sources: coarseFilter.sources || [],
          period: coarseFilter.period || "all", day: coarseFilter.day || "", dateFrom: coarseFilter.dateFrom || "",
          dateTo: coarseFilter.dateTo || "", minBacklinks: coarseFilter.minBacklinks || 0,
          bodyAttrs, bodyTypes,
        });
        return { key, candidates };
      }

      function ensureBodyFeatures(request) {
        if (!request) {
          if (featurePendingKey !== null) { featureGeneration++; featurePendingKey = null; }
          return false;
        }
        if (request.key === featureKey) return false;
        if (request.key === featurePendingKey) return true;

        featureGeneration++;
        // Любой уже запущенный полнотекстовый поиск устарел относительно новых условий.
        searchGeneration++;
        clearPartialRender();
        searchKey = null;
        searchMatches = null;
        const my = featureGeneration;
        featurePendingKey = request.key;
        searchStatus.set({ running: true, phase: "analysis", completed: 0, total: request.candidates.length });
        ctx.content.pendingAsync(request.candidates, config, () => my !== featureGeneration).then((pending) => {
          if (my !== featureGeneration || !pending) return null;
          return ctx.content.preload(pending, (completed, total) => {
            if (my === featureGeneration) searchStatus.set({ running: true, phase: "analysis", completed, total });
          }, config, true, () => my !== featureGeneration);
        }).then(() => {
          if (my !== featureGeneration || disposed || ctx.destroyed) return;
          featureKey = request.key;
          featurePendingKey = null;
          searchStatus.set({ running: false, phase: "analysis", completed: request.candidates.length, total: request.candidates.length });
          drawFeed();
        }).catch((e) => {
          if (my !== featureGeneration) return;
          console.warn("[journal-stream] анализ для фильтра", e);
          featurePendingKey = null;
          // Не зацикливаем повторный запуск; показываем то, что известно по метаданным.
          featureKey = request.key;
          searchStatus.set({ running: false, phase: "analysis", completed: 0, total: request.candidates.length });
          drawFeed();
        });
        return true;
      }

      function drawFeed() {
        if (disposed) return;
        const s = store.get();
        if (ensureBodyFeatures(bodyFeatureRequest(s))) return;
        const query = String((s.filter && s.filter.text) || "").trim();
        if (!query) {
          // Отмена незавершённого запроса и обычная быстрая отрисовка без чтения тел.
          searchGeneration++;
          clearPartialRender();
          searchKey = null;
          searchMatches = null;
          searchStatus.set({ running: false, completed: 0, total: 0, results: 0 });
          renderFeed(null);
          return;
        }

        const key = makeSearchKey(s);
        if (key === searchKey) {
          // Поиск уже завершён: менялись только раскладка/сортировка/страница.
          if (searchMatches) renderFeed(searchMatches);
          return; // либо тот же запрос ещё выполняется — не запускаем его повторно
        }

        searchKey = key;
        clearPartialRender();
        searchMatches = new Set();
        const myGeneration = ++searchGeneration;
        const candidates = pipeline.searchCandidates(posts, s, env);
        searchStatus.set({ running: true, phase: "search", completed: 0, total: candidates.length, results: 0 });
        // Не оставляем на экране результаты предыдущего запроса: показываем состояние поиска.
        renderFeed(searchMatches);

        ctx.content.search(candidates, query, () => myGeneration !== searchGeneration, (completed, total, failed, matches) => {
          if (myGeneration !== searchGeneration) return;
          searchStatus.set({ running: true, phase: "search", completed, total, failed, results: matches ? matches.size : 0 });
          schedulePartialRender(myGeneration, matches || searchMatches);
        }).then(({ matches }) => {
          if (myGeneration !== searchGeneration || disposed || ctx.destroyed) return;
          clearPartialRender();
          searchMatches = matches;
          searchStatus.set({ running: false, phase: "search", completed: candidates.length, total: candidates.length, results: matches.size });
          renderFeed(searchMatches);
        }).catch((e) => {
          if (myGeneration !== searchGeneration) return;
          clearPartialRender();
          console.warn("[journal-stream] полнотекстовый поиск", e);
          searchMatches = new Set();
          searchStatus.set({ running: false, completed: candidates.length, total: candidates.length });
          renderFeed(searchMatches);
        });
      }

      drawFeed();
      const unsub = store.subscribe(drawFeed, ["filter", "quick", "seed", "randomCount", "layout", "page"]);

      // Полный анализ всех тел оставлен только как явная настройка для точного определения
      // контентных типов/атрибутов. Он больше не нужен для полнотекстового поиска.
      if (config.deepScan) {
        let cancelled = false, started = false, timer = null, idleId = null;
        const start = () => {
          if (cancelled || ctx.destroyed) return;
          started = true;
          ctx.indexer.ensure(posts).catch((e) => console.warn("[journal-stream] фоновый анализ", e));
        };
        const win = typeof window !== "undefined" ? window : null;
        // Не форсируем тяжёлый обход всего vault через timeout: requestIdleCallback
        // запускает его только в свободное время. На WebView без rIC откладываем минимум на 30 с.
        if (win && typeof win.requestIdleCallback === "function") idleId = win.requestIdleCallback(start);
        else timer = setTimeout(start, 30000);
        const previous = unsub;
        ctx.onSearchViewDispose = () => {
          cancelled = true;
          if (timer !== null) clearTimeout(timer);
          if (idleId !== null && win && typeof win.cancelIdleCallback === "function") win.cancelIdleCallback(idleId);
          if (started) ctx.indexer.reset();
          previous();
        };
      }

      return () => {
        disposed = true;
        searchGeneration++;
        clearPartialRender();
        ctx.navList = null;
        searchStatus.set({ running: false, completed: 0, total: 0 });
        if (ctx.searchStatus === searchStatus) ctx.searchStatus = null;
        clearTimeout(keepTimer);
        if (ctx.onSearchViewDispose) { ctx.onSearchViewDispose(); ctx.onSearchViewDispose = null; }
        else unsub();
        if (current && current.sfDispose) current.sfDispose();
        top.dispose();
      };
    },
  };
};
