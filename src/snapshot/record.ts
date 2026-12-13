import type { SnapshotResult } from './serializer.js';

/** A snapshot's sizes, without its pixels. */
export type SnapshotSize = Pick<SnapshotRecord, 'width' | 'height' | 'cssWidth' | 'cssHeight' | 'defaultWidth' | 'defaultHeight'>;

/** A ref-counted snapshot shared by the canvas and any ElementImage. */
export class SnapshotRecord {
  readonly #on: ImageBitmap | null;
  /** The caret-hidden bitmap, or a lazy renderer until the first blink. */
  caretOff: ImageBitmap | (() => Promise<ImageBitmap>) | null;
  /** The blink phase: true while the caret is hidden. */
  caretHidden = false;
  /** Bitmap size in canvas grid pixels. */
  readonly width: number;
  readonly height: number;
  /** Border-box size in CSS pixels. */
  readonly cssWidth: number;
  readonly cssHeight: number;
  /** Unrounded border-box size in canvas grid pixels. */
  readonly defaultWidth: number;
  readonly defaultHeight: number;
  #refs = 1;

  constructor(
    result: Pick<SnapshotResult, 'bitmap' | 'caretOff' | 'width' | 'height' | 'cssWidth' | 'cssHeight'>,
    scaleX: number,
    scaleY: number,
    /** The element the snapshot was taken of; null when it came from another thread. */
    readonly element: Element | null,
  ) {
    this.#on = result.bitmap;
    this.caretOff = result.caretOff ?? null;
    this.width = result.width;
    this.height = result.height;
    this.cssWidth = result.cssWidth;
    this.cssHeight = result.cssHeight;
    this.defaultWidth = result.cssWidth * scaleX;
    this.defaultHeight = result.cssHeight * scaleY;
  }

  /** The bitmap to draw in the current blink phase. */
  get bitmap(): ImageBitmap | null {
    return this.caretHidden && this.caretOff && typeof this.caretOff !== 'function' ? this.caretOff : this.#on;
  }

  retain(): this {
    this.#refs++;
    return this;
  }

  release(): void {
    if (--this.#refs === 0) {
      this.#on?.close();
      if (this.caretOff && typeof this.caretOff !== 'function') this.caretOff.close();
      this.caretOff = null;
    }
  }
}
