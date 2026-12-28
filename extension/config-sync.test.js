'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  exportConfig,
  importConfig,
  CONFIG_VERSION,
  STORAGE_KEYS,
} = require('./config-sync.js');

function createMockStorage(initial = {}) {
  const store = { ...initial };
  return {
    store,
    chrome: {
      storage: {
        local: {
          get: async (keys) => {
            const result = {};
            for (const key of keys) {
              if (key in store) result[key] = store[key];
            }
            return result;
          },
          set: async (payload) => {
            Object.assign(store, payload);
          },
          remove: async (keys) => {
            for (const key of [].concat(keys)) delete store[key];
          },
        },
      },
    },
  };
}

async function withMockStorage(initial, fn) {
  const mock = createMockStorage(initial);
  const originalChrome = mock.chrome;
  globalThis.chrome = originalChrome;
  try {
    await fn(mock.store);
  } finally {
    delete globalThis.chrome;
  }
}

test('STORAGE_KEYS includes popupView so popup view memory survives export/import', () => {
  assert.ok(STORAGE_KEYS.includes('popupView'), 'popupView must round-trip through config export/import');
});

test('exportConfig returns the complete versioned configuration with custom icons', async () => {
  const initial = {
    themePreferences: { mode: 'dark', paletteId: 'sage' },
    quickShortcuts: [{ id: 's1', url: 'https://example.com', label: 'Example', icon: '🔥', iconKind: 'glyph' }],
    savedTabSessions: [],
    languagePreference: 'zh-CN',
    todos: [{ id: 'todo-1', title: 'Read' }],
    sessionGroups: { groups: [], assignments: {} },
    groupOrder: { sessionOrder: ['g1'], pinnedOrder: [], pinEnabled: true },
    groupTabOrder: { g1: ['tab-1'] },
    groupLabelOverrides: { g1: 'Work' },
    savedTabSessionOrder: ['session-1'],
    savedTabSessionCollapsedState: { 'session-1': true },
    chromeTabGroupsEnabled: true,
    importedChromeSessionGroups: { entries: [] },
    deferredTriggerPosition: { top: 120 },
  };

  await withMockStorage(initial, async () => {
    const json = await exportConfig();
    const parsed = JSON.parse(json);

    assert.equal(parsed.version, CONFIG_VERSION);
    assert.ok(typeof parsed.exportedAt === 'string');
    assert.deepEqual(parsed.themePreferences, initial.themePreferences);
    assert.deepEqual(parsed.quickShortcuts, initial.quickShortcuts);
    assert.deepEqual(parsed.savedTabSessions, initial.savedTabSessions);
    for (const key of STORAGE_KEYS) assert.ok(key in parsed, `missing ${key}`);
    assert.deepEqual(parsed, { ...parsed, ...initial });
  });
});

test('exportConfig excludes Chrome mirror runtime identity and import removes an old local cache', async () => {
  const initial = {
    themePreferences: { mode: 'light' },
    chromeTabGroupsMeta: { 'github.com': { '1': { title: 'GitHub', color: 'grey' } } },
  };

  await withMockStorage(initial, async (store) => {
    const exported = JSON.parse(await exportConfig());
    assert.ok(!('chromeTabGroupsMeta' in exported));

    await importConfig(JSON.stringify({
      version: CONFIG_VERSION,
      themePreferences: { mode: 'dark' },
      chromeTabGroupsMeta: { stale: true },
    }));
    assert.equal(store.chromeTabGroupsMeta, undefined);
    assert.deepEqual(store.themePreferences, { mode: 'dark' });
  });
});

test('exportConfig works with empty/missing data', async () => {
  await withMockStorage({}, async () => {
    const json = await exportConfig();
    const parsed = JSON.parse(json);

    assert.equal(parsed.version, CONFIG_VERSION);
    for (const key of STORAGE_KEYS) {
      assert.ok(key in parsed, `missing ${key}`);
      assert.equal(parsed[key], null);
    }
  });
});

test('exportConfig serializes unset keys as null under real Chrome get semantics', async () => {
  // Real chrome.storage.local.get(keys[]) resolves EVERY requested key —
  // unset keys come back as undefined (not absent). exportConfig must turn
  // those into explicit null so a later import resets them to defaults on the
  // target device; a missing key would be skipped by the importer instead.
  const store = { themePreferences: { mode: 'dark' } };
  const chromeLike = {
    storage: {
      local: {
        async get(keys) {
          const result = {};
          for (const key of keys) result[key] = key in store ? store[key] : undefined;
          return result;
        },
        async set(payload) {
          Object.assign(store, payload);
        },
      },
    },
  };
  const originalChrome = globalThis.chrome;
  globalThis.chrome = chromeLike;
  try {
    const json = await exportConfig();
    const parsed = JSON.parse(json);

    assert.deepEqual(parsed.themePreferences, { mode: 'dark' });
    assert.equal(parsed.quickShortcuts, null);
    assert.equal(parsed.savedTabSessions, null);
    assert.equal(parsed.popupView, null);
    for (const key of STORAGE_KEYS) assert.ok(key in parsed, `missing ${key}`);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test('importConfig writes the complete configuration to storage', async () => {
  const incoming = {
    version: CONFIG_VERSION,
    themePreferences: { mode: 'light', paletteId: 'mist' },
    quickShortcuts: [{ id: 's2', url: 'https://test.dev', label: 'Test', icon: '🔥', iconKind: 'glyph' }],
    savedTabSessions: [{
      id: 'tab-session-123',
      name: 'My tabs',
      savedAt: '2026-01-01T00:00:00.000Z',
      source: 'manual',
      tabs: [{ url: 'https://example.com', title: 'Example' }],
      groups: [],
    }],
    languagePreference: 'en',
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
    popupView: 'tabs',
  };
  const jsonString = JSON.stringify(incoming);

  await withMockStorage({}, async (store) => {
    const result = await importConfig(jsonString);

    assert.deepEqual(result.importedKeys.sort(), [...STORAGE_KEYS].sort());
    assert.ok(store.themePreferences);
    assert.ok(Array.isArray(store.quickShortcuts));
    assert.ok(Array.isArray(store.savedTabSessions));
  });
});

test('video backup contains poster and metadata but no device-local media identity', async () => {
  const theme = { backgroundType: 'video', videoPoster: 'data:image/webp;base64,AA==',
    videoMeta: { resourceId: 'local-only', name: 'clip.webm', size: 123, savedAt: 'today' },
    videoBlob: 'must-not-export', videoUrl: 'blob:local-only' };
  await withMockStorage({ themePreferences: theme }, async (store) => {
    const exported = JSON.parse(await exportConfig()).themePreferences;
    assert.equal(exported.videoMeta.name, 'clip.webm');
    assert.equal(exported.videoMeta.resourceId, undefined);
    assert.equal(exported.videoPoster, theme.videoPoster);
    assert.equal(exported.videoBlob, undefined);
    assert.equal(exported.videoUrl, undefined);
    assert.equal(store.themePreferences.videoMeta.resourceId, 'local-only');
  });
});

test('video import strips even an older backup identity instead of playing a matching local video', async () => {
  await withMockStorage({}, async (store) => {
    await importConfig(JSON.stringify({ themePreferences: { backgroundType: 'video',
      videoPoster: 'poster', videoMeta: { resourceId: 'current-local', name: 'backup.webm' } } }));
    assert.equal(store.themePreferences.backgroundType, 'video');
    assert.equal(store.themePreferences.videoPoster, 'poster');
    assert.equal(store.themePreferences.videoMeta.name, 'backup.webm');
    assert.equal(store.themePreferences.videoMeta.resourceId, undefined);
  });
});

test('importConfig rejects invalid JSON', async () => {
  await withMockStorage({}, async () => {
    await assert.rejects(
      importConfig('{ broken json'),
      /not valid JSON/,
    );
  });
});

test('importConfig treats null values as explicit resets', async () => {
  const incoming = {
    themePreferences: null,
    quickShortcuts: null,
    savedTabSessions: null,
  };
  const initial = {
    themePreferences: { mode: 'dark' },
    quickShortcuts: [{ id: 'old', url: 'https://old.example' }],
    savedTabSessions: [{ id: 'old' }],
  };

  await withMockStorage(initial, async (store) => {
    const result = await importConfig(JSON.stringify(incoming));

    assert.deepEqual(result.importedKeys.sort(), ['quickShortcuts', 'savedTabSessions', 'themePreferences']);
    assert.equal(store.themePreferences, null);
    assert.deepEqual(store.quickShortcuts, []);
    assert.deepEqual(store.savedTabSessions, []);
  });
});

test('importConfig rejects unsupported versions', async () => {
  await withMockStorage({}, async () => {
    await assert.rejects(
      importConfig(JSON.stringify({ version: CONFIG_VERSION + 1, quickShortcuts: [] })),
      /unsupported config version/,
    );
  });
});

test('importConfig rejects non-object root', async () => {
  await withMockStorage({}, async () => {
    await assert.rejects(importConfig('[1,2,3]'), /root must be an object/);
    await assert.rejects(importConfig('"string"'), /root must be an object/);
    await assert.rejects(importConfig('42'), /root must be an object/);
  });
});

test('importConfig rejects object with no recognized keys', async () => {
  await withMockStorage({}, async () => {
    await assert.rejects(
      importConfig(JSON.stringify({ foo: 'bar', baz: 123 })),
      /missing recognized data keys/,
    );
  });
});

test('importConfig rejects wrong types for known keys', async () => {
  await withMockStorage({}, async () => {
    await assert.rejects(
      importConfig(JSON.stringify({ quickShortcuts: 'not-an-array' })),
      /quickShortcuts must be an array/,
    );
    await assert.rejects(
      importConfig(JSON.stringify({ savedTabSessions: { bad: true } })),
      /savedTabSessions must be an array/,
    );
  });
});

test('importConfig does not corrupt existing data on failure', async () => {
  const initial = {
    themePreferences: { mode: 'dark', paletteId: 'paper' },
  };

  await withMockStorage(initial, async (store) => {
    await assert.rejects(importConfig('not json'));
    assert.deepEqual(store.themePreferences, initial.themePreferences);
  });
});

test('importConfig skips keys not present in the file', async () => {
  const incoming = {
    themePreferences: { mode: 'system', paletteId: 'blush' },
  };

  await withMockStorage({}, async (store) => {
    const result = await importConfig(JSON.stringify(incoming));

    assert.deepEqual(result.importedKeys, ['themePreferences']);
    assert.deepEqual(store.themePreferences, incoming.themePreferences);
    assert.ok(!('quickShortcuts' in store));
    assert.ok(!('savedTabSessions' in store));
  });
});

<<<<<<< Updated upstream
function createMockLocalAndSyncStorage(localInitial = {}, syncInitial = {}) {
  const localStore = { ...localInitial };
  const syncStore = { ...syncInitial };
  const makeArea = (target) => ({
    get: async (keys) => {
      const result = {};
      for (const key of keys) {
        if (key in target) result[key] = target[key];
      }
      return result;
    },
    set: async (payload) => {
      Object.assign(target, payload);
    },
    remove: async (keys) => {
      for (const key of [].concat(keys)) delete target[key];
    },
  });
  return {
    localStore,
    syncStore,
    chrome: {
      storage: {
        local: makeArea(localStore),
        sync: makeArea(syncStore),
      },
    },
  };
}

async function withMockSyncStorage(localInitial, syncInitial, fn) {
  const mock = createMockLocalAndSyncStorage(localInitial, syncInitial);
  const originalChrome = globalThis.chrome;
  globalThis.chrome = mock.chrome;
  try {
    await fn(mock.localStore, mock.syncStore);
  } finally {
    if (originalChrome === undefined) {
      delete globalThis.chrome;
    } else {
      globalThis.chrome = originalChrome;
    }
  }
}

test('pushAccountSync and pullAccountSync round-trip shortcuts and theme while stripping heavy wallpaper media', async () => {
  const {
    pushAccountSync,
    pullAccountSync,
    SYNC_META_KEY,
    SYNC_CHUNK_PREFIX,
  } = require('./config-sync.js');

  const bigWallpaper = `data:image/png;base64,${'A'.repeat(20000)}`;
  const deviceALocal = {
    themePreferences: {
      mode: 'dark',
      paletteId: 'sage',
      backgroundType: 'image',
      customBackground: bigWallpaper,
      videoPoster: 'data:image/webp;base64,BBBB',
      videoMeta: { name: 'clip.webm', resourceId: 'local-1' },
    },
    quickShortcuts: [
      { id: 's1', url: 'https://github.com', label: 'GitHub', icon: '🐙', iconKind: 'glyph' },
    ],
    languagePreference: 'zh-CN',
    todos: [{ id: 't1', title: 'Sync test' }],
  };

  let syncedSnapshot = {};
  await withMockSyncStorage(deviceALocal, {}, async (localStore, syncStore) => {
    const pushed = await pushAccountSync();
    assert.equal(pushed.strippedMedia, true);
    assert.ok(pushed.chunkCount >= 1);
    assert.ok(syncStore[SYNC_META_KEY]);
    assert.equal(typeof syncStore[`${SYNC_CHUNK_PREFIX}0`], 'string');
    assert.ok(!JSON.stringify(syncStore).includes('AAAAAAAAAAAAAAAA'));
    syncedSnapshot = { ...syncStore };
  });

  // Device B has its own local wallpaper that must survive pulling from Device A.
  const deviceBLocal = {
    themePreferences: {
      mode: 'light',
      paletteId: 'paper',
      backgroundType: 'image',
      customBackground: 'data:image/jpeg;base64,LOCAL_WALLPAPER_B',
    },
  };

  await withMockSyncStorage(deviceBLocal, syncedSnapshot, async (localStore) => {
    const pulled = await pullAccountSync({ force: false });
    assert.equal(pulled.applied, true);
    assert.equal(localStore.themePreferences.mode, 'dark');
    assert.equal(localStore.themePreferences.paletteId, 'sage');
    assert.equal(localStore.themePreferences.backgroundType, 'image');
    assert.equal(localStore.themePreferences.customBackground, 'data:image/jpeg;base64,LOCAL_WALLPAPER_B');
    assert.deepEqual(localStore.quickShortcuts, deviceALocal.quickShortcuts);
    assert.equal(localStore.languagePreference, 'zh-CN');
    assert.deepEqual(localStore.todos, deviceALocal.todos);

    // Second pull without force should be a no-op because remote updatedAt is already applied.
    const secondPull = await pullAccountSync({ force: false });
    assert.equal(secondPull.applied, false);
    assert.equal(secondPull.upToDate, true);

    // Forced pull re-applies cleanly.
    const forcedPull = await pullAccountSync({ force: true });
    assert.equal(forcedPull.applied, true);
  });
});

test('chunkStringForSync respects per-item UTF-8 byte budget and never splits emoji surrogate pairs', () => {
  const { chunkStringForSync, SYNC_CHUNK_PREFIX, SYNC_CHUNK_MAX_BYTES } = require('./config-sync.js');
  const encoder = new TextEncoder();
  const sample = '你好世界🚀✨"quoted\\slash"'.repeat(800);
  const chunks = chunkStringForSync(sample, SYNC_CHUNK_MAX_BYTES, SYNC_CHUNK_PREFIX);

  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), sample);
  chunks.forEach((chunk, idx) => {
    const key = `${SYNC_CHUNK_PREFIX}${idx}`;
    const itemBytes = encoder.encode(key).length + encoder.encode(JSON.stringify(chunk)).length;
    assert.ok(itemBytes <= 8192, `chunk ${idx} exceeded 8192 bytes: ${itemBytes}`);
    // Ensure no trailing lone high surrogate.
    const lastCode = chunk.charCodeAt(chunk.length - 1);
    assert.ok(!(lastCode >= 0xD800 && lastCode <= 0xDBFF), `chunk ${idx} split a surrogate pair`);
  });
});

test('pushAccountSync removes stale sync chunks when payload shrinks and strips oversized shortcut data URIs', async () => {
  const {
    pushAccountSync,
    pullAccountSync,
    SYNC_CHUNK_PREFIX,
  } = require('./config-sync.js');

  const hugeIcon = `data:image/png;base64,${'X'.repeat(95000)}`;
  const initialLocal = {
    quickShortcuts: [
      { id: 'big', url: 'https://example.com', label: 'BigIcon', icon: hugeIcon, iconKind: 'image' },
    ],
  };

  await withMockSyncStorage(initialLocal, {
    [`${SYNC_CHUNK_PREFIX}0`]: 'old0',
    [`${SYNC_CHUNK_PREFIX}1`]: 'old1',
    [`${SYNC_CHUNK_PREFIX}2`]: 'old2',
    tabHarborSync_meta: { version: 1, updatedAt: 1, chunkCount: 3 },
  }, async (localStore, syncStore) => {
    const pushed = await pushAccountSync();
    assert.equal(pushed.strippedIcons, true);
    assert.equal(pushed.chunkCount, 1);
    assert.equal(syncStore[`${SYNC_CHUNK_PREFIX}1`], undefined);
    assert.equal(syncStore[`${SYNC_CHUNK_PREFIX}2`], undefined);

    const pulled = await pullAccountSync({ force: true });
    assert.equal(pulled.applied, true);
    assert.equal(localStore.quickShortcuts[0].url, 'https://example.com');
    assert.equal(localStore.quickShortcuts[0].iconKind, 'site');
  });
});

test('pullAccountSync reports empty when browser account has no synced data yet', async () => {
  const { pullAccountSync } = require('./config-sync.js');
  await withMockSyncStorage({}, {}, async () => {
    const res = await pullAccountSync({ force: true });
    assert.equal(res.applied, false);
    assert.equal(res.empty, true);
=======
test('incremental import merges list items by id and leaves null fields unchanged', async () => {
  const initial = {
    quickShortcuts: [{ id: 'keep', label: 'Keep' }, { id: 'update', label: 'Old' }],
    todos: [{ id: 'todo-keep', title: 'Existing' }],
    savedTabSessions: [{ id: 'session-keep', name: 'Existing session' }],
    themePreferences: { mode: 'dark', paletteId: 'mist' },
  };
  const incoming = {
    quickShortcuts: [{ id: 'update', label: 'New' }, { id: 'added', label: 'Added' }],
    todos: [{ id: 'todo-added', title: 'New todo' }],
    savedTabSessions: [{ id: 'session-added', name: 'New session' }],
    themePreferences: { paletteId: 'paper' },
    languagePreference: null,
  };

  await withMockStorage(initial, async (store) => {
    const result = await importConfig(JSON.stringify(incoming), { mode: 'incremental', includePreferences: true });
    assert.deepEqual(store.quickShortcuts, [
      { id: 'keep', label: 'Keep' },
      { id: 'update', label: 'New' },
      { id: 'added', label: 'Added' },
    ]);
    assert.deepEqual(store.todos, [...initial.todos, ...incoming.todos]);
    assert.deepEqual(store.savedTabSessions, [...initial.savedTabSessions, ...incoming.savedTabSessions]);
    assert.deepEqual(store.themePreferences, { mode: 'dark', paletteId: 'paper' });
    assert.equal('languagePreference' in store, false);
    assert.equal(result.mode, 'incremental');
  });
});

test('incremental import keeps existing value for null and uses incoming values for replace mode', async () => {
  const initial = { quickShortcuts: [{ id: 'old' }], todos: [{ id: 'todo-old' }] };
  const incoming = { quickShortcuts: null, todos: [{ id: 'todo-new' }] };

  await withMockStorage(initial, async (store) => {
    await importConfig(JSON.stringify(incoming), { mode: 'incremental' });
    assert.deepEqual(store.quickShortcuts, initial.quickShortcuts);
    assert.deepEqual(store.todos, [...initial.todos, ...incoming.todos]);
  });
});

test('incremental import replaces ordering arrays instead of merging stale ids', async () => {
  const initial = {
    savedTabSessionOrder: ['old-session', 'keep-session'],
    groupOrder: { sessionOrder: ['old-group'], pinnedOrder: ['old-pin'], pinEnabled: true },
  };
  const incoming = {
    savedTabSessionOrder: ['new-session'],
    groupOrder: { sessionOrder: ['new-group'], pinnedOrder: [], pinEnabled: false },
  };
  await withMockStorage(initial, async (store) => {
    await importConfig(JSON.stringify(incoming), { mode: 'incremental', includePreferences: true });
    assert.deepEqual(store.savedTabSessionOrder, ['new-session']);
    assert.deepEqual(store.groupOrder, { sessionOrder: ['new-group'], pinnedOrder: [], pinEnabled: false });
  });
});

test('import mode implementation keeps the dashboard and translations syntactically valid', () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  for (const file of ['dashboard-runtime.js', 'i18n.js']) {
    const source = fs.readFileSync(require('node:path').join(__dirname, file), 'utf8');
    assert.doesNotThrow(() => new vm.Script(source), `${file} must parse successfully`);
  }
});

test('incremental import skips appearance and feature preferences unless explicitly selected', async () => {
  const initial = {
    themePreferences: { paletteId: 'mist', mode: 'dark' },
    languagePreference: 'en',
    chromeTabGroupsEnabled: true,
    quickShortcuts: [{ id: 'existing', label: 'Existing' }],
  };
  const incoming = {
    themePreferences: { paletteId: 'paper', mode: 'light' },
    languagePreference: 'zh-CN',
    chromeTabGroupsEnabled: false,
    quickShortcuts: [{ id: 'added', label: 'Added' }],
  };

  await withMockStorage(initial, async (store) => {
    const result = await importConfig(JSON.stringify(incoming), { mode: 'incremental' });
    assert.deepEqual(store.themePreferences, initial.themePreferences);
    assert.equal(store.languagePreference, 'en');
    assert.equal(store.chromeTabGroupsEnabled, true);
    assert.deepEqual(store.quickShortcuts, [...initial.quickShortcuts, ...incoming.quickShortcuts]);
    assert.deepEqual(result.importedKeys, ['quickShortcuts']);
  });
});

test('incremental import applies appearance and feature preferences only when selected', async () => {
  const initial = {
    themePreferences: { paletteId: 'mist', mode: 'dark' },
    languagePreference: 'en',
    chromeTabGroupsEnabled: true,
  };
  const incoming = {
    themePreferences: { paletteId: 'paper' },
    languagePreference: 'zh-CN',
    chromeTabGroupsEnabled: false,
  };

  await withMockStorage(initial, async (store) => {
    await importConfig(JSON.stringify(incoming), { mode: 'incremental', includePreferences: true });
    assert.deepEqual(store.themePreferences, { paletteId: 'paper', mode: 'dark' });
    assert.equal(store.languagePreference, 'zh-CN');
    assert.equal(store.chromeTabGroupsEnabled, false);
>>>>>>> Stashed changes
  });
});
