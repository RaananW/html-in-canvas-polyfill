import type { SnapshotRecord } from '../snapshot/record.js';
import type { WebGLCopyElementImageConfig } from '../types.js';
import type { Resolve } from './draw.js';
import { allOrNone, rasterize, uploadRegion } from './upload.js';

type GL = WebGLRenderingContext | WebGL2RenderingContext;

/**
 * texElementSubImage2D, finding snapshots with `resolve`. A canvas is
 * uploaded rather than the ImageBitmap, because WebGL ignores the UNPACK_*
 * flags for ImageBitmaps.
 */
export function texElementSubImage2DWith(resolve: Resolve) {
  return function texElementSubImage2D(
    this: GL,
    target: number,
    level: number,
    xoffset: number,
    yoffset: number,
    source: unknown,
    config?: WebGLCopyElementImageConfig | null,
  ): void {
    if (arguments.length < 5) {
      throw new TypeError(`Failed to execute 'texElementSubImage2D': 5 arguments required, but only ${arguments.length} present.`);
    }
    const record = resolve(this.canvas, source);
    const c = config ?? {};
    allOrNone([c.sx, c.sy, c.swidth, c.sheight], 'sx,sy,swidth,sheight');
    allOrNone([c.width, c.height], 'width,height');
    const region = uploadRegion(record, c.sx, c.sy, c.swidth, c.sheight, c.width, c.height);
    if (region.width === 0 || region.height === 0) return;
    this.texSubImage2D(target, level, xoffset, yoffset, this.RGBA, this.UNSIGNED_BYTE, rasterize(record, region));
  };
}

/**
 * The legacy `texElementImage2D` of Chromium 138–156, which allocated the
 * texture and uploaded into it in one call. Released engines still call it
 * (three.js r187). Two shapes:
 *
 * - `(target, internalformat, element)`, Chromium 150–156;
 * - `(target, level, internalformat, format, type, element)`, Chromium 138–149.
 *
 * The texture is sized to the element's default size, as
 * `getElementImageDefaultSize()` reports it, and filled with `texImage2D`, so
 * `UNPACK_*` flags apply. The 3-argument shape uploads RGBA/UNSIGNED_BYTE.
 * `length` is 3, which three.js reads to pick the shape.
 *
 * Snapshots arrive a few frames after an element is added, later than native
 * paint records. Until the first one, the call leaves the texture unchanged
 * rather than throw: three.js r187 doesn't catch the error, and uploads
 * again on the `paint` event that follows.
 */
export function texElementImage2DWith(resolve: (canvas: unknown, source: unknown) => SnapshotRecord | null) {
  return function texElementImage2D(this: GL, target: number, internalformat: number, source: unknown): void {
    const n = arguments.length;
    if (n < 3) {
      throw new TypeError(`Failed to execute 'texElementImage2D': 3 arguments required, but only ${n} present.`);
    }
    // eslint-disable-next-line prefer-rest-params
    const args = arguments as unknown as unknown[];
    const long = n >= 6;
    const element = long ? args[5] : source;
    const record = resolve(this.canvas, element);
    if (!record) return;
    const image = rasterize(record, uploadRegion(record));
    if (long) {
      const [, level, ifmt, format, type] = args as number[];
      this.texImage2D(target, level!, ifmt!, format!, type!, image);
    } else {
      this.texImage2D(target, 0, internalformat, this.RGBA, this.UNSIGNED_BYTE, image);
    }
  };
}
