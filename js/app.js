/**
 * Main entry point: bulk image loading, lock-by-default polygon drawing with
 * explicit Edit/Lock toggle, auto-save in IndexedDB, and validated UTF-8 Label.txt import/export.
 */

import { AnnotatorCanvas } from './canvas.js?v=8';
import { INTERACTION, STORAGE_KEYS, VIEW_LIMITS } from './config.js?v=8';
import {
  exportLabelFile,
  extractDroppedFiles,
  importLabelFile,
  mergeImageFiles,
  normalizePrefix,
} from './io.js?v=8';
import { initRenameModal } from './renamer.js?v=8';
import {
  currentFilename,
  currentPolys,
  ensureCurrentPolys,
  flushSave,
  initPersistedState,
  markDataChanged,
  markExported,
  pushUndoSnapshot,
  redo,
  resetAllData,
  savePreferences,
  saveState,
  state,
  undo,
} from './state.js?v=8';
import { saveWorkspaceImages } from './storage.js?v=8';
import {
  $,
  applyTheme,
  focusPolygonInput,
  getEffectiveTheme,
  markSelectedCard,
  notify,
  refreshAutocompleteList,
  renderPolygonList,
  renderQueue,
  updateControls,
  updateCursorReadout,
  updateZoomReadout,
} from './ui.js?v=8';

let clearArmedFor = null;
let clearArmTimer = null;

try {
  const savedTheme = localStorage.getItem(STORAGE_KEYS.theme);
  if (savedTheme === 'light' || savedTheme === 'dark') {
    applyTheme(savedTheme);
  }
} catch {
  // Ignore storage restrictions
}

const canvas = new AnnotatorCanvas(
  $('canvas'),
  {
    onAddPolygon: (points) => addPolygon(points),
    onSelectPolygon: (index, opts) => {
      selectPolygon(index);
      const card = $('polyList').children[index];
      card?.scrollIntoView({ block: 'nearest' });
      if (opts?.focusInput) {
        focusPolygonInput(index);
      }
    },
    onChange: () => refreshAll(),
    onCursorMove: (coords) => updateCursorReadout(coords),
    onZoomChange: (scale) => updateZoomReadout(scale),
    onNotify: (msg, variant) => notify(msg, variant, true),
  },
  {
    hTrack: $('scrollH'),
    hThumb: $('scrollHThumb'),
    vTrack: $('scrollV'),
    vThumb: $('scrollVThumb'),
  }
);

function disarmClearButton() {
  clearArmedFor = null;
  clearTimeout(clearArmTimer);
  const btn = $('btnWipe');
  btn.textContent = 'Clear Image';
  btn.classList.remove('btn--armed');
}

function refreshInspector() {
  renderPolygonList({
    onSelect: selectPolygon,
    onHover: (index) => {
      state.hoveredIndex = index;
      canvas.scheduleRender();
    },
    onToggleEdit: toggleEditPolygon,
    onDelete: deletePolygon,
    onBeforeStructural: () => pushUndoSnapshot(),
    onMutate: () => {
      markDataChanged();
      saveState((msg, variant) => notify(msg, variant, true));
      renderQueue(showImage);
      refreshAutocompleteList();
      updateControls();
      canvas.scheduleRender();
    },
  });
}

function refreshAll() {
  renderQueue(showImage);
  refreshInspector();
  refreshAutocompleteList();
  updateControls();
  canvas.scheduleRender();
}

function selectPolygon(index) {
  state.selectedIndex = index;
  markSelectedCard();
  canvas.scheduleRender();
}

function toggleEditPolygon(index) {
  if (state.editingIndex === index) {
    state.editingIndex = -1;
    notify(`Locked polygon #${index + 1}. Safe to draw new polygons.`, 'info');
  } else {
    state.draft = [];
    state.editingIndex = index;
    state.selectedIndex = index;
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    notify(`Editing polygon #${index + 1} — drag corners to rearrange, then click Lock (Esc).`, 'info', true);
  }
  refreshAll();
}

function lockEditingPolygon() {
  if (state.editingIndex < 0) return;
  const idx = state.editingIndex;
  state.editingIndex = -1;
  refreshAll();
  notify(`Locked polygon #${idx + 1}. Safe to draw new polygons.`, 'info');
}

function addPolygon(points) {
  if (!state.img) return;
  pushUndoSnapshot();
  const polys = ensureCurrentPolys();
  polys.push({ transcription: '', points, illegibility: false });
  state.selectedIndex = polys.length - 1;
  // Always lock right after drawing so nearby shapes cannot be disturbed
  state.editingIndex = -1;
  markDataChanged();
  saveState((msg, variant) => notify(msg, variant, true));
  refreshAll();

  if (!state.batchDraw) {
    focusPolygonInput(state.selectedIndex);
  } else {
    notify(`Polygon #${polys.length} saved & locked. Draw the next one!`, 'info');
  }
}

function markEmptyIllegibleCurrent() {
  const polys = currentPolys();
  if (!polys.length) return;
  let changed = 0;
  pushUndoSnapshot();
  for (const p of polys) {
    if (!p.illegibility && !String(p.transcription ?? '').trim()) {
      p.transcription = '###';
      p.illegibility = true;
      changed++;
    }
  }
  if (!changed) {
    notify('No unlabeled polygons on this image.', 'info');
    return;
  }
  markDataChanged();
  saveState((msg, variant) => notify(msg, variant, true));
  refreshAll();
  notify(`Marked ${changed} empty polygon${changed === 1 ? '' : 's'} as ### illegible.`, 'success', true);
}

function deletePolygon(index) {
  const polys = currentPolys();
  if (!polys[index]) return;
  pushUndoSnapshot();
  polys.splice(index, 1);
  if (!polys.length) {
    const name = currentFilename();
    if (name) delete state.data[name];
  }
  if (state.editingIndex === index) state.editingIndex = -1;
  else if (state.editingIndex > index) state.editingIndex--;
  if (state.selectedIndex === index) state.selectedIndex = -1;
  else if (state.selectedIndex > index) state.selectedIndex--;
  markDataChanged();
  saveState((msg, variant) => notify(msg, variant, true));
  refreshAll();
}

function toggleSelectedIllegible() {
  const polys = currentPolys();
  const poly = polys[state.selectedIndex];
  if (!poly) return;
  pushUndoSnapshot();
  poly.illegibility = !poly.illegibility;
  if (poly.illegibility) {
    poly.old = poly.transcription;
    poly.transcription = '###';
  } else {
    poly.transcription = poly.old && poly.old !== '###' ? poly.old : '';
  }
  markDataChanged();
  saveState((msg, variant) => notify(msg, variant, true));
  refreshAll();
}

async function showImage(index) {
  if (!state.files.length) return;
  disarmClearButton();
  state.idx = Math.max(0, Math.min(state.files.length - 1, index));
  state.img = null;
  state.draft = [];
  state.selectedIndex = -1;
  state.editingIndex = -1;
  state.hoveredIndex = -1;
  state.drag = null;

  updateControls();
  renderQueue(showImage);
  refreshInspector();
  canvas.render();

  const token = ++state.loadToken;
  const file = state.files[state.idx];

  try {
    const bitmap = await createImageBitmap(file);
    if (token !== state.loadToken) {
      bitmap.close?.();
      return;
    }
    state.img = bitmap;
  } catch {
    if (token === state.loadToken) {
      notify(`Could not open ${file.name}. Use JPG, PNG, WebP, BMP, or GIF.`, 'error', true);
    }
    return;
  }

  refreshAll();
  canvas.fit();
  saveState();
}

async function handleIncomingFiles(fileList) {
  const beforeNames = new Set(state.files.map((f) => f.name));
  const { added, skipped, wasEmpty } = mergeImageFiles(fileList);
  const newlyAdded = state.files.filter((f) => !beforeNames.has(f.name));

  let blobMsg = '';
  if (newlyAdded.length && state.storageBackend === 'indexeddb') {
    const res = await saveWorkspaceImages(state.workspaceId, newlyAdded);
    if (!res.ok) {
      blobMsg = ' (Browser storage full — images loaded for this session only.)';
    }
  }
  await flushSave();

  const parts = [`Added ${added} image${added === 1 ? '' : 's'}.`];
  if (skipped) parts.push(`Skipped ${skipped} duplicate filename${skipped === 1 ? '' : 's'}.`);
  if (!state.storageOk) parts.push('Auto-save unavailable — export often.');
  if (blobMsg) parts.push(blobMsg);

  notify(parts.join(' '), added ? 'success' : 'warn', true);

  if (wasEmpty && added) {
    showImage(0);
  } else {
    refreshAll();
  }
}

function markDoneAndNext() {
  if (!state.img) return;
  if (state.draft.length) {
    notify('Close (Enter) or cancel (Esc) the open polygon first.', 'warn', true);
    return;
  }
  if (state.editingIndex >= 0) {
    state.editingIndex = -1;
  }
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  const name = currentFilename();
  if (!name) return;
  state.done[name] = true;
  saveState((msg, variant) => notify(msg, variant, true));

  if (state.idx < state.files.length - 1) {
    showImage(state.idx + 1);
  } else {
    refreshAll();
    notify('Last image marked done!', 'success', true);
  }
}

function performUndo() {
  if (undo()) {
    markDataChanged();
    refreshAll();
    notify('Undid last change.', 'info');
  }
}

function performRedo() {
  if (redo()) {
    markDataChanged();
    refreshAll();
    notify('Redid change.', 'info');
  }
}

function runExport() {
  if (state.draft.length) {
    notify('Close (Enter) or cancel (Esc) the open polygon first.', 'warn', true);
    return;
  }
  // Ensure prefix input is normalized and persisted before exporting
  const prefixEl = $('exportPrefixInput');
  if (prefixEl) {
    state.exportPrefix = normalizePrefix(prefixEl.value);
    prefixEl.value = state.exportPrefix;
    savePreferences();
  }

  const result = exportLabelFile();
  if (!result.exported) {
    notify('Nothing to export yet. Draw at least one polygon first.', 'warn', true);
    return;
  }
  if (!result.validation.valid) {
    notify(`Exported with ${result.validation.errors.length} issue(s): ${result.validation.errors[0]}`, 'error', true);
    return;
  }
  markExported();
  updateControls();
  const extras = [];
  if (result.emptyCount) extras.push(`${result.emptyCount} blank`);
  if (result.illegibleCount) extras.push(`${result.illegibleCount} illegible`);
  notify(
    `Exported Label.txt (${result.imageCount} image${result.imageCount === 1 ? '' : 's'}, UTF-8, validated)${extras.length ? ` · ${extras.join(', ')}` : ''}.`,
    result.emptyCount ? 'warn' : 'success',
    true
  );
}

function bindEvents() {
  const openImages = () => $('inputImages').click();
  const openFolder = () => $('inputFolder').click();

  $('btnAddImages').addEventListener('click', openImages);
  $('emptyAddImages').addEventListener('click', openImages);
  $('btnLoadFolder').addEventListener('click', openFolder);
  $('emptyLoadFolder').addEventListener('click', openFolder);

  initRenameModal({
    onNotify: (msg, variant, toast) => notify(msg, variant, toast),
    onRenamedFiles: (files) => handleIncomingFiles(files),
  });

  $('inputImages').addEventListener('change', (e) => {
    handleIncomingFiles(e.target.files);
    e.target.value = '';
  });
  $('inputFolder').addEventListener('change', (e) => {
    handleIncomingFiles(e.target.files);
    e.target.value = '';
  });

  // Drag & drop images or folders onto stage
  const stage = $('stage');
  let dragDepth = 0;

  stage.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    stage.classList.add('is-dragover');
  });
  stage.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
  });
  stage.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) stage.classList.remove('is-dragover');
  });
  stage.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    stage.classList.remove('is-dragover');
    const files = await extractDroppedFiles(e.dataTransfer);
    if (files.length) handleIncomingFiles(files);
  });

  // Import existing Label.txt to continue anytime
  const openImport = () => $('inputLabel').click();
  $('btnImport').addEventListener('click', openImport);
  $('emptyImport').addEventListener('click', openImport);
  $('inputLabel').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const { imported, skipped, detectedPrefix } = await importLabelFile(file);
    e.target.value = '';
    if (detectedPrefix !== null) {
      $('exportPrefixInput').value = state.exportPrefix;
      savePreferences();
    }
    refreshAll();
    notify(
      `Imported ${imported} image${imported === 1 ? '' : 's'}${
        skipped ? `, skipped ${skipped} invalid line${skipped === 1 ? '' : 's'}` : ''
      }. All polygons loaded locked.`,
      skipped ? 'warn' : 'success',
      true
    );
  });

  $('btnExport').addEventListener('click', runExport);

  const prefixInput = $('exportPrefixInput');
  prefixInput.addEventListener('change', () => {
    const next = normalizePrefix(prefixInput.value);
    if (next !== state.exportPrefix) {
      state.exportPrefix = next;
      markDataChanged();
    }
    prefixInput.value = state.exportPrefix;
    savePreferences();
    updateControls();
    notify(`Export path prefix set to "${state.exportPrefix || '(none)'}"`, 'info');
  });

  $('btnPrev').addEventListener('click', () => showImage(state.idx - 1));
  $('btnNext').addEventListener('click', () => showImage(state.idx + 1));
  $('btnDone').addEventListener('click', markDoneAndNext);
  $('btnMarkEmpty').addEventListener('click', markEmptyIllegibleCurrent);
  $('btnLockActive').addEventListener('click', lockEditingPolygon);

  $('btnZoomIn').addEventListener('click', () => canvas.zoomAt(VIEW_LIMITS.zoomStep));
  $('btnZoomOut').addEventListener('click', () => canvas.zoomAt(1 / VIEW_LIMITS.zoomStep));
  $('btnFit').addEventListener('click', () => canvas.fit());
  $('btnUndo').addEventListener('click', performUndo);
  $('btnRedo').addEventListener('click', performRedo);

  const toggleInputLang = () => {
    state.inputLang = state.inputLang === 'kn' ? 'en' : 'kn';
    savePreferences();
    updateControls();
    notify(
      state.inputLang === 'kn'
        ? 'Kannada (Nudi layout) ON — type Unicode Kannada directly (keep desktop Nudi OFF). Alt+K for English.'
        : 'English mode ON — plain English/numbers pass through. Alt+K for Kannada.',
      'info'
    );
  };

  $('btnLang').addEventListener('pointerdown', (e) => {
    // Keep cursor focus inside the active polygon input when toggling from toolbar
    e.preventDefault();
  });
  $('btnLang').addEventListener('click', toggleInputLang);

  $('btnToggleLabels').addEventListener('click', () => {
    state.showLabels = !state.showLabels;
    savePreferences();
    updateControls();
    canvas.scheduleRender();
  });

  $('btnPan').addEventListener('click', () => {
    state.panMode = !state.panMode;
    updateControls();
    canvas.refreshCursor();
    notify(
      state.panMode
        ? 'Pan mode ON — drag or scroll to move the image (Ctrl+Scroll to zoom, H or Esc to exit).'
        : 'Pan mode OFF — back to drawing.',
      'info'
    );
  });

  $('btnBatchDraw').addEventListener('click', () => {
    state.batchDraw = !state.batchDraw;
    savePreferences();
    updateControls();
    notify(
      state.batchDraw
        ? 'Batch Draw ON — draw all boxes first, then label them.'
        : 'Batch Draw OFF — auto-focuses text box after each polygon.',
      'info',
      true
    );
  });

  $('btnWipe').addEventListener('click', () => {
    const name = currentFilename();
    if (!state.img || !name || (!currentPolys().length && !state.draft.length)) {
      disarmClearButton();
      notify('This image has no polygons to clear.', 'info');
      return;
    }
    if (clearArmedFor !== name) {
      disarmClearButton();
      clearArmedFor = name;
      const btn = $('btnWipe');
      btn.textContent = 'Click again';
      btn.classList.add('btn--armed');
      clearArmTimer = setTimeout(disarmClearButton, INTERACTION.clearArmTimeoutMs);
      return;
    }
    pushUndoSnapshot(name);
    delete state.data[name];
    delete state.done[name];
    state.draft = [];
    state.selectedIndex = -1;
    state.editingIndex = -1;
    disarmClearButton();
    markDataChanged();
    saveState();
    refreshAll();
    notify('Cleared polygons on this image. Press Ctrl+Z to undo.', 'info', true);
  });

  const clearModal = $('clearModal');
  $('btnClearAll').addEventListener('click', () => {
    clearModal.returnValue = '';
    clearModal.showModal();
  });
  clearModal.addEventListener('close', async () => {
    if (clearModal.returnValue !== 'confirm') return;
    await resetAllData();
    disarmClearButton();
    refreshAll();
    canvas.fit();
    notify('All saved progress has been cleared.', 'info', true);
  });

  const shortcutsModal = $('shortcutsModal');
  $('btnShortcuts').addEventListener('click', () => shortcutsModal.showModal());

  $('btnTheme').addEventListener('click', () => {
    const next = getEffectiveTheme() === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try {
      localStorage.setItem(STORAGE_KEYS.theme, next);
    } catch {
      // Ignore storage errors
    }
    notify(`Switched to ${next} theme.`, 'info');
  });

  $('queueSearch').addEventListener('input', (e) => {
    state.queueSearch = e.target.value;
    renderQueue(showImage);
  });

  document.querySelectorAll('.filter-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      state.queueFilter = tab.dataset.filter;
      document.querySelectorAll('.filter-tab').forEach((t) => {
        t.classList.toggle('is-active', t === tab);
      });
      renderQueue(showImage);
    });
  });

  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const isTyping = e.target instanceof HTMLElement && e.target.matches('input, textarea');

    if (e.key === 'Control' || e.key === 'Meta') {
      if (!state.ctrlHeld) {
        state.ctrlHeld = true;
        canvas.refreshHoverAndCursor();
      }
    }

    if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (!e.repeat) markDoneAndNext();
      return;
    }

    if (e.altKey && !mod && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (!e.repeat) toggleInputLang();
      return;
    }

    if (isTyping) return;

    if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) performRedo();
      else performUndo();
      return;
    }
    if (mod && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      performRedo();
      return;
    }

    const key = e.key.toLowerCase();
    if (e.code === 'Space') {
      e.preventDefault();
      state.spaceHeld = true;
      $('canvas').style.cursor = 'grab';
    } else if (e.key === 'Enter' && state.draft.length) {
      e.preventDefault();
      canvas.closeDraft();
    } else if (e.key === 'Escape') {
      if (state.draft.length) {
        state.draft = [];
        canvas.scheduleRender();
      } else if (state.editingIndex >= 0) {
        lockEditingPolygon();
      } else if (state.selectedIndex >= 0) {
        selectPolygon(-1);
      } else if (state.panMode) {
        state.panMode = false;
        updateControls();
        canvas.refreshCursor();
        notify('Pan mode OFF — back to drawing.', 'info');
      }
    } else if (e.key === 'Backspace' && state.draft.length) {
      state.draft.pop();
      canvas.scheduleRender();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedIndex >= 0) {
      deletePolygon(state.selectedIndex);
    } else if (e.shiftKey && e.key.startsWith('Arrow') && state.img) {
      e.preventDefault();
      const step = 80;
      if (e.key === 'ArrowRight') canvas.panBy(-step, 0);
      else if (e.key === 'ArrowLeft') canvas.panBy(step, 0);
      else if (e.key === 'ArrowDown') canvas.panBy(0, -step);
      else if (e.key === 'ArrowUp') canvas.panBy(0, step);
    } else if (e.key === 'ArrowRight') {
      showImage(state.idx + 1);
    } else if (e.key === 'ArrowLeft') {
      showImage(state.idx - 1);
    } else if (key === 'h' && !mod) {
      $('btnPan').click();
    } else if (key === 'f' && !mod) {
      canvas.fit();
    } else if (key === 'b' && !mod) {
      $('btnBatchDraw').click();
    } else if (key === 'i' && !mod && state.selectedIndex >= 0) {
      toggleSelectedIllegible();
    } else if (e.key === '?' || (e.shiftKey && e.key === '/')) {
      if (!shortcutsModal.open) shortcutsModal.showModal();
    }
  });

  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') {
      state.spaceHeld = false;
      canvas.refreshHoverAndCursor();
    } else if (e.key === 'Control' || e.key === 'Meta') {
      state.ctrlHeld = false;
      canvas.refreshHoverAndCursor();
    }
  });

  window.addEventListener('blur', () => {
    state.ctrlHeld = false;
    state.spaceHeld = false;
    canvas.refreshHoverAndCursor();
  });
}

async function bootstrap() {
  // Always bind buttons synchronously first so UI stays responsive even if storage is slow/blocked
  $('exportPrefixInput').value = state.exportPrefix;
  bindEvents();
  refreshAll();

  window.addEventListener('error', (e) => {
    notify(`UI error: ${e.message || 'Unknown error'}`, 'error', true);
  });
  window.addEventListener('unhandledrejection', (e) => {
    notify(`Error: ${e.reason?.message || e.reason || 'Unexpected error'}`, 'error', true);
  });

  let backend = 'localstorage';
  let restoredCount = 0;
  try {
    const res = await initPersistedState();
    backend = res.backend;
    restoredCount = res.restoredCount;
  } catch (err) {
    state.storageBackend = 'memory';
    state.storageOk = false;
    notify(`Storage load failed (${err?.message || err}). You can still add images & export Label.txt.`, 'warn', true);
    return;
  }

  $('exportPrefixInput').value = state.exportPrefix;
  refreshAll();

  if (restoredCount > 0) {
    await showImage(state.idx);
    notify(`Resumed ${restoredCount} image${restoredCount === 1 ? '' : 's'}. All polygons are locked until you click Edit.`, 'info');
    return;
  }

  const savedImages = Object.keys(state.data).filter((n) => state.data[n]?.length).length;
  const backendLabel = backend === 'indexeddb' ? 'IndexedDB' : 'local storage';
  if (savedImages) {
    notify(`Loaded ${savedImages} saved annotation${savedImages === 1 ? '' : 's'} (${backendLabel}). Add the matching images to continue.`, 'info');
  } else {
    notify(`Ready (${backendLabel}). Add images, load a folder, or import Label.txt.`, 'info');
  }
}

bootstrap();
