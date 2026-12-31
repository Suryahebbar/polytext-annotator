/**
 * UI rendering helpers: queue list with filter/search, polygon inspector cards
 * with explicit Lock/Edit controls, autocomplete labels, toasts, and status bar.
 */

import { handleNudiKeydown } from './kannada.js?v=8';
import {
  canRedo,
  canUndo,
  currentFilename,
  currentPolys,
  getFilteredEntries,
  getRecentLabels,
  state,
} from './state.js?v=8';

export const $ = (id) => document.getElementById(id);

let toastTimer = null;

/**
 * Display a message in the status bar and optionally show a brief toast.
 * @param {string} message
 * @param {'info'|'success'|'warn'|'error'} [variant='info']
 * @param {boolean} [showToast=false]
 */
export function notify(message, variant = 'info', showToast = false) {
  const statusMsg = $('statusMsg');
  if (statusMsg) statusMsg.textContent = message;

  if (!showToast) return;

  const container = $('toastContainer');
  if (!container) return;

  const el = document.createElement('div');
  el.className = `toast${variant !== 'info' ? ` toast--${variant}` : ''}`;
  el.textContent = message;
  container.textContent = '';
  container.appendChild(el);

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.remove();
  }, 3200);
}

/**
 * Update toolbar button states, progress bar, edit-lock indicator, and status bar.
 */
export function updateControls() {
  const hasImg = Boolean(state.img);
  const total = state.files.length;
  const doneCount = state.files.filter((f) => state.done[f.name]).length;
  const pct = total ? Math.round((doneCount / total) * 100) : 0;
  const polys = currentPolys();
  const hasEmpty = polys.some((p) => !p.illegibility && !String(p.transcription ?? '').trim());

  $('doneBadge').textContent = `${doneCount} / ${total}`;
  $('progressPct').textContent = `${pct}%`;
  $('progressFill').style.width = `${pct}%`;

  $('emptyStage').hidden = total > 0;
  $('canvasHud').hidden = !hasImg;

  $('btnPrev').disabled = !total || state.idx <= 0;
  $('btnNext').disabled = !total || state.idx >= total - 1;
  $('btnDone').disabled = !hasImg;
  $('btnWipe').disabled = !hasImg || (!polys.length && !state.draft.length);
  $('btnMarkEmpty').disabled = !hasImg || !hasEmpty;
  $('btnUndo').disabled = !canUndo();
  $('btnRedo').disabled = !canRedo();
  $('btnToggleLabels').classList.toggle('btn--active', state.showLabels);
  $('btnBatchDraw').classList.toggle('btn--active', state.batchDraw);
  const btnLang = $('btnLang');
  if (btnLang) {
    const isKn = state.inputLang === 'kn';
    btnLang.textContent = isKn ? 'ಕ' : 'EN';
    btnLang.classList.toggle('btn--active', isKn);
    btnLang.setAttribute('aria-pressed', String(isKn));
    btnLang.title = isKn
      ? 'Kannada Nudi layout ON — click or Alt+K to switch to English'
      : 'English mode — click or Alt+K to switch to Kannada (Nudi layout)';
  }
  syncInputLangAttributes();
  const btnPan = $('btnPan');
  if (btnPan) {
    btnPan.classList.toggle('btn--active', state.panMode);
    btnPan.setAttribute('aria-pressed', String(state.panMode));
  }

  const exportCount = Object.keys(state.data).filter((n) => state.data[n]?.length).length;
  $('btnExport').disabled = exportCount === 0;

  // Floating canvas edit-mode banner
  const editBanner = $('editBanner');
  if (state.editingIndex >= 0 && polys[state.editingIndex]) {
    editBanner.hidden = false;
    $('editBannerText').textContent = `Editing #${state.editingIndex + 1} · drag corner · click + to add · right-click corner to remove`;
  } else {
    editBanner.hidden = true;
  }

  // Export status pill in status bar
  const exportPill = $('exportPill');
  const exportText = $('exportStatusText');
  if (exportPill && exportText) {
    exportPill.classList.remove('is-clean', 'is-dirty');
    if (exportCount === 0 && !state.lastExportedAt) {
      exportText.textContent = 'No annotations';
    } else if (state.changesSinceExport > 0) {
      exportPill.classList.add('is-dirty');
      exportText.textContent = `${state.changesSinceExport} edit${state.changesSinceExport === 1 ? '' : 's'} since export`;
    } else if (state.lastExportedAt) {
      exportPill.classList.add('is-clean');
      const t = new Date(state.lastExportedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      exportText.textContent = `Exported ${t}`;
    } else {
      exportPill.classList.add('is-dirty');
      exportText.textContent = 'Not exported yet';
    }
  }

  // Status bar image info
  const name = currentFilename();
  if (state.img && name) {
    $('statusFile').textContent = `${state.idx + 1} / ${total} · ${name} (${state.img.width}×${state.img.height})`;
  } else if (total && name) {
    $('statusFile').textContent = `${state.idx + 1} / ${total} · ${name} (loading…)`;
  } else {
    $('statusFile').textContent = 'No image loaded';
  }
}

export function updateZoomReadout(scale) {
  $('zoomReadout').textContent = `${Math.round(scale * 100)}%`;
}

export function updateCursorReadout(coords) {
  if (!coords) {
    $('statusCursor').textContent = '—';
    return;
  }
  $('statusCursor').textContent = `${Math.round(coords[0])}, ${Math.round(coords[1])} px`;
}

/**
 * Populate <datalist id="recentLabels"> for instant Kannada/English autocomplete.
 */
export function refreshAutocompleteList() {
  const list = $('recentLabels');
  if (!list) return;
  list.textContent = '';

  for (const label of getRecentLabels()) {
    const opt = document.createElement('option');
    opt.value = label;
    list.appendChild(opt);
  }
}

/**
 * Render filtered queue list.
 * @param {(index: number) => void} onJump
 */
export function renderQueue(onJump) {
  const container = $('queueList');
  const prevScroll = container.scrollTop;
  container.textContent = '';

  const filtered = getFilteredEntries();

  if (!state.files.length) {
    const empty = document.createElement('div');
    empty.className = 'queue-empty';
    empty.textContent = 'No images loaded yet.';
    container.appendChild(empty);
    return;
  }

  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'queue-empty';
    empty.textContent = 'No images match the filter.';
    container.appendChild(empty);
    return;
  }

  for (const { file, index } of filtered) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isDone = Boolean(state.done[file.name]);
    const polys = state.data[file.name] || [];
    const polyCount = polys.length;
    const blankCount = polys.filter(
      (p) => !p.illegibility && !String(p.transcription ?? '').trim()
    ).length;

    btn.className = 'queue-item';
    if (index === state.idx) btn.classList.add('is-current');
    if (isDone) btn.classList.add('is-done');
    if (polyCount > 0) btn.classList.add('has-polys');
    if (blankCount > 0) btn.classList.add('has-blank');
    btn.title = blankCount > 0 ? `${file.name} (${blankCount} unlabeled)` : file.name;

    const dot = document.createElement('span');
    dot.className = 'queue-dot';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'queue-name';
    nameSpan.textContent = file.name;

    const meta = document.createElement('span');
    meta.className = `queue-meta${blankCount > 0 ? ' is-warn' : ''}`;
    if (blankCount > 0) {
      meta.textContent = isDone ? `done · ${blankCount}!` : `${blankCount} blank`;
    } else {
      meta.textContent = isDone ? 'done' : polyCount ? `${polyCount}` : '';
    }

    btn.append(dot, nameSpan, meta);
    btn.addEventListener('click', () => onJump(index));
    container.appendChild(btn);
  }

  container.scrollTop = prevScroll;
}

/**
 * Sync visual selection ring on polygon cards without re-rendering inputs.
 */
function inputPlaceholderForLang() {
  return state.inputLang === 'kn'
    ? 'ಕನ್ನಡ (Nudi layout) · Alt+K for EN'
    : 'Enter English / text · Alt+K for ಕ';
}

export function syncInputLangAttributes() {
  const placeholder = inputPlaceholderForLang();
  const lang = state.inputLang === 'kn' ? 'kn' : 'en';
  document.querySelectorAll('#polyList .poly-input').forEach((el) => {
    el.lang = lang;
    el.placeholder = placeholder;
  });
}

export function markSelectedCard() {
  const cards = $('polyList').querySelectorAll('.poly-card');
  cards.forEach((card, i) => {
    card.classList.toggle('is-selected', i === state.selectedIndex);
    card.classList.toggle('is-editing', i === state.editingIndex);
  });
}

/**
 * Render polygon inspector cards for the active image.
 */
export function renderPolygonList(handlers) {
  const list = $('polyList');
  const polys = currentPolys();
  $('polyCountBadge').textContent = `${polys.length}`;
  list.textContent = '';

  if (!polys.length) {
    const empty = document.createElement('div');
    empty.className = 'inspector-empty';
    empty.textContent = state.img
      ? 'Drag a box over text, or click corner by corner and press Enter to close. Each polygon locks automatically so you can draw nearby text without disturbing it.'
      : 'Add images in bulk, drop a folder onto the canvas, or import an existing Label.txt to continue.';
    list.appendChild(empty);
    return;
  }

  polys.forEach((poly, i) => {
    const isEditing = i === state.editingIndex;
    const card = document.createElement('div');
    const syncCardState = () => {
      card.classList.toggle('is-illegible', poly.illegibility);
      card.classList.toggle('is-labeled', !poly.illegibility && Boolean(poly.transcription.trim()));
    };

    card.className = 'poly-card';
    syncCardState();
    card.classList.toggle('is-selected', i === state.selectedIndex);
    card.classList.toggle('is-editing', isEditing);

    const head = document.createElement('div');
    head.className = 'poly-card-head';

    const title = document.createElement('div');
    title.className = 'poly-card-title';
    const idxBadge = document.createElement('span');
    idxBadge.className = 'poly-index';
    idxBadge.textContent = `${i + 1}`;
    const ptsLabel = document.createElement('span');
    ptsLabel.className = 'poly-pts';
    ptsLabel.textContent = `${poly.points.length} pts`;
    const lockTag = document.createElement('span');
    lockTag.className = `lock-badge${isEditing ? ' is-editing' : ''}`;
    lockTag.textContent = isEditing ? 'Editing' : 'Locked';
    title.append(idxBadge, ptsLabel, lockTag);

    const actions = document.createElement('div');
    actions.className = 'poly-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = `btn btn--sm${isEditing ? ' btn--primary' : ''}`;
    editBtn.textContent = isEditing ? 'Lock' : 'Edit';
    editBtn.title = isEditing
      ? 'Lock this polygon again (Esc)'
      : 'Unlock this polygon to drag and rearrange its corners';
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onToggleEdit(i);
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn btn--sm btn--ghost btn--danger';
    delBtn.textContent = 'Delete';
    delBtn.title = 'Delete polygon';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onDelete(i);
    });

    actions.append(editBtn, delBtn);
    head.append(title, actions);

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'poly-input';
    input.setAttribute('list', 'recentLabels');
    input.lang = state.inputLang === 'kn' ? 'kn' : 'en';
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.placeholder = inputPlaceholderForLang();
    input.value = poly.transcription;
    input.disabled = poly.illegibility;

    const foot = document.createElement('div');
    foot.className = 'poly-card-foot';

    const label = document.createElement('label');
    label.className = 'check-label';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = poly.illegibility;
    const labelText = document.createElement('span');
    labelText.textContent = '### illegible';
    label.append(checkbox, labelText);

    const setIllegible = (checked) => {
      handlers.onBeforeStructural();
      poly.illegibility = checked;
      if (checked) {
        poly.old = poly.transcription;
        poly.transcription = '###';
      } else {
        poly.transcription = poly.old && poly.old !== '###' ? poly.old : '';
      }
      checkbox.checked = checked;
      input.value = poly.transcription;
      input.disabled = checked;
      syncCardState();
      handlers.onMutate();
    };

    foot.appendChild(label);

    input.addEventListener('focus', () => handlers.onSelect(i));
    input.addEventListener('input', () => {
      poly.transcription = input.value;
      poly.illegibility = input.value.trim() === '###';
      checkbox.checked = poly.illegibility;
      input.disabled = poly.illegibility;
      syncCardState();
      handlers.onMutate();
    });

    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.altKey && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        setIllegible(!poly.illegibility);
        if (!poly.illegibility) input.focus();
        return;
      }
      if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const targetIdx = findNextEnabledPolygonIndex(polys, i, e.shiftKey ? -1 : 1);
        if (targetIdx >= 0) {
          e.preventDefault();
          focusPolygonInput(targetIdx);
        }
        return;
      }
      if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        const nextIdx = findNextEnabledPolygonIndex(polys, i, 1);
        if (nextIdx >= 0) {
          focusPolygonInput(nextIdx);
        } else {
          input.blur();
        }
        return;
      }
      if (
        state.inputLang === 'kn' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !input.disabled &&
        e.key.length === 1
      ) {
        if (handleNudiKeydown(input, e.key)) {
          e.preventDefault();
        }
      }
    });

    checkbox.addEventListener('change', () => setIllegible(checkbox.checked));

    card.addEventListener('pointerenter', () => handlers.onHover?.(i));
    card.addEventListener('pointerleave', () => handlers.onHover?.(-1));
    card.addEventListener('click', () => handlers.onSelect(i));
    card.append(head, input, foot);
    list.appendChild(card);
  });
}

function findNextEnabledPolygonIndex(polys, startIndex, step) {
  for (let j = startIndex + step; j >= 0 && j < polys.length; j += step) {
    if (!polys[j]?.illegibility) return j;
  }
  return -1;
}

export function focusPolygonInput(index) {
  const card = $('polyList').children[index];
  const input = card?.querySelector('.poly-input');
  if (input && !input.disabled) {
    input.focus();
    input.scrollIntoView({ block: 'nearest' });
  }
}

export function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === 'dark' || theme === 'light') {
    root.dataset.theme = theme;
  } else {
    delete root.dataset.theme;
  }
}

export function getEffectiveTheme() {
  const explicit = document.documentElement.dataset.theme;
  if (explicit === 'dark' || explicit === 'light') return explicit;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
