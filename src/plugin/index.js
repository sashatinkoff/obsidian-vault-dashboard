// plugin/index.js — точка сборки плагина: общее ядро, вид-вкладка, code-block, настройки, команды и синхронизация изменений vault.
const { createCore } = require("app/main");
const { JournalStreamView, VIEW_TYPE } = require("plugin/view");
const { JournalStreamSettingTab } = require("plugin/settings-tab");
const registerCodeBlock = require("plugin/code-block");
const registerCommands = require("plugin/commands");
const { debounce } = require("lib/async");

async function setup(plugin) {
  const core = await createCore(plugin);
  plugin.core = core;

  // Изменения в настройках применяем «мягко»: перерисовываем открытые вкладки (code-блоки обновятся при следующем рендере заметки).
  const remount = debounce(async (hard) => {
    await require("services/css-loader")(core.storage);
    core.repo.markDirty();
    if (hard) window.__sfSession = {};
    for (const leaf of plugin.app.workspace.getLeavesOfType(VIEW_TYPE)) if (leaf.view && leaf.view.remount) await leaf.view.remount();
    if (hard) { window.__sfSession = {}; for (const i of [...core.instances]) i.markDirty(); }
  }, 600);
  plugin.scheduleRemount = (hard) => remount(hard);

  // Создание заметки без открытой ленты (команда палитры): минимальный контекст поверх общих настроек.
  plugin.createNote = async () => {
    const { Notice } = require("obsidian");
    try {
      const ctx = { app: plugin.app, config: core.db.data.settings, store: { get: () => ({}) }, openNote: (p) => plugin.app.workspace.openLinkText(p, "", false) };
      await require("services/new-note")(ctx)();
    } catch (e) { console.error("[journal-stream] новая заметка", e); new Notice("Journal Stream: не удалось создать заметку — " + (e && e.message ? e.message : e)); }
  };
  plugin.registerView(VIEW_TYPE, (leaf) => new JournalStreamView(leaf, core));
  registerCodeBlock(plugin, core);
  registerCommands(plugin, core);
  plugin.addSettingTab(new JournalStreamSettingTab(plugin.app, plugin, core));

  // Внешние изменения (в частности, Syncthing) применяем пачкой. modify инвалидирует контент сразу,
  // но обновление карточки ждёт metadataCache.changed: событие changed приходит после обновления кэша YAML/ссылок.
  const pendingUpserts = new Set();
  const pendingDeletes = new Set();
  let rebuildLinks = false;
  let timer = null;
  let flushing = false;
  let disposed = false;

  function scheduleFlush(delay = 500) {
    if (disposed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flushChanges, delay);
  }

  function queueUpsert(file, delay = 500) {
    const path = file && file.path;
    if (!path || !String(path).toLowerCase().endsWith(".md")) return;
    core.content.invalidate(path);
    pendingDeletes.delete(path);
    pendingUpserts.add(path);
    scheduleFlush(delay);
  }

  function queueDelete(fileOrPath, delay = 500) {
    const path = typeof fileOrPath === "string" ? fileOrPath : fileOrPath && fileOrPath.path;
    if (!path || !String(path).toLowerCase().endsWith(".md")) return;
    core.content.invalidate(path);
    pendingUpserts.delete(path);
    pendingDeletes.add(path);
    rebuildLinks = true;
    scheduleFlush(delay);
  }

  async function flushChanges() {
    timer = null;
    if (disposed) return;
    if (flushing) { scheduleFlush(250); return; }
    if (!pendingUpserts.size && !pendingDeletes.size) return;

    const batch = {
      upsertPaths: [...pendingUpserts],
      deletePaths: [...pendingDeletes],
      rebuildLinks,
    };
    pendingUpserts.clear();
    pendingDeletes.clear();
    rebuildLinks = false;
    flushing = true;
    try {
      await core.repo.applyChanges(batch);
      // Рендер строится из уже обновлённого массива. Фильтры и поисковый запрос остаются в store.
      for (const instance of [...core.instances]) instance.refresh ? instance.refresh() : instance.markDirty();
    } catch (e) {
      console.warn("[journal-stream] не удалось применить изменения хранилища", e);
      core.repo.markDirty();
      for (const instance of [...core.instances]) instance.refresh ? instance.refresh() : instance.markDirty();
    } finally {
      flushing = false;
      if (pendingUpserts.size || pendingDeletes.size) scheduleFlush(250);
    }
  }

  // modify наступает до обновления MetadataCache. Инвалидируем текст немедленно, а карточку
  // обновим позже; если MetadataCache.changed придёт, он сократит ожидание до 500 мс.
  plugin.registerEvent(plugin.app.vault.on("modify", (file) => queueUpsert(file, 1600)));
  plugin.registerEvent(plugin.app.vault.on("create", (file) => {
    rebuildLinks = true;
    queueUpsert(file, 500);
  }));
  plugin.registerEvent(plugin.app.vault.on("delete", (file) => queueDelete(file, 500)));
  plugin.registerEvent(plugin.app.vault.on("rename", (file, oldPath) => {
    if (oldPath) queueDelete(oldPath, 500);
    rebuildLinks = true;
    queueUpsert(file, 500);
  }));
  plugin.registerEvent(plugin.app.metadataCache.on("changed", (file) => queueUpsert(file, 500)));
  plugin.registerEvent(plugin.app.metadataCache.on("deleted", (file) => queueDelete(file, 500)));

  // resolved — однократное завершение первичного разрешения ссылок всего vault.
  // Если оно пришло после открытия ленты, пересобираем только список MetadataCache, не тела заметок.
  let initiallyResolved = false;
  plugin.registerEvent(plugin.app.metadataCache.on("resolved", () => {
    if (initiallyResolved || disposed) return;
    initiallyResolved = true;
    core.repo.markDirty();
    for (const instance of [...core.instances]) instance.refresh ? instance.refresh() : instance.markDirty();
  }));

  plugin.__journalStreamSyncDispose = () => {
    disposed = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    pendingUpserts.clear();
    pendingDeletes.clear();
  };
}

function teardown(plugin) {
  if (plugin.__journalStreamSyncDispose) {
    try { plugin.__journalStreamSyncDispose(); } catch (e) {}
    plugin.__journalStreamSyncDispose = null;
  }
  const core = plugin.core;
  if (!core) return;
  for (const i of [...core.instances]) i.destroy();
  core.db.flush();
  const st = document.getElementById(require("services/css-loader").STYLE_ID);
  if (st) st.remove();
}
module.exports = { setup, teardown };
