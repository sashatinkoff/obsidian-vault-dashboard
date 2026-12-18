// services/indexer.js — необязательный фоновый анализ признаков заметок.
// Индекс и кэш анализа принадлежат плагину, поэтому повторное открытие вида
// повторно использует признаки, рассчитанные в текущем экземпляре плагина.
module.exports = function createIndexer(ctx) {
  let state = { running: false, done: false, i: 0, n: 0 };
  let task = null;
  let generation = 0;
  const subs = new Set();
  const emit = () => subs.forEach((cb) => cb({ ...state }));

  return {
    status: () => ({ ...state }),
    onChange(cb) { subs.add(cb); return () => subs.delete(cb); },
    reset() { generation++; state = { running: false, done: false, i: 0, n: 0 }; task = null; emit(); },
    ensure(posts) {
      if (task) return task;
      const run = generation;
      const currentTask = ctx.content.pendingAsync(posts, ctx.config, () => run !== generation).then((pending) => {
        if (run !== generation || !pending) return { indexed: 0, pending: 0, failed: 0 };
        if (!pending.length) {
          state = { running: false, done: true, i: posts.length, n: posts.length };
          emit();
          // pendingAsync() уже восстановил компактные данные из общего кэша в новые объекты post.
          return { indexed: 0, pending: 0, failed: 0 };
        }

        state = { running: true, done: false, i: 0, n: pending.length };
        emit();
        return ctx.content.preload(pending, (i, n) => {
          if (run !== generation) return;
          state.i = i;
          state.n = n;
          if (i % 20 === 0 || i === n) emit();
        }, ctx.config, true, () => run !== generation);
      }).then((result) => {
        if (run !== generation) return result;
        if (state.running) {
          state = { running: false, done: true, i: state.n, n: state.n };
          emit();
        }
        // Не перестраиваем ленту без необходимости. Если пользователь уже ввёл запрос,
        // повторно применяем только активный запрос, чтобы отобразить актуальные признаки.
        const text = ctx.store.get().filter && ctx.store.get().filter.text;
        if (!ctx.destroyed && text) ctx.actions.setFilter({ text });
        return result;
      }).catch((e) => {
        if (run === generation) {
          state = { running: false, done: false, i: state.i, n: state.n };
          emit();
        }
        throw e;
      }).finally(() => { if (task === currentTask) task = null; });
      task = currentTask;
      return currentTask;
    },
  };
};
