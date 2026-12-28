'use strict';

(function attachTabHarborConfigSync(globalScope) {
  const {
    normalizeQuickShortcuts: apiNormalizeQuickShortcuts,
  } = globalScope.TabOutThemeControls || {};

  const {
    normalizeSavedTabSessions: apiNormalizeSavedTabSessions,
  } = globalScope.TabHarborTabSessions || {};

  const CONFIG_VERSION = 1;
  const STORAGE_KEYS = [
    'themePreferences',
    'quickShortcuts',
    'savedTabSessions',
    'languagePreference',
    'todos',
    'sessionGroups',
    'groupOrder',
    'groupTabOrder',
    'groupLabelOverrides',
    'savedTabSessionOrder',
    'savedTabSessionCollapsedState',
    'chromeTabGroupsEnabled',
    'importedChromeSessionGroups',
    'deferredTriggerPosition',
    'popupView',
  ];

  // Keys synced through chrome.storage.sync. Ephemeral open-tab ID maps
  // (sessionGroups, groupTabOrder, importedChromeSessionGroups) are excluded
  // because tab IDs are only valid within one browser session.
  const ACCOUNT_SYNC_KEYS = [
    'themePreferences',
    'quickShortcuts',
    'savedTabSessions',
    'languagePreference',
    'todos',
    'groupOrder',
    'groupLabelOverrides',
    'savedTabSessionOrder',
    'savedTabSessionCollapsedState',
    'chromeTabGroupsEnabled',
    'deferredTriggerPosition',
    'popupView',
  ];

  const ACCOUNT_SYNC_ENABLED_KEY = 'accountSyncEnabled';
  const ACCOUNT_SYNC_META_KEY = 'accountSyncMeta';
  const SYNC_META_KEY = 'tabHarborSync_meta';
  const SYNC_CHUNK_PREFIX = 'tabHarborSync_chunk_';
  // Chromium chrome.storage.sync enforces 8,192 bytes per item (key + JSON
  // value) and 102,400 bytes total. Keep generous safety margins.
  const SYNC_CHUNK_MAX_BYTES = 7000;
  const SYNC_TOTAL_MAX_BYTES = 90000;
  const MAX_SYNC_DATA_URI_CHARS = 2048;

  const STORAGE_DEFAULTS = {
    themePreferences: null,
    quickShortcuts: [],
    savedTabSessions: [],
    languagePreference: 'auto',
    todos: [],
    sessionGroups: { groups: [], assignments: {} },
    groupOrder: { sessionOrder: [], pinnedOrder: [], pinEnabled: false },
    groupTabOrder: {},
    groupLabelOverrides: {},
    savedTabSessionOrder: [],
    savedTabSessionCollapsedState: {},
    chromeTabGroupsEnabled: false,
    importedChromeSessionGroups: { entries: [] },
    deferredTriggerPosition: { top: null },
    popupView: 'shortcuts',
  };

  let applyingAccountSyncDepth = 0;
  let suppressAutoPushUntil = 0;

  function isValidConfigObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function utf8ByteLength(str) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(str).length;
    }
    return unescape(encodeURIComponent(str)).length;
  }

  // Backups carry a poster and descriptive metadata only. A resource ID is
  // device-local authority to play a blob, so strip it on both export and
  // import (including backups produced by older builds).
  function portableThemePreferences(value) {
    if (!isValidConfigObject(value)) return value;
    const next = { ...value };
    if (isValidConfigObject(value.videoMeta)) {
      const metadataKeys = ['name', 'type', 'size', 'width', 'height', 'duration', 'savedAt'];
      next.videoMeta = Object.fromEntries(metadataKeys
        .filter(key => Object.hasOwn(value.videoMeta, key))
        .map(key => [key, value.videoMeta[key]]));
    }
    delete next.videoBlob;
    delete next.videoUrl;
    return next;
  }

  // Account sync strips device-local wallpaper/video payloads so the synced
  // config fits comfortably within chrome.storage.sync's 100 KB quota.
  function syncableThemePreferences(value) {
    if (!isValidConfigObject(value)) return { value, strippedMedia: false };
    const next = portableThemePreferences(value);
    const hadMedia = Boolean(
      next.customBackground
      || next.videoPoster
      || next.videoMeta
      || next.backgroundType === 'image'
      || next.backgroundType === 'video'
    );
    delete next.customBackground;
    delete next.videoPoster;
    delete next.videoMeta;
    if (next.backgroundType === 'image' || next.backgroundType === 'video') {
      next.backgroundType = 'none';
    }
    return { value: next, strippedMedia: hadMedia };
  }

  // Preserve the current device's custom image/video wallpaper when applying
  // synced themePreferences from another browser or device.
  function mergeSyncedThemeWithLocalMedia(incomingTheme, localTheme) {
    if (!isValidConfigObject(incomingTheme)) return incomingTheme;
    const merged = portableThemePreferences(incomingTheme);
    if (!isValidConfigObject(localTheme)) return merged;

    const localHasImage = localTheme.backgroundType === 'image' && Boolean(localTheme.customBackground);
    const localHasVideo = localTheme.backgroundType === 'video'
      && Boolean(localTheme.videoMeta || localTheme.videoPoster);

    if (localHasImage) {
      merged.backgroundType = 'image';
      merged.customBackground = localTheme.customBackground;
    } else if (localHasVideo) {
      merged.backgroundType = 'video';
      if (localTheme.videoPoster !== undefined) merged.videoPoster = localTheme.videoPoster;
      if (localTheme.videoMeta !== undefined) merged.videoMeta = localTheme.videoMeta;
    }
    return merged;
  }

  async function exportConfig() {
    const data = await chrome.storage.local.get(STORAGE_KEYS);
    const config = {
      version: CONFIG_VERSION,
      exportedAt: new Date().toISOString(),
    };
    for (const key of STORAGE_KEYS) {
      // chrome.storage.local.get(keys[]) resolves every requested key — unset
      // keys come back as undefined, not absent. Serialize those as explicit
      // null so importConfig can reset them to defaults on the target device
      // (a missing key would be skipped by the importer instead).
      const value = data[key];
      config[key] = value === undefined ? null
        : (key === 'themePreferences' ? portableThemePreferences(value) : value);
    }
    return JSON.stringify(config, null, 2);
  }

  function getDefaultValue(key) {
    const value = STORAGE_DEFAULTS[key];
    if (Array.isArray(value)) return [];
    if (value && typeof value === 'object') return structuredClone(value);
    return value;
  }

  function isValidImportValue(key, value) {
    if (value === null || value === undefined) return true;
    if (key === 'quickShortcuts' || key === 'savedTabSessions' || key === 'todos' || key === 'savedTabSessionOrder') {
      return Array.isArray(value);
    }
    if (key === 'languagePreference') return typeof value === 'string';
    if (key === 'popupView') return typeof value === 'string';
    if (key === 'chromeTabGroupsEnabled') return typeof value === 'boolean';
    return isValidConfigObject(value);
  }

  function validateImportData(parsed) {
    if (!isValidConfigObject(parsed)) {
      throw new Error('Invalid config: root must be an object');
    }
    const version = parsed.version == null ? CONFIG_VERSION : parsed.version;
    if (version !== CONFIG_VERSION) {
      throw new Error(`Invalid config: unsupported config version ${version}`);
    }
    const hasKey = STORAGE_KEYS.some(key => key in parsed);
    if (!hasKey) {
      throw new Error('Invalid config: missing recognized data keys');
    }
    for (const key of STORAGE_KEYS) {
      if (key in parsed && !isValidImportValue(key, parsed[key])) {
        const arrayKeys = ['quickShortcuts', 'savedTabSessions', 'todos', 'savedTabSessionOrder'];
        const message = arrayKeys.includes(key)
          ? `${key} must be an array`
          : `${key} has an invalid value`;
        throw new Error(`Invalid config: ${message}`);
      }
    }
  }

  function normalizeImportValue(key, value) {
    if (value === null || value === undefined) return getDefaultValue(key);
    if (key === 'themePreferences') return portableThemePreferences(value);
    if (key === 'quickShortcuts') {
      return apiNormalizeQuickShortcuts ? apiNormalizeQuickShortcuts(value) : value;
    }
    if (key === 'savedTabSessions') {
      return apiNormalizeSavedTabSessions ? apiNormalizeSavedTabSessions(value) : value;
    }
    return value;
  }

  const MERGEABLE_LIST_KEYS = new Set(['quickShortcuts', 'savedTabSessions', 'todos']);
  const PREFERENCE_KEYS = new Set(STORAGE_KEYS.filter(key => !MERGEABLE_LIST_KEYS.has(key)));

  function mergeImportValue(current, incoming, key = '') {
    if (incoming === null || incoming === undefined) return current;
    if (Array.isArray(incoming)) {
      if (!MERGEABLE_LIST_KEYS.has(key)) return incoming;
      const merged = Array.isArray(current) ? current.map(item => item) : [];
      for (const item of incoming) {
        const id = item && typeof item === 'object' ? item.id : undefined;
        const index = id == null ? -1 : merged.findIndex(existing => existing && typeof existing === 'object' && existing.id === id);
        if (index >= 0) merged[index] = mergeImportValue(merged[index], item);
        else if (id == null || !merged.some(existing => existing === item || (existing && typeof existing === 'object' && existing.id === id))) merged.push(item);
      }
      return merged;
    }
    if (isValidConfigObject(incoming)) {
      const merged = isValidConfigObject(current) ? { ...current } : {};
      for (const [key, value] of Object.entries(incoming)) {
        if (value === null || value === undefined) continue;
        merged[key] = key in merged ? mergeImportValue(merged[key], value, key) : value;
      }
      return merged;
    }
    return incoming;
  }

  async function importConfig(jsonString, options = {}) {
    let parsed;
    try {
      parsed = JSON.parse(jsonString);
    } catch {
      throw new Error('Invalid file: not valid JSON');
    }

    validateImportData(parsed);

    const mode = options.mode || 'replace';
    const includePreferences = options.includePreferences === true;
    if (mode !== 'replace' && mode !== 'incremental') throw new Error(`Invalid import mode: ${mode}`);

    const storagePayload = {};
    const currentData = mode === 'incremental' ? await chrome.storage.local.get(STORAGE_KEYS) : {};
    for (const key of STORAGE_KEYS) {
      if (!(key in parsed)) continue;
      if (mode === 'incremental') {
        if (!includePreferences && PREFERENCE_KEYS.has(key)) continue;
        // Nulls in full backups mean "not present" during incremental import.
        if (parsed[key] === null || parsed[key] === undefined) continue;
        const incoming = normalizeImportValue(key, parsed[key]);
        storagePayload[key] = key in currentData
          ? mergeImportValue(currentData[key], incoming, key)
          : incoming;
      } else {
        storagePayload[key] = normalizeImportValue(key, parsed[key]);
      }
    }

    if (Object.keys(storagePayload).length === 0) {
      throw new Error('Invalid config: no valid data to import');
    }

    await chrome.storage.local.set(storagePayload);
    // chromeTabGroupsMeta was a session-local Chrome id cache accidentally
    // exported by older builds. Never import it across devices; removing it
    // also prevents an old config from being mistaken for durable ownership.
    try {
      await chrome.storage.local.remove?.('chromeTabGroupsMeta');
    } catch {}

    return { importedKeys: Object.keys(storagePayload), mode, includePreferences: mode === 'incremental' && includePreferences };
  }

  function isAccountSyncSupported() {
    return Boolean(
      typeof chrome !== 'undefined'
      && chrome?.storage?.sync
      && typeof chrome.storage.sync.get === 'function'
      && typeof chrome.storage.sync.set === 'function'
    );
  }

  function isApplyingAccountSync() {
    return applyingAccountSyncDepth > 0 || Date.now() < suppressAutoPushUntil;
  }

  function stripLargeShortcutIcons(shortcuts) {
    if (!Array.isArray(shortcuts)) return { shortcuts, strippedIcons: false };
    let strippedIcons = false;
    const next = shortcuts.map((item) => {
      if (!isValidConfigObject(item)) return item;
      const iconStr = typeof item.icon === 'string' ? item.icon : '';
      const isLargeDataUri = iconStr.startsWith('data:') && iconStr.length > MAX_SYNC_DATA_URI_CHARS;
      if (!isLargeDataUri) return item;
      strippedIcons = true;
      const copy = { ...item, icon: '' };
      if (copy.iconKind === 'image') copy.iconKind = 'site';
      return copy;
    });
    return { shortcuts: next, strippedIcons };
  }

  function chunkStringForSync(text, maxItemBytes = SYNC_CHUNK_MAX_BYTES, keyPrefix = SYNC_CHUNK_PREFIX) {
    const chunks = [];
    let index = 0;
    while (index < text.length) {
      const key = `${keyPrefix}${chunks.length}`;
      const keyBytes = utf8ByteLength(key);
      const budget = maxItemBytes - keyBytes;
      if (budget < 64) {
        throw new Error('Sync chunk byte budget is too small');
      }

      // Start with an optimistic slice and shrink/grow via binary search so
      // escaped JSON quotes and multibyte UTF-8 characters always stay under
      // Chrome's QUOTA_BYTES_PER_ITEM limit.
      let low = 1;
      let high = Math.min(text.length - index, budget);
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        const candidate = text.slice(index, index + mid);
        if (utf8ByteLength(JSON.stringify(candidate)) <= budget) {
          low = mid;
        } else {
          high = mid - 1;
        }
      }

      let end = index + low;
      // Do not split a UTF-16 surrogate pair across chunk boundaries.
      if (end < text.length) {
        const code = text.charCodeAt(end - 1);
        if (code >= 0xD800 && code <= 0xDBFF && end - 1 > index) {
          end -= 1;
        }
      }

      chunks.push(text.slice(index, end));
      index = end;
    }
    return chunks;
  }

  function measureSyncItemsBytes(items) {
    let total = 0;
    for (const [key, value] of Object.entries(items)) {
      total += utf8ByteLength(key) + utf8ByteLength(JSON.stringify(value));
    }
    return total;
  }

  function buildAccountSyncPayload(localData) {
    const payload = { version: CONFIG_VERSION };
    let strippedMedia = false;
    let strippedIcons = false;
    let trimmedSessions = false;

    for (const key of ACCOUNT_SYNC_KEYS) {
      const value = localData[key];
      if (value === undefined) {
        payload[key] = null;
      } else if (key === 'themePreferences') {
        const sanitized = syncableThemePreferences(value);
        payload[key] = sanitized.value;
        strippedMedia = sanitized.strippedMedia;
      } else {
        payload[key] = value;
      }
    }

    const pack = () => {
      const json = JSON.stringify(payload);
      const chunks = chunkStringForSync(json);
      const items = {};
      chunks.forEach((chunk, idx) => {
        items[`${SYNC_CHUNK_PREFIX}${idx}`] = chunk;
      });
      const bytes = measureSyncItemsBytes(items);
      return { json, chunks, items, bytes };
    };

    let packed = pack();
    if (packed.bytes > SYNC_TOTAL_MAX_BYTES && Array.isArray(payload.quickShortcuts)) {
      const cleaned = stripLargeShortcutIcons(payload.quickShortcuts);
      if (cleaned.strippedIcons) {
        payload.quickShortcuts = cleaned.shortcuts;
        strippedIcons = true;
        packed = pack();
      }
    }

    if (packed.bytes > SYNC_TOTAL_MAX_BYTES && Array.isArray(payload.savedTabSessions) && payload.savedTabSessions.length > 0) {
      const sessions = [...payload.savedTabSessions];
      while (sessions.length > 0 && packed.bytes > SYNC_TOTAL_MAX_BYTES) {
        sessions.pop();
        payload.savedTabSessions = sessions;
        trimmedSessions = true;
        packed = pack();
      }
    }

    if (packed.bytes > SYNC_TOTAL_MAX_BYTES) {
      throw new Error('Account sync data exceeds browser sync quota');
    }

    return {
      ...packed,
      strippedMedia,
      strippedIcons,
      trimmedSessions,
    };
  }

  async function getAccountSyncState() {
    const supported = isAccountSyncSupported();
    if (typeof chrome === 'undefined' || !chrome?.storage?.local) {
      return { supported, enabled: false, meta: null };
    }
    const stored = await chrome.storage.local.get([ACCOUNT_SYNC_ENABLED_KEY, ACCOUNT_SYNC_META_KEY]);
    return {
      supported,
      enabled: Boolean(stored[ACCOUNT_SYNC_ENABLED_KEY]),
      meta: isValidConfigObject(stored[ACCOUNT_SYNC_META_KEY]) ? stored[ACCOUNT_SYNC_META_KEY] : null,
    };
  }

  async function setAccountSyncEnabled(enabled) {
    const nextEnabled = Boolean(enabled);
    await chrome.storage.local.set({ [ACCOUNT_SYNC_ENABLED_KEY]: nextEnabled });
    return getAccountSyncState();
  }

  async function pushAccountSync() {
    if (!isAccountSyncSupported()) {
      throw new Error('Browser account sync is unavailable');
    }
    const localData = await chrome.storage.local.get(ACCOUNT_SYNC_KEYS);
    const built = buildAccountSyncPayload(localData);
    const existingMetaRes = await chrome.storage.sync.get([SYNC_META_KEY]);
    const prevChunkCount = Number(existingMetaRes?.[SYNC_META_KEY]?.chunkCount) || 0;

    const updatedAt = Date.now();
    const meta = {
      version: CONFIG_VERSION,
      updatedAt,
      chunkCount: built.chunks.length,
      bytes: built.bytes,
    };

    const syncWritePayload = {
      ...built.items,
      [SYNC_META_KEY]: meta,
    };

    await chrome.storage.sync.set(syncWritePayload);

    if (prevChunkCount > built.chunks.length && typeof chrome.storage.sync.remove === 'function') {
      const staleKeys = [];
      for (let i = built.chunks.length; i < prevChunkCount; i += 1) {
        staleKeys.push(`${SYNC_CHUNK_PREFIX}${i}`);
      }
      if (staleKeys.length > 0) {
        await chrome.storage.sync.remove(staleKeys);
      }
    }

    const localMeta = {
      lastSyncedAt: updatedAt,
      lastDirection: 'push',
      lastAppliedUpdatedAt: updatedAt,
      bytes: built.bytes,
      chunkCount: built.chunks.length,
      strippedMedia: built.strippedMedia,
      strippedIcons: built.strippedIcons,
      trimmedSessions: built.trimmedSessions,
    };
    await chrome.storage.local.set({ [ACCOUNT_SYNC_META_KEY]: localMeta });

    return localMeta;
  }

  async function pullAccountSync({ force = false } = {}) {
    if (!isAccountSyncSupported()) {
      throw new Error('Browser account sync is unavailable');
    }
    const metaRes = await chrome.storage.sync.get([SYNC_META_KEY]);
    const remoteMeta = metaRes?.[SYNC_META_KEY];
    if (!isValidConfigObject(remoteMeta) || !Number.isInteger(remoteMeta.chunkCount) || remoteMeta.chunkCount <= 0) {
      return { applied: false, empty: true, upToDate: false, updatedAt: null, importedKeys: [] };
    }

    const localState = await chrome.storage.local.get([ACCOUNT_SYNC_META_KEY, 'themePreferences']);
    const localMeta = isValidConfigObject(localState[ACCOUNT_SYNC_META_KEY]) ? localState[ACCOUNT_SYNC_META_KEY] : null;
    if (!force && localMeta?.lastAppliedUpdatedAt && remoteMeta.updatedAt <= localMeta.lastAppliedUpdatedAt) {
      return {
        applied: false,
        empty: false,
        upToDate: true,
        updatedAt: remoteMeta.updatedAt,
        importedKeys: [],
      };
    }

    const chunkKeys = [];
    for (let i = 0; i < remoteMeta.chunkCount; i += 1) {
      chunkKeys.push(`${SYNC_CHUNK_PREFIX}${i}`);
    }
    const chunkData = await chrome.storage.sync.get(chunkKeys);
    let jsonString = '';
    for (const key of chunkKeys) {
      if (typeof chunkData[key] !== 'string') {
        throw new Error('Account sync data is incomplete');
      }
      jsonString += chunkData[key];
    }

    let parsed;
    try {
      parsed = JSON.parse(jsonString);
    } catch {
      throw new Error('Account sync data is corrupted');
    }

    validateImportData(parsed);

    const storagePayload = {};
    for (const key of ACCOUNT_SYNC_KEYS) {
      if (!(key in parsed)) continue;
      let normalized = normalizeImportValue(key, parsed[key]);
      if (key === 'themePreferences') {
        normalized = mergeSyncedThemeWithLocalMedia(normalized, localState.themePreferences);
      }
      storagePayload[key] = normalized;
    }

    if (Object.keys(storagePayload).length === 0) {
      return { applied: false, empty: true, upToDate: false, updatedAt: remoteMeta.updatedAt, importedKeys: [] };
    }

    const nextLocalMeta = {
      lastSyncedAt: Date.now(),
      lastDirection: 'pull',
      lastAppliedUpdatedAt: remoteMeta.updatedAt,
      bytes: remoteMeta.bytes || utf8ByteLength(jsonString),
      chunkCount: remoteMeta.chunkCount,
    };

    applyingAccountSyncDepth += 1;
    suppressAutoPushUntil = Date.now() + 2000;
    try {
      await chrome.storage.local.set({
        ...storagePayload,
        [ACCOUNT_SYNC_META_KEY]: nextLocalMeta,
      });
    } finally {
      applyingAccountSyncDepth = Math.max(0, applyingAccountSyncDepth - 1);
    }

    return {
      applied: true,
      empty: false,
      upToDate: false,
      updatedAt: remoteMeta.updatedAt,
      importedKeys: Object.keys(storagePayload),
    };
  }

  const api = {
    CONFIG_VERSION,
    STORAGE_KEYS,
    ACCOUNT_SYNC_KEYS,
    ACCOUNT_SYNC_ENABLED_KEY,
    ACCOUNT_SYNC_META_KEY,
    SYNC_META_KEY,
    SYNC_CHUNK_PREFIX,
    SYNC_CHUNK_MAX_BYTES,
    SYNC_TOTAL_MAX_BYTES,
    exportConfig,
    importConfig,
    isAccountSyncSupported,
    isApplyingAccountSync,
    getAccountSyncState,
    setAccountSyncEnabled,
    pushAccountSync,
    pullAccountSync,
    chunkStringForSync,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  globalScope.TabHarborConfigSync = api;
})(typeof globalThis !== 'undefined' ? globalThis : window);
