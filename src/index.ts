import { patch, unpatch } from './api.js';
import { snapshotSettings } from './host/canvas-state.js';
import { start, stop } from './runtime.js';
import { snapshotsTaint } from './snapshot/bitmap.js';

import './types.js';

export { ElementImage } from './element-image.js';
export type {
  CanvasContent,
  DrawElementImageOptions,
  ElementImageSize,
  GPUDrawElementImageDestination,
  GPUDrawElementImageSource,
  UpdateElementGeometryOptions,
  WebGLCopyElementImageConfig,
} from './types.js';
export {
  CanvasPaintEvent,
  type CanvasPaintEventInit,
  ElementGeometryUpdateEvent,
  type ElementGeometryUpdateEventInit,
} from './paint/event.js';

/** Replaced with the package.json version by the build (scripts/build.mjs) and the unit tests. */
declare const __HIC_VERSION__: string;

/** The polyfill's version, as published in package.json (`0.0.0-dev` when bundled from source without the build). */
export const VERSION: string = typeof __HIC_VERSION__ === 'string' ? __HIC_VERSION__ : '0.0.0-dev';

export interface InstallOptions {
  /** Install even when the browser supports HTML-in-Canvas natively (testing only). */
  force?: boolean;
  /**
   * Reuse styles from earlier snapshots of elements that can't have changed
   * (default true; see docs/INCREMENTAL.md). `false` reads every element in
   * full, to rule the reuse in or out when a drawing looks stale.
   */
  incremental?: boolean;
}

/**
 * Which native HTML-in-Canvas API the browser has: `'current'` (the current
 * spec's names, including `captureElementImage`), `'legacy'` (only the older
 * origin-trial shape, as in Chrome trial or flag builds up to about 156), or
 * `'none'`.
 */
export type NativeShape = 'current' | 'legacy' | 'none';

export interface PolyfillStatus {
  /** The browser implements the API itself, in either shape (see `nativeShape`). */
  readonly native: boolean;
  /** The polyfill is active. */
  readonly polyfilled: boolean;
  /** Which native API the browser has. */
  readonly nativeShape: NativeShape;
  readonly version: string;
  /** Known gaps of the active implementation. Empty when the native API is current. */
  readonly limitations: readonly string[];
}

const BASE_LIMITATIONS = [
  'Snapshots are taken asynchronously; drawn images lag DOM changes by at least one frame.',
  'Canvas children are moved into a sibling host element; selectors such as `canvas > *` no longer match them.',
  'IME composition, and selections inside shadow trees, are not drawn in snapshots.',
  'Cross-origin images and fonts without CORS are omitted from snapshots.',
  ':active set from the keyboard is not reflected in snapshots.',
  'Form controls are drawn without platform theming in WebKit and Firefox.',
  'Hit testing uses CSS transforms and clip-path on the live elements; ancestor clips and perspective are not undone.',
  'Events from drawn elements bubble through the sibling host, not through the canvas.',
  'WebGL texElementSubImage2D uploads RGBA/UNSIGNED_BYTE data, so it needs an RGBA8 or SRGB8_ALPHA8 texture.',
  'Spec gaps: ancestor opacity/filter, top layer, negative draw sizes (see LIMITATIONS.md).',
  'Sending element images to workers needs @underglass/html-in-canvas-polyfill/messaging on the page (./auto and the script-tag build include it) and /worker in the worker; geometry updates from a worker do not reach the main thread.',
];

const LEGACY_LIMITATION = 'Old origin-trial API: captureElementImage and other current names are missing.';

const makeStatus = (
  shape: NativeShape,
  polyfilled = false,
  limitations: readonly string[] = [],
): PolyfillStatus =>
  Object.freeze({ native: shape !== 'none', polyfilled, nativeShape: shape, version: VERSION, limitations });

let installed = false;
let status: PolyfillStatus = makeStatus('none');

/**
 * Which native API the browser has. `requestPaint` and `drawElementImage`
 * existed in the origin trial too, so only `captureElementImage`, which the
 * current spec adds, tells the current shape apart.
 */
function nativeShapeOf(): NativeShape {
  if (typeof HTMLCanvasElement === 'undefined' || typeof CanvasRenderingContext2D === 'undefined') return 'none';
  const canvas = HTMLCanvasElement.prototype;
  return !('requestPaint' in canvas && 'drawElementImage' in CanvasRenderingContext2D.prototype)
    ? 'none'
    : 'captureElementImage' in canvas
      ? 'current'
      : 'legacy';
}

/** True when the browser implements the current HTML-in-Canvas API. */
export function hasNativeSupport(): boolean {
  return nativeShapeOf() === 'current';
}

/** Publishes the status: the polyfill's gaps when it is active, or the legacy note for an old native API. */
function publish(shape: NativeShape, polyfilled = false): PolyfillStatus {
  status = makeStatus(shape, polyfilled, polyfilled ? BASE_LIMITATIONS : shape === 'legacy' ? [LEGACY_LIMITATION] : []);
  if (typeof window !== 'undefined') {
    (window as unknown as Record<string, unknown>).HTMLInCanvasPolyfill = { ...status, install, uninstall, getStatus };
  }
  return status;
}

export function getStatus(): PolyfillStatus {
  if (status.polyfilled && snapshotsTaint() && !status.limitations.some((l) => l.includes('taint'))) {
    status = makeStatus(status.nativeShape, true, [...status.limitations, 'Drawing snapshots taints the canvas in this browser.']);
  }
  return status;
}

/**
 * Installs the polyfill unless the browser has a native API, in either its
 * current or its older origin-trial shape. Idempotent.
 */
export function install(options: InstallOptions = {}): PolyfillStatus {
  if (installed) return getStatus();
  const shape = nativeShapeOf();
  if (shape !== 'none' && !options.force) return publish(shape);
  installed = true;
  snapshotSettings.incremental = options.incremental ?? true;
  patch();
  start();
  return publish(shape, true);
}

/** Removes the polyfill, moving canvas content back into each canvas. */
export function uninstall(): void {
  if (!installed) return;
  installed = false;
  stop();
  unpatch();
  publish(nativeShapeOf());
}
