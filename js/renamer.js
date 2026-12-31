/**
 * In-app Bulk Image Renamer (File System Access API — Chrome / Edge).
 *
 * Scans a single folder containing both already-renamed images (e.g. IMG_0001.jpg..IMG_0200.jpg)
 * and newly added unrenamed photos, previews consecutive 4-digit names starting at max + 1,
 * renames files directly on disk, logs to rename_log.csv (compatible with scripts/rename_images.py --undo),
 * and optionally loads the newly renamed images into the annotation queue.
 */

import { IMAGE_FILE_REGEX } from './config.js?v=8';

const LOG_FILENAME = 'rename_log.csv';
const PREF_PREFIX_KEY = 'kn-annot-rename-prefix';
const PREF_DIGITS_KEY = 'kn-annot-rename-digits';

function readPref(key, fallback) {
  try {
    const val = localStorage.getItem(key);
    return val !== null && val !== '' ? val : fallback;
  } catch {
    return fallback;
  }
}

function savePref(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Ignore storage restrictions
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function splitName(filename) {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return { stem: filename, ext: '' };
  return { stem: filename.slice(0, dot), ext: filename.slice(dot) };
}

function csvCell(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function padNumber(num, digits) {
  return String(num).padStart(digits, '0');
}

function makeBatchId() {
  const iso = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const rand = Math.random().toString(16).slice(2, 8);
  return `${iso}-${rand}`;
}

async function appendRenameLog(dirHandle, batchId, rows) {
  const ts = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const fileHandle = await dirHandle.getFileHandle(LOG_FILENAME, { create: true });
  let existing = '';
  try {
    const prev = await fileHandle.getFile();
    existing = await prev.text();
  } catch {
    existing = '';
  }

  const lines = [];
  if (!existing.trim()) {
    lines.push('batch_id,timestamp,old_name,new_name');
  } else if (!existing.endsWith('\n')) {
    lines.push('');
  }
  for (const [oldName, newName] of rows) {
    lines.push([batchId, ts, oldName, newName].map(csvCell).join(','));
  }

  const writable = await fileHandle.createWritable();
  await writable.write(existing + lines.join('\n') + '\n');
  await writable.close();
}

async function renameFileInDirectory(dirHandle, handle, oldName, newName) {
  if (typeof handle.move === 'function') {
    await handle.move(newName);
    return dirHandle.getFileHandle(newName);
  }

  // Fallback for older Chromium builds without FileSystemFileHandle.move()
  const originalFile = await handle.getFile();
  const targetHandle = await dirHandle.getFileHandle(newName, { create: true });
  const writable = await targetHandle.createWritable();
  await writable.write(originalFile);
  await writable.close();

  const writtenFile = await targetHandle.getFile();
  if (writtenFile.size !== originalFile.size) {
    throw new Error(`Size mismatch while copying ${oldName} -> ${newName}`);
  }
  await dirHandle.removeEntry(oldName);
  return targetHandle;
}

/**
 * Initialize the Bulk Rename modal and wire events.
 * @param {{
 *   onNotify: (msg: string, variant?: string, showToast?: boolean) => void,
 *   onRenamedFiles: (files: File[]) => Promise<void>,
 * }} callbacks
 */
export function initRenameModal(callbacks) {
  const modal = document.getElementById('renameModal');
  const openBtn = document.getElementById('btnRename');
  if (!modal || !openBtn) return;

  const btnPick = document.getElementById('btnRenamePick');
  const btnApply = document.getElementById('btnRenameApply');
  const btnClose = document.getElementById('btnRenameClose');
  const btnCancel = document.getElementById('btnRenameCancel');
  const unsupported = document.getElementById('renameUnsupported');
  const controls = document.getElementById('renameControls');
  const folderLabel = document.getElementById('renameFolderName');
  const summaryEl = document.getElementById('renameSummary');
  const previewWrap = document.getElementById('renamePreviewWrap');
  const previewBody = document.getElementById('renamePreviewBody');
  const prefixInput = document.getElementById('renamePrefix');
  const digitsInput = document.getElementById('renameDigits');
  const startInput = document.getElementById('renameStart');
  const sortSelect = document.getElementById('renameSort');
  const addToQueueCheck = document.getElementById('renameAddToQueue');

  const supportsFS = typeof window.showDirectoryPicker === 'function';
  let dirHandle = null;
  /** @type {Array<{ name: string, handle: FileSystemFileHandle, lastModified: number, selected: boolean }>} */
  let allImages = [];
  let alreadyNamesLower = new Set();
  let pendingItems = [];
  let maxExisting = 0;
  let busy = false;

  prefixInput.value = readPref(PREF_PREFIX_KEY, 'IMG_');
  digitsInput.value = readPref(PREF_DIGITS_KEY, '4');

  function getConfig() {
    const prefix = prefixInput.value || 'IMG_';
    const rawDigits = Number(digitsInput.value);
    const digits = Number.isFinite(rawDigits) ? Math.max(1, Math.min(8, Math.round(rawDigits))) : 4;
    const rawStart = Number(startInput.value);
    const startNum = Number.isFinite(rawStart) && rawStart >= 0 ? Math.floor(rawStart) : maxExisting + 1;
    const sortBy = sortSelect.value === 'name' ? 'name' : 'mtime';
    return { prefix, digits, startNum, sortBy };
  }

  function classifyFiles({ resetStart = false } = {}) {
    const { prefix, digits, sortBy } = getConfig();
    const pattern = new RegExp(`^${escapeRegExp(prefix)}(\\d+)$`, 'i');

    const already = [];
    const pending = [];
    maxExisting = 0;

    for (const item of allImages) {
      const { stem } = splitName(item.name);
      const match = pattern.exec(stem);
      if (match) {
        already.push(item);
        const n = Number(match[1]);
        if (Number.isFinite(n) && n > maxExisting) maxExisting = n;
      } else {
        pending.push(item);
      }
    }

    if (sortBy === 'name') {
      pending.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    } else {
      pending.sort(
        (a, b) =>
          a.lastModified - b.lastModified ||
          a.name.toLowerCase().localeCompare(b.name.toLowerCase())
      );
    }

    alreadyNamesLower = new Set(already.map((x) => x.name.toLowerCase()));
    pendingItems = pending;
    if (resetStart) {
      startInput.value = String(maxExisting + 1);
    }

    renderPreview(already.length, digits);
  }

  function computePlan() {
    const { prefix, digits, startNum } = getConfig();
    const reserved = new Set(alreadyNamesLower);
    for (const item of pendingItems) {
      reserved.add(item.name.toLowerCase());
    }

    let nextNum = startNum;
    return pendingItems.map((item) => {
      if (!item.selected) {
        return { item, targetName: null };
      }
      const { ext } = splitName(item.name);
      const lowerExt = ext.toLowerCase();
      while (true) {
        const candidate = `${prefix}${padNumber(nextNum, digits)}${lowerExt}`;
        nextNum += 1;
        if (!reserved.has(candidate.toLowerCase())) {
          reserved.add(candidate.toLowerCase());
          return { item, targetName: candidate };
        }
      }
    });
  }

  function renderPreview(alreadyCount, digits) {
    const { prefix, startNum } = getConfig();
    const plan = computePlan();
    const selectedCount = plan.filter((p) => p.targetName).length;

    const highestText =
      maxExisting > 0 ? ` (highest: ${prefix}${padNumber(maxExisting, digits)})` : '';
    summaryEl.textContent =
      `${alreadyCount} already renamed${highestText} · ` +
      `${pendingItems.length} new file${pendingItems.length === 1 ? '' : 's'} found · ` +
      (selectedCount
        ? `Renaming ${selectedCount} starting at ${prefix}${padNumber(startNum, digits)}`
        : 'Nothing selected to rename');

    previewBody.textContent = '';
    previewWrap.hidden = pendingItems.length === 0;
    btnApply.disabled = busy || !dirHandle || selectedCount === 0;
    btnApply.textContent =
      selectedCount > 0 ? `Rename ${selectedCount} File${selectedCount === 1 ? '' : 's'}` : 'Rename Files';

    for (const { item, targetName } of plan) {
      const tr = document.createElement('tr');
      if (!item.selected) tr.classList.add('is-skipped');

      const tdCheck = document.createElement('td');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = item.selected;
      cb.setAttribute('aria-label', `Rename ${item.name}`);
      cb.addEventListener('change', () => {
        item.selected = cb.checked;
        renderPreview(alreadyCount, digits);
      });
      tdCheck.appendChild(cb);

      const tdOld = document.createElement('td');
      tdOld.className = 'rename-old';
      tdOld.textContent = item.name;
      tdOld.title = item.name;

      const tdArrow = document.createElement('td');
      tdArrow.className = 'rename-arrow';
      tdArrow.textContent = targetName ? '→' : '—';

      const tdNew = document.createElement('td');
      tdNew.className = 'rename-new';
      tdNew.textContent = targetName || 'Skipped';

      tr.append(tdCheck, tdOld, tdArrow, tdNew);
      previewBody.appendChild(tr);
    }
  }

  async function scanDirectory(handle) {
    const found = [];
    for await (const [name, entry] of handle.entries()) {
      if (entry.kind !== 'file') continue;
      if (!IMAGE_FILE_REGEX.test(name)) continue;
      const file = await entry.getFile();
      found.push({
        name,
        handle: entry,
        lastModified: file.lastModified || 0,
        selected: true,
      });
    }
    allImages = found;
    folderLabel.textContent = handle.name;
    controls.hidden = false;
    classifyFiles({ resetStart: true });
  }

  openBtn.addEventListener('click', () => {
    unsupported.hidden = supportsFS;
    btnPick.disabled = !supportsFS || busy;
    if (!dirHandle) {
      controls.hidden = true;
      btnApply.disabled = true;
    }
    modal.showModal();
  });

  btnClose?.addEventListener('click', () => {
    if (!busy) modal.close();
  });
  btnCancel?.addEventListener('click', () => {
    if (!busy) modal.close();
  });

  btnPick.addEventListener('click', async () => {
    if (!supportsFS || busy) return;
    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      dirHandle = handle;
      await scanDirectory(handle);
    } catch (err) {
      if (err?.name === 'AbortError') return;
      callbacks.onNotify(`Could not open folder: ${err?.message || err}`, 'error', true);
    }
  });

  prefixInput.addEventListener('input', () => {
    savePref(PREF_PREFIX_KEY, prefixInput.value || 'IMG_');
    if (dirHandle) classifyFiles({ resetStart: true });
  });
  digitsInput.addEventListener('change', () => {
    const { digits } = getConfig();
    digitsInput.value = String(digits);
    savePref(PREF_DIGITS_KEY, digits);
    if (dirHandle) classifyFiles({ resetStart: false });
  });
  startInput.addEventListener('input', () => {
    if (dirHandle) renderPreview(alreadyNamesLower.size, getConfig().digits);
  });
  sortSelect.addEventListener('change', () => {
    if (dirHandle) classifyFiles({ resetStart: false });
  });

  btnApply.addEventListener('click', async () => {
    if (!dirHandle || busy) return;
    const plan = computePlan().filter((p) => p.targetName);
    if (!plan.length) return;

    busy = true;
    btnApply.disabled = true;
    btnPick.disabled = true;
    btnApply.textContent = 'Renaming…';

    const logRows = [];
    const renamedFiles = [];
    let failed = 0;

    try {
      for (const { item, targetName } of plan) {
        try {
          const newHandle = await renameFileInDirectory(
            dirHandle,
            item.handle,
            item.name,
            targetName
          );
          logRows.push([item.name, targetName]);
          if (addToQueueCheck.checked) {
            renamedFiles.push(await newHandle.getFile());
          }
        } catch (err) {
          failed++;
          console.error('Rename failed:', item.name, targetName, err);
        }
      }

      if (logRows.length) {
        try {
          await appendRenameLog(dirHandle, makeBatchId(), logRows);
        } catch (err) {
          callbacks.onNotify(`Renamed files, but could not write ${LOG_FILENAME}: ${err?.message || err}`, 'warn', true);
        }
      }

      await scanDirectory(dirHandle);

      if (renamedFiles.length && addToQueueCheck.checked) {
        await callbacks.onRenamedFiles(renamedFiles);
      }

      if (logRows.length && !failed) {
        callbacks.onNotify(
          `Renamed ${logRows.length} image${logRows.length === 1 ? '' : 's'} on disk (logged to ${LOG_FILENAME}).`,
          'success',
          true
        );
        modal.close();
      } else if (failed) {
        callbacks.onNotify(
          `Renamed ${logRows.length}, failed ${failed}. Check folder permissions or filenames.`,
          'warn',
          true
        );
      }
    } finally {
      busy = false;
      btnPick.disabled = !supportsFS;
      renderPreview(alreadyNamesLower.size, getConfig().digits);
    }
  });
}
