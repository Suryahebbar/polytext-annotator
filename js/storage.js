/**
 * Single-workspace persistence using IndexedDB (with localStorage fallback).
 * Automatically preserves and migrates any previously saved annotations and images.
 */

import {
  DB_CONFIG,
  DEFAULT_EXPORT_PREFIX,
  STORAGE_KEYS,
} from './config.js?v=8';

let dbPromise = null;

function openDatabase() {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }

  dbPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (db) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(db);
    };
    const timer = setTimeout(() => finish(null), 2000);

    try {
      const req = indexedDB.open(DB_CONFIG.name, DB_CONFIG.version);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_CONFIG.kvStore)) {
          db.createObjectStore(DB_CONFIG.kvStore);
        }
        if (!db.objectStoreNames.contains(DB_CONFIG.projectsStore)) {
          db.createObjectStore(DB_CONFIG.projectsStore, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(DB_CONFIG.imagesStore)) {
          const imgStore = db.createObjectStore(DB_CONFIG.imagesStore, { keyPath: 'key' });
          imgStore.createIndex('byProject', 'projectId', { unique: false });
        }
      };
      req.onsuccess = () => finish(req.result);
      req.onerror = () => finish(null);
      req.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });

  return dbPromise;
}

function txPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function kvGet(key) {
  const db = await openDatabase();
  if (!db) return undefined;
  try {
    const tx = db.transaction(DB_CONFIG.kvStore, 'readonly');
    return await txPromise(tx.objectStore(DB_CONFIG.kvStore).get(key));
  } catch {
    return undefined;
  }
}

function readLegacyLocal(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function readLocalString(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw !== null ? raw : fallback;
  } catch {
    return fallback;
  }
}

export function imageKey(workspaceId, filename) {
  return `${workspaceId}::${filename}`;
}

export async function saveWorkspaceRecord(record) {
  const db = await openDatabase();
  if (!db) return false;
  try {
    const tx = db.transaction(DB_CONFIG.projectsStore, 'readwrite');
    tx.objectStore(DB_CONFIG.projectsStore).put(record);
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Load the existing workspace from IndexedDB (migrating older data automatically).
 */
export async function loadWorkspace() {
  const db = await openDatabase();
  if (!db) {
    const fallbackData = readLegacyLocal(STORAGE_KEYS.data, {});
    const fallbackDone = readLegacyLocal(STORAGE_KEYS.done, {});
    const fallbackPrefix = readLocalString(STORAGE_KEYS.exportPrefix, DEFAULT_EXPORT_PREFIX);
    return {
      backend: 'localstorage',
      record: {
        id: 'default',
        name: 'Default',
        exportPrefix: fallbackPrefix,
        data: fallbackData && typeof fallbackData === 'object' ? fallbackData : {},
        done: fallbackDone && typeof fallbackDone === 'object' ? fallbackDone : {},
        imageNames: [],
        lastIndex: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    };
  }

  let records = [];
  try {
    const tx = db.transaction(DB_CONFIG.projectsStore, 'readonly');
    records = ((await txPromise(tx.objectStore(DB_CONFIG.projectsStore).getAll())) || [])
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  } catch {
    records = [];
  }

  if (records.length) {
    const activeId = readLocalString(STORAGE_KEYS.activeProjectId, '');
    const record = records.find((r) => r.id === activeId) || records[0];
    return { backend: 'indexeddb', record };
  }

  // First run: migrate from legacy kvStore or localStorage if present
  const [kvData, kvDone] = await Promise.all([
    kvGet(STORAGE_KEYS.data),
    kvGet(STORAGE_KEYS.done),
  ]);
  const data = kvData !== undefined ? kvData : readLegacyLocal(STORAGE_KEYS.data, {});
  const done = kvDone !== undefined ? kvDone : readLegacyLocal(STORAGE_KEYS.done, {});
  const exportPrefix = readLocalString(STORAGE_KEYS.exportPrefix, DEFAULT_EXPORT_PREFIX);

  const record = {
    id: 'default',
    name: 'Default',
    exportPrefix,
    data: data && typeof data === 'object' ? data : {},
    done: done && typeof done === 'object' ? done : {},
    imageNames: [],
    lastIndex: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await saveWorkspaceRecord(record);
  return { backend: 'indexeddb', record };
}

/**
 * Persist newly added image File objects inside IndexedDB so sessions resume automatically.
 */
export async function saveWorkspaceImages(workspaceId, files) {
  const db = await openDatabase();
  if (!db || !workspaceId || !files.length) return { saved: 0, ok: Boolean(db) };

  let saved = 0;
  try {
    const tx = db.transaction(DB_CONFIG.imagesStore, 'readwrite');
    const store = tx.objectStore(DB_CONFIG.imagesStore);
    for (const file of files) {
      store.put({
        key: imageKey(workspaceId, file.name),
        projectId: workspaceId,
        name: file.name,
        type: file.type || 'image/jpeg',
        lastModified: file.lastModified || Date.now(),
        blob: file,
      });
      saved++;
    }
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return { saved, ok: true };
  } catch {
    return { saved: 0, ok: false };
  }
}

/**
 * Reconstruct File objects for the workspace from IndexedDB blobs.
 */
export async function loadWorkspaceImages(workspaceId, orderedNames = []) {
  const db = await openDatabase();
  if (!db || !workspaceId) return [];
  try {
    const tx = db.transaction(DB_CONFIG.imagesStore, 'readonly');
    const index = tx.objectStore(DB_CONFIG.imagesStore).index('byProject');
    const records = await txPromise(index.getAll(IDBKeyRange.only(workspaceId)));
    const map = new Map();
    for (const rec of records || []) {
      if (!rec?.blob) continue;
      const file =
        rec.blob instanceof File
          ? rec.blob
          : new File([rec.blob], rec.name, {
              type: rec.type || rec.blob.type || 'image/jpeg',
              lastModified: rec.lastModified || Date.now(),
            });
      map.set(rec.name, file);
    }

    const result = [];
    const seen = new Set();
    for (const name of orderedNames) {
      if (map.has(name) && !seen.has(name)) {
        result.push(map.get(name));
        seen.add(name);
      }
    }
    const extras = Array.from(map.entries())
      .filter(([name]) => !seen.has(name))
      .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
      .map(([, file]) => file);

    return [...result, ...extras];
  } catch {
    return [];
  }
}

export async function deleteWorkspaceImageBlobs(workspaceId, filenames) {
  const db = await openDatabase();
  if (!db || !workspaceId || !filenames.length) return;
  try {
    const tx = db.transaction(DB_CONFIG.imagesStore, 'readwrite');
    const store = tx.objectStore(DB_CONFIG.imagesStore);
    for (const name of filenames) {
      store.delete(imageKey(workspaceId, name));
    }
    await new Promise((resolve) => {
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
  } catch {
    // Ignore cleanup errors
  }
}

export async function persistFallbackAnnotations(data, done, exportPrefix) {
  try {
    localStorage.setItem(STORAGE_KEYS.data, JSON.stringify(data));
    localStorage.setItem(STORAGE_KEYS.done, JSON.stringify(done));
    localStorage.setItem(STORAGE_KEYS.exportPrefix, String(exportPrefix ?? DEFAULT_EXPORT_PREFIX));
    return { ok: true, backend: 'localstorage' };
  } catch {
    return { ok: false, backend: 'memory' };
  }
}
