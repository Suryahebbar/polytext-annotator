/**
 * Application configuration and shared constants.
 * Keeps storage keys backward-compatible with earlier saved data.
 */

export const STORAGE_KEYS = Object.freeze({
  data: 'kn-annot-v1',
  done: 'kn-annot-v1-done',
  theme: 'kn-annot-theme',
  showLabels: 'kn-annot-show-labels',
  batchDraw: 'kn-annot-batch-draw',
  inputLang: 'kn-annot-input-lang',
  exportPrefix: 'kn-annot-export-prefix',
  activeProjectId: 'kn-annot-active-project',
  lastExportedAt: 'kn-annot-last-exported-at',
  changesSinceExport: 'kn-annot-changes-since-export',
});

export const DB_CONFIG = Object.freeze({
  name: 'kannada-annotator-db',
  version: 2,
  kvStore: 'kv',
  projectsStore: 'projects',
  imagesStore: 'images',
});

export const IMAGE_FILE_REGEX = /\.(jpe?g|png|webp|bmp|gif)$/i;

export const DEFAULT_EXPORT_PREFIX = 'images/';
export const EXPORT_FILENAME = 'Label.txt';

export const VIEW_LIMITS = Object.freeze({
  minScale: 0.02,
  maxScale: 40,
  fitPadding: 0.94,
  zoomStep: 1.25,
});

export const INTERACTION = Object.freeze({
  vertexHitRadius: 10,
  midpointHitRadius: 8,
  draftCloseRadius: 11,
  draftMinSpacing: 4,
  dragBoxThreshold: 6,
  minBoxSize: 2,
  minPolygonPoints: 4,
  clearArmTimeoutMs: 3000,
  maxHistoryPerImage: 60,
  maxRecentLabels: 24,
});

export const COLORS = Object.freeze({
  editing: '#facc15',
  selected: '#eab308',
  illegible: '#f97316',
  labeled: '#22c55e',
  unlabeled: '#3b82f6',
  draft: '#facc15',
});

/**
 * Resolve stroke/fill accent color for a polygon based on lock/edit/label state.
 * @param {{ transcription: string, illegibility: boolean }} poly
 * @param {boolean} isSelected
 * @param {boolean} isEditing
 * @returns {string}
 */
export function getPolygonColor(poly, isSelected, isEditing = false) {
  if (isEditing) return COLORS.editing;
  if (isSelected) return COLORS.selected;
  if (poly.illegibility) return COLORS.illegible;
  if (poly.transcription.trim()) return COLORS.labeled;
  return COLORS.unlabeled;
}
