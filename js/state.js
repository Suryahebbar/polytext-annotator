/**
 * Centralized single-workspace state, polygon lock/edit state, undo/redo, and auto-save.
 */

import {
  DEFAULT_EXPORT_PREFIX,
  INTERACTION,
  STORAGE_KEYS,
} from './config.js?v=8';
import { orderQuadClockwise } from './geometry.js?v=8';
import {
  deleteWorkspaceImageBlobs,
  loadWorkspace,
  loadWorkspaceImages,
  persistFallbackAnnotations,
  saveWorkspaceRecord,
} from './storage.js?v=8';

export function clonePolys(list) {
  return (list || []).map((p) => ({
    transcription: String(p.transcription ?? ''),
    points: p.points.map(([x, y]) => [x, y]),
    illegibility: Boolean(p.illegibility),
    ...(p.old !== undefined ? { old: p.old } : {}),
  }));
}

function readLocalString(key, fallback) {
  try {
    const val = localStorage.getItem(key);
    return val !== null ? val : fallback;
  } catch {
    return fallback;
  }
}

export const state = {
  /** @type {string} */
  workspaceId: 'default',
  /** @type {number} */
  workspaceCreatedAt: Date.now(),
  /** @type {Record<string, Array<{transcription: string, points: number[][], illegibility: boolean, old?: string}>>} */
  data: {},
  /** @type {Record<string, boolean>} */
  done: {},
  /** @type {File[]} */
  files: [],
  /** @type {number} */
  idx: 0,
  /** @type {ImageBitmap | null} */
  img: null,
  /** @type {{ s: number, x: number, y: number }} */
  view: { s: 1, x: 0, y: 0 },
  /** @type {number[][]} */
  draft: [],
  /** @type {number} Highlighted polygon index (-1 if none) */
  selectedIndex: -1,
  /**
   * Polygon unlocked for vertex rearranging (-1 means ALL polygons are locked).
   * Polygons are always locked by default after drawing so nearby shapes cannot be disturbed.
   * @type {number}
   */
  editingIndex: -1,
  /** @type {number} */
  hoveredIndex: -1,
  /** @type {null | { type: 'pan'|'box'|'vertex', [key: string]: any }} */
  drag: null,
  /** @type {boolean} */
  spaceHeld: false,
  /** @type {boolean} While held, cursor turns into pointer mode to select polygons & edit labels */
  ctrlHeld: false,
  /** @type {boolean} When true, left-drag and wheel pan the image freely */
  panMode: false,
  /** @type {number[] | null} */
  mouseScreen: null,
  /** @type {number[] | null} */
  mouseImg: null,
  /** @type {number} */
  loadToken: 0,
  /** @type {boolean} */
  storageOk: true,
  /** @type {'indexeddb'|'localstorage'|'memory'} */
  storageBackend: 'indexeddb',
  /** @type {boolean} */
  showLabels: readLocalString(STORAGE_KEYS.showLabels, 'true') !== 'false',
  /** @type {boolean} */
  batchDraw: readLocalString(STORAGE_KEYS.batchDraw, 'false') === 'true',
  /** @type {'kn'|'en'} Built-in Nudi/KaGaPa Kannada typing vs plain English */
  inputLang: readLocalString(STORAGE_KEYS.inputLang, 'en') === 'kn' ? 'kn' : 'en',
  /** @type {'all'|'todo'|'done'} */
  queueFilter: 'all',
  /** @type {string} */
  queueSearch: '',
  /** @type {string} Path prefix used before filename in Label.txt */
  exportPrefix: readLocalString(STORAGE_KEYS.exportPrefix, DEFAULT_EXPORT_PREFIX),
  /** @type {number | null} Timestamp of last Label.txt export */
  lastExportedAt: (() => {
    const raw = Number(readLocalString(STORAGE_KEYS.lastExportedAt, ''));
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  })(),
  /** @type {number} Number of annotation edits since last Label.txt export */
  changesSinceExport: (() => {
    const raw = Number(readLocalString(STORAGE_KEYS.changesSinceExport, '0'));
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  })(),
  /** Per-image undo/redo stacks storing serialized polygon snapshots */
  history: {
    /** @type {Record<string, string[]>} */
    undo: {},
    /** @type {Record<string, string[]>} */
    redo: {},
  },
};

let persistTimer = null;

function snapshotWorkspace() {
  return {
    id: state.workspaceId,
    name: 'Default',
    exportPrefix: state.exportPrefix,
    data: state.data,
    done: state.done,
    imageNames: state.files.map((f) => f.name),
    lastIndex: state.idx,
    createdAt: state.workspaceCreatedAt,
    updatedAt: Date.now(),
  };
}

export async function initPersistedState() {
  const { backend, record } = await loadWorkspace();
  state.storageBackend = backend;
  state.storageOk = backend !== 'memory';
  state.workspaceId = record.id || 'default';
  state.workspaceCreatedAt = record.createdAt || Date.now();
  state.exportPrefix = record.exportPrefix ?? DEFAULT_EXPORT_PREFIX;
  state.data = record.data && typeof record.data === 'object' ? record.data : {};
  state.done = record.done && typeof record.done === 'object' ? record.done : {};
  state.editingIndex = -1;
  state.selectedIndex = -1;

  try {
    localStorage.setItem(STORAGE_KEYS.activeProjectId, state.workspaceId);
  } catch {
    // Ignore storage errors
  }

  const restored = await loadWorkspaceImages(state.workspaceId, record.imageNames || []);
  state.files = restored;
  state.idx = restored.length
    ? Math.max(0, Math.min(restored.length - 1, Number(record.lastIndex) || 0))
    : 0;
  return { backend, restoredCount: restored.length };
}

export async function flushSave() {
  clearTimeout(persistTimer);
  if (state.storageBackend === 'indexeddb') {
    const ok = await saveWorkspaceRecord(snapshotWorkspace());
    state.storageOk = ok;
    return ok;
  }
  const res = await persistFallbackAnnotations(state.data, state.done, state.exportPrefix);
  state.storageOk = res.ok;
  return res.ok;
}

/**
 * Debounced persistence to IndexedDB.
 * @param {(message: string, variant?: string) => void} [onError]
 */
export function saveState(onError) {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(async () => {
    const ok = await flushSave();
    if (!ok) {
      onError?.('Auto-save failed. Export Label.txt now to keep your work.', 'error');
    }
  }, 120);
}

export function savePreferences() {
  try {
    localStorage.setItem(STORAGE_KEYS.showLabels, String(state.showLabels));
    localStorage.setItem(STORAGE_KEYS.batchDraw, String(state.batchDraw));
    localStorage.setItem(STORAGE_KEYS.inputLang, String(state.inputLang));
    localStorage.setItem(STORAGE_KEYS.exportPrefix, String(state.exportPrefix));
  } catch {
    // Ignore storage quota errors on small prefs
  }
  saveState();
}

function persistExportMeta() {
  try {
    if (state.lastExportedAt) {
      localStorage.setItem(STORAGE_KEYS.lastExportedAt, String(state.lastExportedAt));
    } else {
      localStorage.removeItem(STORAGE_KEYS.lastExportedAt);
    }
    localStorage.setItem(STORAGE_KEYS.changesSinceExport, String(state.changesSinceExport));
  } catch {
    // Ignore storage errors
  }
}

export function markDataChanged() {
  state.changesSinceExport += 1;
  persistExportMeta();
}

export function markExported() {
  state.lastExportedAt = Date.now();
  state.changesSinceExport = 0;
  persistExportMeta();
}

export function currentFilename() {
  return state.files[state.idx]?.name ?? null;
}

export function currentPolys() {
  const name = currentFilename();
  if (!name) return [];
  return state.data[name] || [];
}

export function ensureCurrentPolys() {
  const name = currentFilename();
  if (!name) return [];
  if (!state.data[name]) {
    state.data[name] = [];
  }
  return state.data[name];
}

export function getFilteredEntries() {
  const query = state.queueSearch.trim().toLowerCase();
  return state.files
    .map((file, index) => ({ file, index }))
    .filter(({ file }) => {
      const isDone = Boolean(state.done[file.name]);
      if (state.queueFilter === 'done' && !isDone) return false;
      if (state.queueFilter === 'todo' && isDone) return false;
      if (query && !file.name.toLowerCase().includes(query)) return false;
      return true;
    });
}

export function getRecentLabels() {
  const counts = new Map();
  for (const polys of Object.values(state.data)) {
    if (!Array.isArray(polys)) continue;
    for (const p of polys) {
      const t = String(p.transcription ?? '').trim();
      if (!t || t === '###') continue;
      counts.set(t, (counts.get(t) || 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, INTERACTION.maxRecentLabels)
    .map(([label]) => label);
}

export function pushUndoSnapshot(name = currentFilename()) {
  if (!name) return;
  const snapshot = JSON.stringify(clonePolys(state.data[name] || []));
  const stack = (state.history.undo[name] ||= []);
  if (stack.at(-1) === snapshot) return;
  stack.push(snapshot);
  if (stack.length > INTERACTION.maxHistoryPerImage) {
    stack.shift();
  }
  state.history.redo[name] = [];
}

export function canUndo(name = currentFilename()) {
  return Boolean(name && state.history.undo[name]?.length);
}

export function canRedo(name = currentFilename()) {
  return Boolean(name && state.history.redo[name]?.length);
}

export function undo() {
  const name = currentFilename();
  if (!canUndo(name)) return false;
  const current = JSON.stringify(clonePolys(state.data[name] || []));
  (state.history.redo[name] ||= []).push(current);
  const prev = state.history.undo[name].pop();
  const parsed = JSON.parse(prev);
  if (parsed.length) state.data[name] = parsed;
  else delete state.data[name];
  state.selectedIndex = -1;
  state.editingIndex = -1;
  state.draft = [];
  saveState();
  return true;
}

export function redo() {
  const name = currentFilename();
  if (!canRedo(name)) return false;
  const current = JSON.stringify(clonePolys(state.data[name] || []));
  (state.history.undo[name] ||= []).push(current);
  const next = state.history.redo[name].pop();
  const parsed = JSON.parse(next);
  if (parsed.length) state.data[name] = parsed;
  else delete state.data[name];
  state.selectedIndex = -1;
  state.editingIndex = -1;
  state.draft = [];
  saveState();
  return true;
}

/**
 * Normalize an annotation entry to strictly match the PaddleOCR output checklist:
 * - No tabs or line breaks inside transcription
 * - NFC-normalized UTF-8 Kannada text
 * - illegibility:true <==> transcription:"###"
 * - Integer [x, y] polygon coordinates
 * - 4-point quads ordered clockwise starting from top-left (TL -> TR -> BR -> BL)
 */
export function normalizeAnnotation(poly) {
  let text = String(poly.transcription ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .normalize('NFC');
  const illegible = Boolean(poly.illegibility) || text === '###';
  if (illegible) {
    text = '###';
  }
  const roundedPts = poly.points.map(([x, y]) => [Math.round(Number(x)), Math.round(Number(y))]);
  return {
    transcription: text,
    points: orderQuadClockwise(roundedPts),
    illegibility: illegible,
  };
}

/**
 * Clear all images, polygons, and done marks in the workspace.
 */
export async function resetAllData() {
  const names = state.files.map((f) => f.name);
  if (names.length) {
    await deleteWorkspaceImageBlobs(state.workspaceId, names);
  }
  state.data = {};
  state.done = {};
  state.files = [];
  state.idx = 0;
  state.img = null;
  state.draft = [];
  state.selectedIndex = -1;
  state.editingIndex = -1;
  state.hoveredIndex = -1;
  state.drag = null;
  state.loadToken++;
  state.history.undo = {};
  state.history.redo = {};
  state.lastExportedAt = null;
  state.changesSinceExport = 0;
  persistExportMeta();
  await flushSave();
}
