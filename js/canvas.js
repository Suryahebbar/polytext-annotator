/**
 * Canvas rendering and pointer/wheel interaction controller.
 *
 * Lock-by-default polygon workflow:
 *   - All polygons are locked after drawing/importing (state.editingIndex === -1).
 *   - Clicking/dragging near or inside locked polygons NEVER selects or disturbs them,
 *     so tightly spaced boxes on milestones can be drawn cleanly.
 *   - Only when the user clicks "Edit" on a specific polygon (state.editingIndex === i)
 *     are that polygon's corners unlocked for rearranging.
 */

import { COLORS, INTERACTION, VIEW_LIMITS, getPolygonColor } from './config.js?v=8';
import {
  imgToScreen,
  isNearPoint,
  midpoint,
  pointInPolygon,
  polygonAnchor,
  polygonArea,
  rectFromCorners,
  screenToImg,
} from './geometry.js?v=8';
import {
  currentPolys,
  markDataChanged,
  pushUndoSnapshot,
  saveState,
  state,
} from './state.js?v=8';

const SCROLL_MIN_THUMB = 28;
const SCROLL_OVERSCROLL_CAP = 120;
const SCROLL_OVERSCROLL_RATIO = 0.25;

export class AnnotatorCanvas {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{
   *   onAddPolygon: (points: number[][]) => void,
   *   onChange: () => void,
   *   onCursorMove: (coords: number[] | null) => void,
   *   onZoomChange: (scale: number) => void,
   *   onNotify: (msg: string, variant?: string) => void,
   * }} callbacks
   * @param {{
   *   hTrack?: HTMLElement | null,
   *   hThumb?: HTMLElement | null,
   *   vTrack?: HTMLElement | null,
   *   vThumb?: HTMLElement | null,
   * }} [scrollbars]
   */
  constructor(canvas, callbacks, scrollbars = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.cb = callbacks;
    this.scrollbars = scrollbars;
    this.rafId = null;

    this._observeResize();
    this._bindEvents();
    this._bindScrollbarEvents();
  }

  _observeResize() {
    this.resizeObserver = new ResizeObserver(() => {
      const dpr = window.devicePixelRatio || 1;
      const w = this.canvas.clientWidth;
      const h = this.canvas.clientHeight;
      if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
        this.canvas.width = Math.round(w * dpr);
        this.canvas.height = Math.round(h * dpr);
      }
      this.render();
    });
    this.resizeObserver.observe(this.canvas);
  }

  _pointerPos(e) {
    const r = this.canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  fit() {
    if (!state.img) {
      this.render();
      this.cb.onZoomChange(1);
      return;
    }
    const w = this.canvas.clientWidth || 1;
    const h = this.canvas.clientHeight || 1;
    const s = Math.min(w / state.img.width, h / state.img.height) * VIEW_LIMITS.fitPadding;
    state.view = {
      s,
      x: (w - state.img.width * s) / 2,
      y: (h - state.img.height * s) / 2,
    };
    this.cb.onZoomChange(state.view.s);
    this.render();
  }

  zoomAt(factor, centerScreen = null) {
    if (!state.img) return;
    const [cx, cy] = centerScreen || [this.canvas.clientWidth / 2, this.canvas.clientHeight / 2];
    const nextScale = Math.max(
      VIEW_LIMITS.minScale,
      Math.min(VIEW_LIMITS.maxScale, state.view.s * factor)
    );
    const ratio = nextScale / state.view.s;
    state.view = {
      s: nextScale,
      x: cx - (cx - state.view.x) * ratio,
      y: cy - (cy - state.view.y) * ratio,
    };
    this.cb.onZoomChange(state.view.s);
    this.render();
  }

  panBy(dx, dy) {
    if (!state.img || (!dx && !dy)) return;
    state.view.x += dx;
    state.view.y += dy;
    this.scheduleRender();
  }

  refreshCursor() {
    this._updateCursor(state.mouseScreen);
  }

  refreshHoverAndCursor() {
    if (!state.img || !state.mouseScreen) {
      if (state.hoveredIndex !== -1) {
        state.hoveredIndex = -1;
        this.scheduleRender();
      }
      this._updateCursor(state.mouseScreen);
      return;
    }

    const canSelect =
      state.ctrlHeld &&
      !state.drag &&
      !state.draft.length &&
      state.editingIndex < 0 &&
      !state.spaceHeld &&
      !state.panMode;

    const nextHover = canSelect ? this._hitTestPolygon(state.mouseScreen) : -1;
    if (nextHover !== state.hoveredIndex) {
      state.hoveredIndex = nextHover;
      this.scheduleRender();
    }
    this._updateCursor(state.mouseScreen);
  }

  _hitTestPolygon(screenPt) {
    if (!state.img || !screenPt) return -1;
    const imgPt = [
      (screenPt[0] - state.view.x) / state.view.s,
      (screenPt[1] - state.view.y) / state.view.s,
    ];
    const polys = currentPolys();
    let bestIdx = -1;
    let bestArea = Infinity;
    for (let i = 0; i < polys.length; i++) {
      const pts = polys[i]?.points;
      if (!pts || pts.length < 3) continue;
      if (pointInPolygon(imgPt, pts)) {
        const area = polygonArea(pts);
        if (area < bestArea) {
          bestArea = area;
          bestIdx = i;
        }
      }
    }
    return bestIdx;
  }

  _axisScrollMetrics(axis) {
    const isX = axis === 'x';
    const vw = (isX ? this.canvas.clientWidth : this.canvas.clientHeight) || 1;
    const iw = (isX ? state.img.width : state.img.height) * state.view.s;
    const viewOffset = isX ? state.view.x : state.view.y;
    const scrollPos = -viewOffset;
    const overflow = iw > vw - 2 || viewOffset < -1 || viewOffset + iw > vw + 1;
    const pad = Math.min(vw * SCROLL_OVERSCROLL_RATIO, SCROLL_OVERSCROLL_CAP);
    const minPos = Math.min(-pad, scrollPos);
    const maxPos = Math.max(iw + pad, scrollPos + vw);
    const contentSpan = maxPos - minPos;
    const scrollable = Math.max(1, contentSpan - vw);
    const fraction = Math.max(0, Math.min(1, (scrollPos - minPos) / scrollable));
    const thumbRatio = Math.min(1, vw / contentSpan);
    return { overflow, minPos, scrollable, fraction, thumbRatio };
  }

  _updateScrollbars() {
    const { hTrack, hThumb, vTrack, vThumb } = this.scrollbars;
    if (!state.img) {
      if (hTrack) hTrack.hidden = true;
      if (vTrack) vTrack.hidden = true;
      return;
    }

    if (hTrack && hThumb) {
      const m = this._axisScrollMetrics('x');
      hTrack.hidden = !m.overflow;
      if (m.overflow) {
        const trackLen = hTrack.clientWidth;
        if (trackLen > 0) {
          const inner = Math.max(0, trackLen - 4);
          const thumbLen = Math.max(SCROLL_MIN_THUMB, Math.min(inner, Math.round(inner * m.thumbRatio)));
          const maxOffset = Math.max(0, inner - thumbLen);
          const offset = Math.round(m.fraction * maxOffset);
          hThumb.style.width = `${thumbLen}px`;
          hThumb.style.transform = `translateX(${offset}px)`;
        }
      }
    }

    if (vTrack && vThumb) {
      const m = this._axisScrollMetrics('y');
      vTrack.hidden = !m.overflow;
      if (m.overflow) {
        const trackLen = vTrack.clientHeight;
        if (trackLen > 0) {
          const inner = Math.max(0, trackLen - 4);
          const thumbLen = Math.max(SCROLL_MIN_THUMB, Math.min(inner, Math.round(inner * m.thumbRatio)));
          const maxOffset = Math.max(0, inner - thumbLen);
          const offset = Math.round(m.fraction * maxOffset);
          vThumb.style.height = `${thumbLen}px`;
          vThumb.style.transform = `translateY(${offset}px)`;
        }
      }
    }
  }

  _bindScrollbarEvents() {
    const setupAxis = (axis, track, thumb) => {
      if (!track || !thumb) return;
      const isX = axis === 'x';

      let drag = null;

      track.addEventListener('pointerdown', (e) => {
        if (!state.img || e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }

        const metrics = this._axisScrollMetrics(axis);
        const rect = track.getBoundingClientRect();
        const trackLen = (isX ? rect.width : rect.height) - 4;
        const thumbLen = Math.max(
          SCROLL_MIN_THUMB,
          Math.min(Math.max(0, trackLen), Math.round(trackLen * metrics.thumbRatio))
        );
        const maxOffset = Math.max(1, trackLen - thumbLen);
        const pointer = isX ? e.clientX : e.clientY;
        const trackStart = isX ? rect.left : rect.top;

        let startOffset = metrics.fraction * maxOffset;
        if (e.target !== thumb) {
          const local = pointer - trackStart - 2 - thumbLen / 2;
          startOffset = Math.max(0, Math.min(maxOffset, local));
          const nextPos = metrics.minPos + (startOffset / maxOffset) * metrics.scrollable;
          if (isX) state.view.x = -nextPos;
          else state.view.y = -nextPos;
          this.scheduleRender();
        }

        drag = {
          pointerId: e.pointerId,
          startPointer: pointer,
          startOffset,
          maxOffset,
          minPos: metrics.minPos,
          scrollable: metrics.scrollable,
        };
        thumb.classList.add('is-dragging');
        track.setPointerCapture(e.pointerId);
      });

      track.addEventListener('pointermove', (e) => {
        if (!drag || !state.img) return;
        const pointer = isX ? e.clientX : e.clientY;
        const nextOffset = Math.max(
          0,
          Math.min(drag.maxOffset, drag.startOffset + (pointer - drag.startPointer))
        );
        const nextPos = drag.minPos + (nextOffset / drag.maxOffset) * drag.scrollable;
        if (isX) state.view.x = -nextPos;
        else state.view.y = -nextPos;
        this.scheduleRender();
      });

      const endDrag = () => {
        if (!drag) return;
        drag = null;
        thumb.classList.remove('is-dragging');
      };

      track.addEventListener('pointerup', endDrag);
      track.addEventListener('pointercancel', endDrag);
    };

    setupAxis('x', this.scrollbars.hTrack, this.scrollbars.hThumb);
    setupAxis('y', this.scrollbars.vTrack, this.scrollbars.vThumb);
  }

  closeDraft() {
    if (state.draft.length < INTERACTION.minPolygonPoints) {
      this.cb.onNotify(
        `A polygon needs at least ${INTERACTION.minPolygonPoints} points.`,
        'warn'
      );
      return false;
    }
    const pts = state.draft;
    state.draft = [];
    this.cb.onAddPolygon(pts);
    return true;
  }

  scheduleRender() {
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.render();
    });
  }

  render() {
    const ctx = this.ctx;
    const dpr = window.devicePixelRatio || 1;
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    if (!state.img) {
      this._updateScrollbars();
      return;
    }

    // Subtle drop shadow behind image frame
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.22)';
    ctx.shadowBlur = 18;
    ctx.shadowOffsetY = 4;
    ctx.drawImage(
      state.img,
      state.view.x,
      state.view.y,
      state.img.width * state.view.s,
      state.img.height * state.view.s
    );
    ctx.restore();

    const polys = currentPolys();
    // Draw locked polygons first, hovered polygon above them, editing polygon on top
    polys.forEach((poly, i) => {
      if (i !== state.editingIndex && i !== state.hoveredIndex) {
        this._drawPolygon(ctx, poly, i);
      }
    });
    if (
      state.hoveredIndex >= 0 &&
      state.hoveredIndex !== state.editingIndex &&
      polys[state.hoveredIndex]
    ) {
      this._drawPolygon(ctx, polys[state.hoveredIndex], state.hoveredIndex);
    }
    if (state.editingIndex >= 0 && polys[state.editingIndex]) {
      this._drawPolygon(ctx, polys[state.editingIndex], state.editingIndex);
    }

    // Active drag rectangle (only possible when all polygons are locked)
    if (state.drag?.type === 'box' && state.drag.moved) {
      const boxPts = rectFromCorners(state.drag.from, state.drag.to);
      this._tracePath(ctx, boxPts, true);
      ctx.fillStyle = `${COLORS.draft}24`;
      ctx.fill();
      ctx.strokeStyle = COLORS.draft;
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Active draft polygon
    if (state.draft.length) {
      this._tracePath(ctx, state.draft, false);
      if (state.mouseScreen) {
        ctx.lineTo(state.mouseScreen[0], state.mouseScreen[1]);
      }
      ctx.strokeStyle = COLORS.draft;
      ctx.lineWidth = 2;
      ctx.stroke();

      state.draft.forEach((pt, i) => {
        const isFirst = i === 0;
        const canClose = isFirst && state.draft.length >= INTERACTION.minPolygonPoints;
        this._drawVertex(
          ctx,
          pt,
          COLORS.draft,
          canClose ? 7.5 : isFirst ? 5.5 : 4,
          canClose
        );
      });
    }

    this._updateScrollbars();
  }

  _drawPolygon(ctx, poly, index) {
    const isEditing = index === state.editingIndex;
    const isSelected = index === state.selectedIndex;
    const isHovered = index === state.hoveredIndex && !isEditing;
    const col = getPolygonColor(poly, isSelected || isHovered, isEditing);

    ctx.save();
    this._tracePath(ctx, poly.points, true);
    ctx.fillStyle = col + (isEditing ? '38' : isHovered ? '36' : isSelected ? '2e' : '1c');
    ctx.fill();
    ctx.strokeStyle = col;
    ctx.lineWidth = isEditing ? 2.8 : isHovered ? 3.2 : isSelected ? 2.3 : 1.7;
    if (isEditing) {
      ctx.setLineDash([7, 4]);
    }
    ctx.stroke();
    ctx.restore();

    // Only the unlocked polygon shows draggable corner handles and edge '+' midpoints
    if (isEditing) {
      // Midpoint handles to add a new corner on any edge
      for (let i = 0; i < poly.points.length; i++) {
        const a = poly.points[i];
        const b = poly.points[(i + 1) % poly.points.length];
        this._drawMidpointHandle(ctx, midpoint(a, b), col);
      }
      poly.points.forEach((pt) => this._drawVertex(ctx, pt, col, 6.5, true));
    } else {
      poly.points.forEach((pt) =>
        this._drawVertex(ctx, pt, col, isHovered ? 4 : isSelected ? 3 : 2, isHovered)
      );
    }

    // Compact index badge + optional transcription label
    const [sx, sy] = imgToScreen(polygonAnchor(poly.points), state.view);
    const prefix = isEditing ? `Edit ${index + 1}` : `${index + 1}`;
    const labelText =
      state.showLabels && poly.transcription.trim()
        ? `${prefix} · ${poly.transcription.trim()}`
        : prefix;

    ctx.font = '600 11.5px "Noto Sans Kannada", system-ui, sans-serif';
    const maxW = 220;
    const measured = Math.min(maxW, Math.ceil(ctx.measureText(labelText).width));
    const pillW = measured + 11;
    const pillH = 19;
    const bx = sx;
    const by = sy - pillH - 3 < 4 ? sy + 3 : sy - pillH - 3;

    ctx.fillStyle = isEditing || isSelected || isHovered ? COLORS.editing : 'rgba(17, 24, 39, 0.84)';
    this._roundRect(ctx, bx, by, pillW, pillH, 4);
    ctx.fill();

    ctx.save();
    ctx.beginPath();
    ctx.rect(bx + 5.5, by, measured, pillH);
    ctx.clip();
    ctx.fillStyle = isEditing || isSelected || isHovered ? '#1a1812' : '#f9fafb';
    ctx.textBaseline = 'middle';
    ctx.fillText(labelText, bx + 5.5, by + pillH / 2 + 0.5);
    ctx.restore();
  }

  _drawMidpointHandle(ctx, pt, color) {
    const [sx, sy] = imgToScreen(pt, state.view);
    ctx.save();
    ctx.beginPath();
    ctx.arc(sx, sy, 5, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(17, 24, 39, 0.88)';
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.stroke();

    // Small '+' glyph
    ctx.beginPath();
    ctx.moveTo(sx - 2.4, sy);
    ctx.lineTo(sx + 2.4, sy);
    ctx.moveTo(sx, sy - 2.4);
    ctx.lineTo(sx, sy + 2.4);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.3;
    ctx.stroke();
    ctx.restore();
  }

  _tracePath(ctx, points, close) {
    ctx.beginPath();
    points.forEach((pt, i) => {
      const [sx, sy] = imgToScreen(pt, state.view);
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    });
    if (close) ctx.closePath();
  }

  _drawVertex(ctx, pt, color, radius, emphasized = false) {
    const [sx, sy] = imgToScreen(pt, state.view);
    ctx.beginPath();
    ctx.arc(sx, sy, radius, 0, Math.PI * 2);
    ctx.fillStyle = emphasized ? '#ffffff' : color;
    ctx.fill();
    ctx.strokeStyle = emphasized ? color : '#0f172a';
    ctx.lineWidth = emphasized ? 2.2 : 1;
    ctx.stroke();
  }

  _roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  _updateCursor(screenPt) {
    if (state.spaceHeld || state.panMode || state.drag?.type === 'pan') {
      this.canvas.style.cursor = state.drag?.type === 'pan' ? 'grabbing' : 'grab';
      return;
    }
    if (!state.img || !screenPt || state.draft.length) {
      this.canvas.style.cursor = 'crosshair';
      return;
    }
    // Only show move/copy cursor on vertices/midpoints of the UNLOCKED polygon
    if (state.editingIndex >= 0) {
      const editPoly = currentPolys()[state.editingIndex];
      if (editPoly) {
        if (
          editPoly.points.some((pt) =>
            isNearPoint(pt, screenPt, state.view, INTERACTION.vertexHitRadius)
          )
        ) {
          this.canvas.style.cursor = state.drag?.type === 'vertex' ? 'grabbing' : 'move';
          return;
        }
        for (let i = 0; i < editPoly.points.length; i++) {
          const mid = midpoint(
            editPoly.points[i],
            editPoly.points[(i + 1) % editPoly.points.length]
          );
          if (isNearPoint(mid, screenPt, state.view, INTERACTION.midpointHitRadius)) {
            this.canvas.style.cursor = 'copy';
            return;
          }
        }
      }
      this.canvas.style.cursor = 'default';
      return;
    }
    // Ctrl held -> pointer/select mode (pointer over a polygon, default over empty canvas)
    if (state.ctrlHeld && state.editingIndex < 0) {
      this.canvas.style.cursor = this._hitTestPolygon(screenPt) >= 0 ? 'pointer' : 'default';
      return;
    }
    // All polygons are locked -> always ready to draw cleanly
    this.canvas.style.cursor = 'crosshair';
  }

  _bindEvents() {
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    this.canvas.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      if (!state.img) return;

      this.canvas.setPointerCapture(e.pointerId);
      const m = this._pointerPos(e);
      state.ctrlHeld = Boolean(e.ctrlKey || e.metaKey);

      // In EDIT MODE, right-clicking a corner removes it (if > 4 corners remain)
      if (e.button === 2 && state.editingIndex >= 0) {
        const editPoly = currentPolys()[state.editingIndex];
        if (editPoly) {
          const v = editPoly.points.findIndex((pt) =>
            isNearPoint(pt, m, state.view, INTERACTION.vertexHitRadius)
          );
          if (v >= 0) {
            if (editPoly.points.length <= INTERACTION.minPolygonPoints) {
              this.cb.onNotify(
                `A polygon must keep at least ${INTERACTION.minPolygonPoints} corners.`,
                'warn'
              );
              return;
            }
            pushUndoSnapshot();
            editPoly.points.splice(v, 1);
            markDataChanged();
            saveState((msg, type) => this.cb.onNotify(msg, type));
            this.cb.onChange();
            this.cb.onNotify(
              `Removed corner (${editPoly.points.length} corners left). Ctrl+Z to undo.`,
              'info'
            );
            return;
          }
        }
      }

      // Pan with right button, middle button, Space + drag, or Pan mode
      if (e.button === 2 || e.button === 1 || state.spaceHeld || state.panMode) {
        state.drag = { type: 'pan', last: m };
        this._updateCursor(m);
        return;
      }
      if (e.button !== 0) return;

      // EDIT MODE: Only the unlocked polygon's vertices/midpoints can be interacted with.
      // Locked polygons are completely ignored and cannot be disturbed.
      if (state.editingIndex >= 0) {
        const editPoly = currentPolys()[state.editingIndex];
        if (editPoly) {
          // 1. Existing corner drag
          const v = editPoly.points.findIndex((pt) =>
            isNearPoint(pt, m, state.view, INTERACTION.vertexHitRadius)
          );
          if (v >= 0) {
            state.drag = {
              type: 'vertex',
              poly: editPoly,
              vertexIdx: v,
              snapshotted: false,
            };
            this._updateCursor(m);
            return;
          }
          // 2. Edge midpoint '+' click inserts a new corner and drags it immediately
          for (let i = 0; i < editPoly.points.length; i++) {
            const mid = midpoint(
              editPoly.points[i],
              editPoly.points[(i + 1) % editPoly.points.length]
            );
            if (isNearPoint(mid, m, state.view, INTERACTION.midpointHitRadius)) {
              pushUndoSnapshot();
              const insertIdx = i + 1;
              editPoly.points.splice(insertIdx, 0, mid);
              markDataChanged();
              state.drag = {
                type: 'vertex',
                poly: editPoly,
                vertexIdx: insertIdx,
                snapshotted: true,
              };
              this.cb.onChange();
              this._updateCursor(m);
              return;
            }
          }
        }
        this.cb.onNotify(
          `Editing polygon #${state.editingIndex + 1} — drag corners, click edge + to add, right-click corner to remove.`,
          'info'
        );
        return;
      }

      // CTRL + CLICK: Select polygon under cursor and focus its text field
      if (state.ctrlHeld && state.editingIndex < 0 && !state.draft.length) {
        const hitIdx = this._hitTestPolygon(m);
        if (hitIdx >= 0) {
          state.hoveredIndex = hitIdx;
          this.cb.onSelectPolygon?.(hitIdx, { focusInput: true });
        }
        return;
      }

      // LOCKED DRAW MODE (default):
      // Never grab, move, or select existing polygons! Always draw a new shape cleanly.
      if (!state.draft.length) {
        const startImg = screenToImg(m[0], m[1], state.view, state.img);
        state.drag = {
          type: 'box',
          startScreen: m,
          from: startImg,
          to: startImg,
          moved: false,
        };
        return;
      }

      // Currently drawing a multi-point polygon draft: click first vertex to close
      if (
        state.draft.length >= INTERACTION.minPolygonPoints &&
        isNearPoint(state.draft[0], m, state.view, INTERACTION.draftCloseRadius)
      ) {
        this.closeDraft();
        return;
      }

      const lastPt = state.draft.at(-1);
      if (!lastPt || !isNearPoint(lastPt, m, state.view, INTERACTION.draftMinSpacing)) {
        state.draft.push(screenToImg(m[0], m[1], state.view, state.img));
      }
      this.scheduleRender();
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!state.img) return;
      const m = this._pointerPos(e);
      state.ctrlHeld = Boolean(e.ctrlKey || e.metaKey);
      state.mouseScreen = m;
      state.mouseImg = screenToImg(m[0], m[1], state.view, state.img);
      this.cb.onCursorMove(state.mouseImg);

      if (state.drag?.type === 'pan') {
        state.view.x += m[0] - state.drag.last[0];
        state.view.y += m[1] - state.drag.last[1];
        state.drag.last = m;
      } else if (state.drag?.type === 'box') {
        state.drag.to = state.mouseImg;
        if (
          !state.drag.moved &&
          Math.hypot(m[0] - state.drag.startScreen[0], m[1] - state.drag.startScreen[1]) >
            INTERACTION.dragBoxThreshold
        ) {
          state.drag.moved = true;
        }
      } else if (state.drag?.type === 'vertex') {
        if (!state.drag.snapshotted) {
          pushUndoSnapshot();
          state.drag.snapshotted = true;
        }
        state.drag.poly.points[state.drag.vertexIdx] = state.mouseImg;
      } else if (
        state.ctrlHeld &&
        !state.draft.length &&
        state.editingIndex < 0 &&
        !state.spaceHeld &&
        !state.panMode
      ) {
        state.hoveredIndex = this._hitTestPolygon(m);
      } else if (state.hoveredIndex >= 0) {
        state.hoveredIndex = -1;
      }

      this._updateCursor(m);
      this.scheduleRender();
    });

    this.canvas.addEventListener('pointerleave', () => {
      state.mouseScreen = null;
      state.mouseImg = null;
      state.hoveredIndex = -1;
      this.cb.onCursorMove(null);
      this.scheduleRender();
    });

    const endPointer = () => {
      const drag = state.drag;
      state.drag = null;
      if (!drag) return;

      if (drag.type === 'box') {
        if (!drag.moved) {
          state.draft.push(drag.from);
          this.scheduleRender();
        } else if (
          Math.abs(drag.to[0] - drag.from[0]) > INTERACTION.minBoxSize &&
          Math.abs(drag.to[1] - drag.from[1]) > INTERACTION.minBoxSize
        ) {
          this.cb.onAddPolygon(rectFromCorners(drag.from, drag.to));
        } else {
          this.scheduleRender();
        }
      } else if (drag.type === 'vertex' && drag.snapshotted) {
        markDataChanged();
        saveState((msg, type) => this.cb.onNotify(msg, type));
        this.cb.onChange();
      }
      this._updateCursor(state.mouseScreen);
    };

    this.canvas.addEventListener('pointerup', endPointer);
    this.canvas.addEventListener('pointercancel', () => {
      state.drag = null;
      this.scheduleRender();
    });

    this.canvas.addEventListener('dblclick', () => {
      if (state.draft.length) this.closeDraft();
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        if (!state.img) return;
        const unit = e.deltaMode === 1 ? 28 : e.deltaMode === 2 ? 400 : 1;
        const dx = e.deltaX * unit;
        const dy = e.deltaY * unit;

        if (!e.ctrlKey && !e.metaKey) {
          if (state.panMode) {
            if (e.shiftKey && dx === 0) {
              this.panBy(-dy, 0);
            } else {
              this.panBy(-dx, -dy);
            }
            return;
          }
          if (e.shiftKey) {
            this.panBy(-(dx || dy), 0);
            return;
          }
          if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 0) {
            this.panBy(-dx, -dy);
            return;
          }
        }

        const m = this._pointerPos(e);
        const factor = Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0015));
        this.zoomAt(factor, m);
      },
      { passive: false }
    );
  }
}
