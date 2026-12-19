import { invalidState, isElement } from '../dom.js';
import { ElementImage, elementImageRecord, imageRecordFor } from '../element-image.js';
import { drawMatrix, gridToCanvas } from '../geometry/matrix.js';
import { placeholderOf, queueOffscreenGeometry } from '../geometry/offscreen.js';
import { type CanvasState, nearestState } from '../host/canvas-state.js';
import { getState } from '../runtime.js';
import type { SnapshotRecord } from '../snapshot/record.js';
import { type Ctx2D, drawOptions, drawRecord, notSource, parseDrawArgs } from './draw.js';
import { gpuFail } from './webgpu.js';

export const NO_PAINT_RECORD = 'No cached paint record for element.';

/** Resolves the owning CanvasState for a drawable of `canvas`, throwing spec errors. */
export function drawableState(canvas: HTMLCanvasElement, element: Element, allowUnadopted = false): CanvasState {
  const state = nearestState(element);
  // Content not yet moved into a host (same task as insertion) have no snapshot yet.
  if (allowUnadopted && !state && canvas.contains(element)) throw invalidState(NO_PAINT_RECORD);
  if (!state || state.canvas !== canvas) {
    throw invalidState('The element can only be drawn into its nearest ancestor <canvas>.');
  }
  if (!state.isDrawable(element)) throw invalidState('The element does not have the drawable attribute.');
  return state;
}

/** Resolves the snapshot to draw, throwing the errors the spec requires. */
export function recordFor(canvas: unknown, source: unknown, legacy = false): SnapshotRecord {
  // An OffscreenCanvas stands for the canvas it was transferred from.
  if (source instanceof ElementImage) return imageRecordFor(source, canvasOf(canvas));
  if (!isElement(source)) throw notSource();
  // The legacy texElementImage2D also accepts a `layoutsubtree` canvas.
  if (!(canvas instanceof HTMLCanvasElement) || (canvas.content !== 'drawable' && !(legacy && canvas.hasAttribute('layoutsubtree')))) {
    throw invalidState('DrawElementImage requires the canvas to have the content=drawable attribute.');
  }
  return committed(drawableState(canvas, source, true), source);
}

/**
 * For the legacy `texElementImage2D`: as `recordFor`, but also accepts a
 * `layoutsubtree` canvas, and gives null while `source` waits for its first
 * snapshot.
 */
export function legacyRecordFor(canvas: unknown, source: unknown): SnapshotRecord | null {
  try {
    return recordFor(canvas, source, true);
  } catch (e) {
    if (e instanceof DOMException && e.message === NO_PAINT_RECORD) return null;
    throw e;
  }
}

/** The committed snapshot of `source`, a drawable of `state`. */
function committed(state: CanvasState, source: Element): SnapshotRecord {
  if (!state.isDrawable(source)) throw invalidState('The element does not have the drawable attribute.');
  const record = state.snapshots.get(source);
  if (!record) throw invalidState(NO_PAINT_RECORD);
  return record;
}

/** The HTMLCanvasElement a 2D or WebGL context draws to, on this thread. */
function canvasOf(canvas: unknown): HTMLCanvasElement | undefined {
  if (canvas instanceof HTMLCanvasElement) return canvas;
  return typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas ? placeholderOf(canvas) : undefined;
}

/** Unlike 2D and WebGL, WebGPU accepts an element of any drawable canvas. */
export function gpuRecordFor(_queue: unknown, source: unknown): SnapshotRecord {
  if (source instanceof ElementImage) return elementImageRecord(source);
  if (!isElement(source)) throw gpuFail("The provided value is not of type '(Element or ElementImage)'.");
  const state = nearestState(source);
  // Content not yet moved into a host (same task as insertion) have no snapshot yet.
  if (!state && source.closest('canvas')) {
    throw invalidState(NO_PAINT_RECORD);
  }
  if (!state) throw gpuFail('Only children of a <canvas content=drawable> can be drawn.');
  return committed(state, source);
}

export function drawElementImage(this: Ctx2D, source: unknown, ...args: unknown[]): void {
  const numbers = parseDrawArgs(args);
  const record = recordFor(this.canvas, source);
  drawRecord(this, record, numbers);
  if (!drawOptions(args).preserveElementGeometry) updateDrawGeometry(this, record, numbers);
}

/** Points the drawn element's geometry at where this draw put it. */
function updateDrawGeometry(ctx: Ctx2D, record: SnapshotRecord, numbers: number[]): void {
  const canvas = ctx.canvas;
  const target = canvasOf(canvas);
  const state = target && getState(target);
  const element = record.element;
  if (!state || !element || nearestState(element) !== state || !state.isDrawable(element)) return;
  const grid = drawMatrix(ctx.getTransform(), {
    args: numbers,
    cssWidth: record.cssWidth,
    cssHeight: record.cssHeight,
    defaultWidth: record.defaultWidth,
    defaultHeight: record.defaultHeight,
  });
  if (!grid) return;
  const scaleX = state.contentWidth > 0 ? canvas.width / state.contentWidth : 1;
  const scaleY = state.contentHeight > 0 ? canvas.height / state.contentHeight : 1;
  const transform = gridToCanvas(grid, state.contentLeft, state.contentTop, scaleX, scaleY);
  if (canvas instanceof HTMLCanvasElement) state.geometry.update(element, { transform });
  else queueOffscreenGeometry({ canvas: target!, element, update: { transform } });
}
