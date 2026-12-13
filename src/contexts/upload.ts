import type { SnapshotRecord } from '../snapshot/record.js';

/** The part of a snapshot to upload, and the size it's uploaded at. */
export interface UploadRegion {
  /** Source rectangle in bitmap pixels. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Destination size in texels. */
  width: number;
  height: number;
}

/** Native rejects a group of optional members that is only partly given. */
export function allOrNone(values: unknown[], names: string): void {
  const given = values.filter((v) => v !== undefined).length;
  if (given !== 0 && given !== values.length) {
    throw new DOMException(`Must specify ${values.length > 2 ? 'all or none' : 'neither or both'} of (${names}).`, 'OperationError');
  }
}

const num = (v: unknown): number | undefined => (v === undefined ? undefined : Number(v));

/**
 * Resolves an optional source rectangle (CSS pixels) and destination size
 * (texels). The default destination is the source in canvas grid pixels.
 */
export function uploadRegion(
  record: SnapshotRecord,
  sx?: unknown,
  sy?: unknown,
  sw?: unknown,
  sh?: unknown,
  width?: unknown,
  height?: unknown,
): UploadRegion {
  const { width: rw, height: rh, cssWidth: cw, cssHeight: ch, defaultWidth: dw, defaultHeight: dh } = record;
  const x = num(sx) ?? 0;
  const y = num(sy) ?? 0;
  const w = num(sw) ?? cw - x;
  const h = num(sh) ?? ch - y;
  const scale = (v: number, out: number, total: number) => (v === total ? out : total > 0 ? (v * out) / total : 0);
  return {
    x: scale(x, rw, cw),
    y: scale(y, rh, ch),
    w: scale(w, rw, cw),
    h: scale(h, rh, ch),
    width: Math.max(0, Math.round(num(width) ?? scale(w, dw, cw))),
    height: Math.max(0, Math.round(num(height) ?? scale(h, dh, ch))),
  };
}

/** True when the region is a whole-pixel crop of the bitmap at its own size. */
export function isDirectCopy(record: SnapshotRecord, r: UploadRegion): boolean {
  return (
    !!record.bitmap &&
    [r.x, r.y, r.w, r.h].every(Number.isInteger) &&
    r.x >= 0 &&
    r.y >= 0 &&
    r.x + r.w <= record.width &&
    r.y + r.h <= record.height &&
    r.w === r.width &&
    r.h === r.height
  );
}

let scratch: HTMLCanvasElement | OffscreenCanvas | undefined;

export function resetUploadScratch(): void {
  if (!scratch) return;
  scratch.width = scratch.height = 0;
  scratch = undefined;
}

/** Shared scratch canvas, resized only when dimensions change, otherwise cleared. */
export function scratch2d(width: number, height: number): [HTMLCanvasElement | OffscreenCanvas, CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D] {
  // Workers have no document.
  scratch ??= typeof document === 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
  const ctx = scratch.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  if (scratch.width !== width || scratch.height !== height) {
    scratch.width = width;
    scratch.height = height;
  } else {
    ctx.clearRect(0, 0, width, height);
  }
  return [scratch, ctx];
}

/** Renders the region into a shared canvas of the destination size. Valid until the next call. */
export function rasterize(record: SnapshotRecord, r: UploadRegion): HTMLCanvasElement | OffscreenCanvas {
  const [canvas, ctx] = scratch2d(r.width, r.height);
  if (record.bitmap && r.w > 0 && r.h > 0) ctx.drawImage(record.bitmap, r.x, r.y, r.w, r.h, 0, 0, r.width, r.height);
  return canvas;
}
