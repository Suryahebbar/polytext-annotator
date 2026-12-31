/**
 * File I/O helpers: bulk image loading (picker, folder, drag-and-drop) and
 * strict UTF-8 PaddleOCR Label.txt import/export + validation.
 */

import { DEFAULT_EXPORT_PREFIX, EXPORT_FILENAME, IMAGE_FILE_REGEX } from './config.js?v=8';
import { normalizeAnnotation, pushUndoSnapshot, saveState, state } from './state.js?v=8';

/**
 * Natural numeric filename comparator (IMG_0001.jpg, IMG_0002.jpg, ...).
 */
export function sortByName(a, b) {
  return a.localeCompare(b, undefined, { numeric: true });
}

/**
 * Ensure export prefix uses forward slashes and ends with '/' (or is empty).
 */
export function normalizePrefix(prefix) {
  const clean = String(prefix ?? DEFAULT_EXPORT_PREFIX)
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!clean) return '';
  return clean.endsWith('/') ? clean : `${clean}/`;
}

/**
 * Merge a list of File objects into the workspace queue, filtering to images
 * and deduplicating by filename.
 */
export function mergeImageFiles(fileList) {
  const existing = new Set(state.files.map((f) => f.name));
  let skipped = 0;

  const fresh = Array.from(fileList)
    .filter((f) => IMAGE_FILE_REGEX.test(f.name))
    .sort((a, b) => sortByName(a.name, b.name))
    .filter((f) => {
      if (existing.has(f.name)) {
        skipped++;
        return false;
      }
      existing.add(f.name);
      return true;
    });

  const wasEmpty = state.files.length === 0;
  state.files.push(...fresh);
  return { added: fresh.length, skipped, wasEmpty };
}

/**
 * Recursively collect File objects from a DataTransfer drop event (supports folders).
 */
export async function extractDroppedFiles(dataTransfer) {
  const items = Array.from(dataTransfer.items || []);
  const entries = items
    .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter(Boolean);

  if (!entries.length) {
    return Array.from(dataTransfer.files || []);
  }

  const results = [];

  async function walk(entry) {
    if (entry.isFile) {
      await new Promise((resolve) => {
        entry.file(
          (file) => {
            results.push(file);
            resolve();
          },
          () => resolve()
        );
      });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      let batch;
      do {
        batch = await new Promise((resolve) => {
          reader.readEntries(resolve, () => resolve([]));
        });
        for (const child of batch) {
          await walk(child);
        }
      } while (batch.length > 0);
    }
  }

  for (const entry of entries) {
    await walk(entry);
  }
  return results;
}

/**
 * Parse and import a PaddleOCR Label.txt file into state.data so work can resume anytime.
 * Also adopts the path prefix (e.g. "images/") if present in the file.
 */
export async function importLabelFile(file) {
  const raw = (await file.text()).replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/);
  let imported = 0;
  let skipped = 0;
  let detectedPrefix = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const tabIdx = line.indexOf('\t');
      if (tabIdx < 0) throw new Error('Missing tab separator');
      const fullPath = line.slice(0, tabIdx).replace(/\\/g, '/');
      const slashIdx = fullPath.lastIndexOf('/');
      const name = slashIdx >= 0 ? fullPath.slice(slashIdx + 1) : fullPath;
      if (!name) throw new Error('Empty filename');
      if (detectedPrefix === null && slashIdx >= 0) {
        detectedPrefix = fullPath.slice(0, slashIdx + 1);
      }

      const entries = JSON.parse(line.slice(tabIdx + 1));
      if (!Array.isArray(entries)) throw new Error('Annotations must be an array');

      pushUndoSnapshot(name);
      state.data[name] = entries.map((p) => {
        if (!Array.isArray(p.points)) throw new Error('Missing points array');
        const text = String(p.transcription ?? '');
        const illegible = Boolean(p.illegibility) || text.trim() === '###';
        return {
          transcription: illegible ? '###' : text,
          points: p.points.map(([x, y]) => [Number(x), Number(y)]),
          illegibility: illegible,
        };
      });
      imported++;
    } catch {
      skipped++;
    }
  }

  if (detectedPrefix !== null) {
    state.exportPrefix = normalizePrefix(detectedPrefix);
  }

  state.selectedIndex = -1;
  state.editingIndex = -1;
  state.draft = [];
  saveState();
  return { imported, skipped, detectedPrefix };
}

/**
 * Validate serialized Label.txt content against the strict checklist:
 * 1. Exactly one actual tab separator (\t) between path and '['
 * 2. Exact path with no leading/trailing whitespace and no duplicates
 * 3. Single-line valid JSON array per image
 * 4. Illegible parity: transcription === "###" <==> illegibility === true
 * 5. Valid polygon coordinates (>= 4 points recommended)
 */
export function validateLabelContent(content) {
  const errors = [];
  const warnings = [];
  const lines = content.split('\n').filter((l) => l.length > 0);
  const seen = new Set();

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    const tabs = line.split('\t');
    if (tabs.length !== 2) {
      errors.push(`Line ${lineNo}: expected 1 tab separator, found ${tabs.length - 1}.`);
      return;
    }

    const [path, jsonStr] = tabs;
    if (!path || path !== path.trim() || /\s/.test(path)) {
      warnings.push(`Line ${lineNo}: path "${path}" contains whitespace.`);
    }
    if (seen.has(path)) {
      errors.push(`Line ${lineNo}: duplicate image path "${path}".`);
    }
    seen.add(path);

    if (!jsonStr.startsWith('[') || !jsonStr.endsWith(']')) {
      errors.push(`Line ${lineNo}: JSON payload must be an array on one line.`);
      return;
    }

    let arr;
    try {
      arr = JSON.parse(jsonStr);
    } catch {
      errors.push(`Line ${lineNo}: invalid JSON syntax.`);
      return;
    }

    arr.forEach((item, j) => {
      const text = item.transcription;
      const ill = item.illegibility;
      if (ill === true && text !== '###') {
        errors.push(`Line ${lineNo} box ${j + 1}: illegibility=true must have transcription="###".`);
      }
      if (text === '###' && ill !== true) {
        errors.push(`Line ${lineNo} box ${j + 1}: transcription="###" must have illegibility=true.`);
      }
      if (!ill && !String(text ?? '').trim()) {
        warnings.push(`Line ${lineNo} box ${j + 1}: empty transcription.`);
      }
      if (!Array.isArray(item.points) || item.points.length < 4) {
        warnings.push(`Line ${lineNo} box ${j + 1}: polygon has fewer than 4 points.`);
      }
    });
  });

  return {
    valid: errors.length === 0,
    lineCount: lines.length,
    errors,
    warnings,
  };
}

/**
 * Build PaddleOCR Label.txt content from state.data.
 * Guarantees UTF-8 (no BOM), LF line endings, single tab, compact single-line JSON,
 * and strict ### <-> illegibility:true parity.
 */
export function buildLabelExport() {
  const prefix = normalizePrefix(state.exportPrefix);

  const names = Object.keys(state.data)
    .filter((n) => Array.isArray(state.data[n]) && state.data[n].length > 0)
    .sort(sortByName);

  let emptyCount = 0;
  let illegibleCount = 0;

  const lines = names.map((name) => {
    const serialized = state.data[name].map((p) => {
      const clean = normalizeAnnotation(p);
      if (clean.illegibility) illegibleCount++;
      else if (!clean.transcription) emptyCount++;
      return clean;
    });
    const cleanName = name.replace(/[\r\n\t]+/g, '').trim();
    return `${prefix}${cleanName}\t${JSON.stringify(serialized)}`;
  });

  const content = lines.length ? `${lines.join('\n')}\n` : '';
  const validation = validateLabelContent(content);

  return {
    content,
    imageCount: names.length,
    emptyCount,
    illegibleCount,
    validation,
  };
}

/**
 * Trigger a browser download of Label.txt encoded as UTF-8 (no BOM, LF newlines).
 */
export function exportLabelFile() {
  const result = buildLabelExport();
  if (!result.imageCount) {
    return { exported: false, ...result };
  }

  const blob = new Blob([result.content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = EXPORT_FILENAME;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);

  return { exported: true, ...result };
}
