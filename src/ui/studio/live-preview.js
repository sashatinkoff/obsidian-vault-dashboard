// ui/studio/live-preview.js — живой отклик хранилища: число совпадений, время выполнения, первые заметки.
const { h, clear } = require("lib/dom");
const { icon } = require("lib/icons");
const pipeline = require("filters/pipeline");
const richLink = require("ui/common/rich-link");
const { fmtNum } = require("lib/ru");
const { norm } = require("lib/search");

module.exports = function livePreview(ctx, posts) {
  const el = h("section", { class: "sf-livepreview" });
  let generation = 0;
  let featureGeneration = 0;
  let featureKey = null;
  let featurePendingKey = null;
  let disposed = false;
  let activeKey = null;
  let activeMatches = null;

  function keyOf(state) {
    const f = state.filter || {};
    const base = {
      any: f.any || [], all: f.all || [], not: f.not || [], attrs: f.attrs || [],
      types: f.types || [], sources: f.sources || [], period: f.period || "all",
      day: f.day || "", dateFrom: f.dateFrom || "", dateTo: f.dateTo || "",
      minBacklinks: f.minBacklinks || 0,
    };
    return norm(String(f.text || "").trim()) + "\u0000" + JSON.stringify(base);
  }

  function bodyFeatureRequest(state) {
    const f = state.filter || {};
    const bodyAttrs = (f.attrs || []).filter((a) => a === "quote" || a === "link");
    const bodyTypes = (f.types || []).filter((t) => t === "quote" || t === "link");
    if (!bodyAttrs.length && !bodyTypes.length) return null;
    const coarseFilter = {
      ...f,
      attrs: (f.attrs || []).filter((a) => a !== "quote" && a !== "link"),
      types: (f.types || []).filter((t) => t !== "quote" && t !== "link"),
      text: "",
    };
    const candidates = pipeline.searchCandidates(posts, { ...state, filter: coarseFilter }, { config: ctx.config, flags: ctx.flags });
    const key = JSON.stringify({
      any: coarseFilter.any || [], all: coarseFilter.all || [], not: coarseFilter.not || [],
      attrs: coarseFilter.attrs || [], types: coarseFilter.types || [], sources: coarseFilter.sources || [],
      period: coarseFilter.period || "all", day: coarseFilter.day || "", dateFrom: coarseFilter.dateFrom || "",
      dateTo: coarseFilter.dateTo || "", minBacklinks: coarseFilter.minBacklinks || 0, bodyAttrs, bodyTypes,
    });
    return { key, candidates };
  }

  function render(textMatches, pending = false, pendingLabel = "Поиск…") {
    clear(el);
    const t0 = performance.now();
    const { list } = pipeline.run(posts, ctx.store.get(), { config: ctx.config, flags: ctx.flags, textMatches });
    const ms = Math.max(0.1, performance.now() - t0).toFixed(1);
    el.append(
      h("div", { class: "sf-livepreview__head" },
        h("span", { class: "sf-counter" }, h("span", { class: "sf-counter__dot" }), pending ? pendingLabel : `Найдено: ${fmtNum(list.length)}`),
        h("span", { class: "sf-muted" }, icon("clock", { size: 12 }), ` ${ms} мс`)),
      h("div", { class: "sf-livepreview__list" }, list.slice(0, 6).map((p) => richLink(ctx, p)), !pending && !list.length && h("span", { class: "sf-muted" }, "Ничего не найдено")));
  }

  function ensureBodyFeatures(request) {
    if (!request) {
      if (featurePendingKey !== null) { featureGeneration++; featurePendingKey = null; }
      return false;
    }
    if (request.key === featureKey) return false;
    if (request.key === featurePendingKey) return true;

    featureGeneration++;
    // Отменяем предпросмотр старого набора условий, пока вычисляются признаки тела.
    generation++;
    activeKey = null;
    activeMatches = null;
    const my = featureGeneration;
    featurePendingKey = request.key;
    render(null, true, "Анализ…");
    ctx.content.pendingAsync(request.candidates, ctx.config, () => my !== featureGeneration).then((pending) => {
      if (my !== featureGeneration || !pending) return null;
      return ctx.content.preload(pending, null, ctx.config, true, () => my !== featureGeneration);
    }).then(() => {
      if (my !== featureGeneration || disposed || ctx.destroyed) return;
      featureKey = request.key;
      featurePendingKey = null;
      draw();
    }).catch((e) => {
      if (my !== featureGeneration) return;
      console.warn("[journal-stream] анализ фильтра предпросмотра", e);
      featureKey = request.key;
      featurePendingKey = null;
      draw();
    });
    return true;
  }

  function draw() {
    if (disposed) return;
    const state = ctx.store.get();
    if (ensureBodyFeatures(bodyFeatureRequest(state))) return;

    const query = String((state.filter && state.filter.text) || "").trim();
    if (!query) {
      generation++;
      activeKey = null;
      activeMatches = null;
      render(null);
      return;
    }
    const key = keyOf(state);
    if (key === activeKey) {
      if (activeMatches) render(activeMatches);
      return;
    }
    activeKey = key;
    activeMatches = null;
    const my = ++generation;
    const candidates = pipeline.searchCandidates(posts, state, { config: ctx.config, flags: ctx.flags });
    render(null, true);
    ctx.content.search(candidates, query, () => my !== generation).then(({ matches }) => {
      if (my !== generation || disposed || ctx.destroyed) return;
      activeMatches = matches;
      render(activeMatches);
    }).catch((e) => {
      if (my !== generation || disposed) return;
      console.warn("[journal-stream] поиск предпросмотра", e);
      activeMatches = new Set();
      render(activeMatches);
    });
  }

  draw();
  const off = ctx.store.subscribe(draw, ["filter", "quick", "seed"]);
  return { el, dispose: () => { disposed = true; generation++; featureGeneration++; off(); } };
};
