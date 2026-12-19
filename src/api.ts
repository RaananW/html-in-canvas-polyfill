import { drawableState, drawElementImage, gpuRecordFor, legacyRecordFor, NO_PAINT_RECORD, recordFor } from './contexts/2d.js';
import { notSource } from './contexts/draw.js';
import { texElementImage2DWith, texElementSubImage2DWith } from './contexts/webgl.js';
import { drawElementImageToTextureWith } from './contexts/webgpu.js';
import { define, method, restoreAll } from './define.js';
import { elementBoxSize, HOST_ATTR, invalidState, isElement } from './dom.js';
import { applyExtensions, pauseExtensions } from './extensions.js';
import { createElementImage, ElementImage, elementImageRecord, imageRecordFor } from './element-image.js';
import { linkPlaceholder, placeholderOf, queueOffscreenGeometry } from './geometry/offscreen.js';
import { flushGeometry, type Geometry, geometryOf, type GeometryUpdate } from './geometry/state.js';
import { autoCanvasOf, type CanvasState, nearestState } from './host/canvas-state.js';
import { CanvasPaintEvent, ElementGeometryUpdateEvent } from './paint/event.js';
import { getState, OBSERVE, observeRoot, syncCanvas } from './runtime.js';
import type { SnapshotRecord } from './snapshot/record.js';

/** An `on<type>` IDL event handler attribute. */
function eventHandler(target: object, type: string): void {
  const handlers = new WeakMap<EventTarget, { fn: unknown; listener: EventListener }>();
  define(target, `on${type}`, {
    get(this: EventTarget) {
      return handlers.get(this)?.fn ?? null;
    },
    set(this: EventTarget, value: unknown) {
      const previous = handlers.get(this);
      if (previous) this.removeEventListener(type, previous.listener);
      handlers.delete(this);
      if (typeof value !== 'function') return;
      const listener = (event: Event) => {
        const result = (value as (e: Event) => unknown).call(this, event);
        if (result === false) event.preventDefault();
      };
      handlers.set(this, { fn: value, listener });
      this.addEventListener(type, listener);
    },
  });
}

/** The default draw size of a snapshot, in canvas grid pixels. */
const defaultSize = (record: SnapshotRecord) => ({ width: record.defaultWidth, height: record.defaultHeight });

function sourceElement(source: unknown): Element {
  const element = source instanceof ElementImage ? elementImageRecord(source).element : source;
  if (!isElement(element)) throw notSource();
  return element;
}

/** Resolves an updateElementGeometry/clearElementGeometry target, with the draw errors. */
function geometryTarget(canvas: HTMLCanvasElement, source: unknown): { state: CanvasState; element: Element } {
  const element = sourceElement(source);
  if (canvas.content !== 'drawable') {
    throw invalidState('Element geometry requires the canvas to have the content=drawable attribute.');
  }
  // Content inserted in this task has not been moved into the host yet.
  if (canvas.contains(element)) {
    syncCanvas(canvas);
    getState(canvas)?.adoptChildren();
  }
  return { state: drawableState(canvas, element), element };
}

function geometryOptions(options: unknown): GeometryUpdate {
  if (options === undefined || options === null) return {};
  if (typeof options !== 'object' && typeof options !== 'function') {
    throw notSource('UpdateElementGeometryOptions');
  }
  const o = options as { canvasTransform?: DOMMatrixInit; canvasClip?: DOMRectInit; preserveHitTestOrder?: unknown };
  const update: GeometryUpdate = { preserveHitTestOrder: Boolean(o.preserveHitTestOrder) };
  if (o.canvasTransform !== undefined) update.transform = DOMMatrix.fromMatrix(o.canvasTransform);
  if (o.canvasClip !== undefined) update.clip = DOMRect.fromRect(o.canvasClip);
  return update;
}

/** Wraps a method so pending geometry is applied before it reads layout. */
function flushBefore(target: object, name: string): void {
  const original = (target as Record<string, unknown>)[name];
  if (typeof original !== 'function' || !Object.prototype.hasOwnProperty.call(target, name)) return;
  method(target, name, function (this: unknown, ...args: never[]) {
    flushGeometry();
    return (original as (...a: never[]) => unknown).apply(this, args);
  });
}

export function patch(): void {
  const canvasProto = HTMLCanvasElement.prototype;
  define(canvasProto, 'content', {
    get(this: HTMLCanvasElement) {
      return this.getAttribute('content')?.toLowerCase() === 'drawable' ? 'drawable' : 'fallback';
    },
    set(this: HTMLCanvasElement, value: unknown) {
      this.setAttribute('content', String(value));
      syncCanvas(this);
    },
  });
  define(canvasProto, 'layoutSubtree', {
    get(this: HTMLCanvasElement) {
      return this.hasAttribute('layoutsubtree');
    },
    set(this: HTMLCanvasElement, value: unknown) {
      this.toggleAttribute('layoutsubtree', Boolean(value));
      syncCanvas(this);
    },
  });
  eventHandler(canvasProto, 'paint');
  eventHandler(canvasProto, 'elementgeometryupdate');
  method(canvasProto, 'requestPaint', function (this: HTMLCanvasElement) {
    getState(this)?.requestPaint();
  });
  method(canvasProto, 'captureElementImage', function (this: HTMLCanvasElement, element: Element) {
    if (element instanceof ElementImage) throw notSource('Element');
    return createElementImage(recordFor(this, element), this);
  });
  method(canvasProto, 'getElementImageDefaultSize', function (this: HTMLCanvasElement, source: unknown) {
    if (source instanceof ElementImage) return defaultSize(imageRecordFor(source, this));
    if (!isElement(source)) throw notSource();
    const state = nearestState(source);
    // Content not yet moved into a host (same task as insertion) has no snapshot yet.
    if (!state && this.contains(source)) throw invalidState(NO_PAINT_RECORD);
    if (!state || state.canvas !== this) {
      throw invalidState('The element is not a descendant of this <canvas>.');
    }
    // As natively, a drawable has no default size before its first paint.
    if (state.isDrawable(source) && !state.snapshots.has(source)) throw invalidState(NO_PAINT_RECORD);
    const { scaleX, scaleY } = state.measure();
    const { width, height } = elementBoxSize(source);
    return { width: width * scaleX, height: height * scaleY };
  });
  for (const clear of [false, true]) {
    method(canvasProto, clear ? 'clearElementGeometry' : 'updateElementGeometry', function (this: HTMLCanvasElement, source: unknown, options?: unknown) {
      const update = clear ? null : geometryOptions(options);
      const { state, element } = geometryTarget(this, source);
      if (update) state.geometry.update(element, update);
      else state.geometry.clear(element);
    });
  }
  method(canvasProto, 'getElementTransform', function (this: HTMLCanvasElement, element: unknown) {
    if (!isElement(element)) throw notSource('Element');
    const state = nearestState(element);
    return state && state.canvas === this ? state.geometry.transformOf(element) : new DOMMatrix();
  });
  const transfer = canvasProto.transferControlToOffscreen;
  if (typeof transfer === 'function') {
    method(canvasProto, 'transferControlToOffscreen', function (this: HTMLCanvasElement) {
      const offscreen = transfer.call(this);
      linkPlaceholder(offscreen, this);
      return offscreen;
    });
  }

  method(CanvasRenderingContext2D.prototype, 'drawElementImage', drawElementImage);
  if (!('drawElement' in CanvasRenderingContext2D.prototype)) {
    method(CanvasRenderingContext2D.prototype, 'drawElement', drawElementImage);
  }
  if (typeof OffscreenCanvasRenderingContext2D !== 'undefined') {
    method(OffscreenCanvasRenderingContext2D.prototype, 'drawElementImage', drawElementImage);
  }
  const texElementSubImage2D = texElementSubImage2DWith(recordFor);
  const texElementImage2D = texElementImage2DWith(legacyRecordFor);
  for (const gl of [globalThis.WebGLRenderingContext, globalThis.WebGL2RenderingContext]) {
    if (!gl) continue;
    method(gl.prototype, 'texElementSubImage2D', texElementSubImage2D);
    method(gl.prototype, 'texElementImage2D', texElementImage2D);
  }
  if (typeof GPUQueue !== 'undefined') {
    method(GPUQueue.prototype, 'drawElementImageToTexture', drawElementImageToTextureWith(gpuRecordFor));
  }
  // Features imported from their own entry points (./messaging).
  applyExtensions();
  if (typeof OffscreenCanvas !== 'undefined') {
    method(OffscreenCanvas.prototype, 'getElementImageDefaultSize', function (this: OffscreenCanvas, source: unknown) {
      if (!(source instanceof ElementImage)) throw notSource('ElementImage');
      return defaultSize(imageRecordFor(source, placeholderOf(this), 'The ElementImage was captured from a different canvas.'));
    });
    // Without a placeholder canvas on this thread there is nothing to update.
    for (const clear of [false, true]) {
      method(OffscreenCanvas.prototype, clear ? 'clearElementGeometry' : 'updateElementGeometry', function (this: OffscreenCanvas, source: unknown, options: unknown = undefined) {
        const update = clear ? null : geometryOptions(options);
        const element = sourceElement(source);
        const canvas = placeholderOf(this);
        if (canvas) queueOffscreenGeometry({ canvas, element, update });
      });
    }
  }

  const g = globalThis as Record<string, unknown>;
  for (const [name, value] of Object.entries({ ElementImage, CanvasPaintEvent, ElementGeometryUpdateEvent })) {
    if (!(name in g)) define(g, name, { value, writable: true, enumerable: false });
  }

  // Geometry is applied in a microtask; synchronous hit tests and box reads see it too.
  for (const name of ['elementFromPoint', 'elementsFromPoint', 'caretPositionFromPoint', 'caretRangeFromPoint']) {
    flushBefore(Document.prototype, name);
    if (typeof ShadowRoot !== 'undefined') flushBefore(ShadowRoot.prototype, name);
  }
  flushBefore(Element.prototype, 'getBoundingClientRect');
  flushBefore(Element.prototype, 'getClientRects');

  // Natively, element geometry leaves computed styles alone; the overlay rule must too.
  const getStyle = globalThis.getComputedStyle;
  method(globalThis, 'getComputedStyle', function (element: Element, pseudo?: string | null) {
    const style = getStyle(element, pseudo);
    const geometry = pseudo || !isElement(element) ? undefined : geometryOf(element);
    if (!geometry) return style;
    return new Proxy(style, {
      get(target, key) {
        if (key === 'getPropertyValue') {
          return (name: string) =>
            GEOMETRY_PROPS.get(name) === name ? authoredValue(geometry, element, target, name) : target.getPropertyValue(name);
        }
        const name = typeof key === 'string' ? GEOMETRY_PROPS.get(key) : undefined;
        if (name) return authoredValue(geometry, element, target, name);
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  });

  // Relocated canvas content still finds the canvas and its ancestors.
  const closest = Element.prototype.closest;
  method(Element.prototype, 'closest', function (this: Element, selectors: string) {
    const found = closest.call(this, selectors);
    const host = closest.call(this, `[${HOST_ATTR}]`);
    const canvas = host && host !== this ? autoCanvasOf(host) : null;
    if (!canvas || (found && found !== host && host!.contains(found))) return found;
    return canvas.closest(selectors);
  });

  // Canvases inside shadow roots are found through the roots' own observers.
  const attachShadow = Element.prototype.attachShadow;
  method(Element.prototype, 'attachShadow', function (this: Element, init: ShadowRootInit) {
    const root = attachShadow.call(this, init);
    observeRoot(root);
    return root;
  });
}

/** Properties the geometry overlay rule overrides. */
const GEOMETRY_NAMES = 'position top right bottom left inset transform transform-origin translate rotate scale z-index clip-path pointer-events'.split(' ');
/** Each of them by both spellings, mapped to its CSS name. */
const GEOMETRY_PROPS = new Map(
  GEOMETRY_NAMES.flatMap((name) => [
    [name, name],
    [name.replace(/-(\w)/g, (_, c: string) => c.toUpperCase()), name],
  ]),
);

// Reading an authored value switches the element's overlay rule off, which
// costs a style recalc. A page that reads several of these properties in one
// task (Underglass reads about 12 per layer) gets them all from one recalc.
// The values are dropped at the end of the task, or as soon as the DOM changes.
let authoredCache: Map<Element, Map<string, string>> | null = null;
let domChanges: MutationObserver | undefined;
const watchedRoots = new Set<Node>();

function authoredValue(geometry: Geometry, element: Element, style: CSSStyleDeclaration, name: string): string {
  domChanges ??= new MutationObserver(() => {});
  if (authoredCache && domChanges.takeRecords().length > 0) authoredCache.clear();
  if (!authoredCache) {
    authoredCache = new Map();
    queueMicrotask(() => {
      authoredCache = null;
      domChanges!.disconnect();
      watchedRoots.clear();
    });
  }
  const watch = (target: Node) => {
    if (!watchedRoots.has(target)) {
      watchedRoots.add(target);
      domChanges!.observe(target, OBSERVE);
    }
  };
  watch(element.ownerDocument);
  watch(element.getRootNode());
  let values = authoredCache.get(element);
  if (!values) {
    const read = new Map<string, string>();
    geometry.authored(element, () => {
      for (const n of GEOMETRY_NAMES) read.set(n, style.getPropertyValue(n));
    });
    authoredCache.set(element, (values = read));
  }
  return values.get(name)!;
}

export function unpatch(): void {
  pauseExtensions();
  restoreAll();
}
