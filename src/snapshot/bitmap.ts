// Converting a decoded foreignObject SVG image to an ImageBitmap. In Chromium,
// createImageBitmap(img) of such an image taints any canvas it is drawn into,
// while drawing the image into a canvas first stays clean. In WebKit the
// intermediate canvas darkens shadows, so the direct path is preferred
// wherever it is clean.

export type BitmapPath = 'direct' | 'canvas';

let pathPromise: Promise<BitmapPath> | null = null;
let tainted = false;

const PROBE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><foreignObject width="1" height="1">' +
  '<div xmlns="http://www.w3.org/1999/xhtml" style="width:1px;height:1px;background:#f00"></div>' +
  '</foreignObject></svg>';

function drawToCanvas(source: CanvasImageSource, width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d')!.drawImage(source, 0, 0, width, height);
  return canvas;
}

function isClean(source: CanvasImageSource): boolean {
  try {
    drawToCanvas(source, 1, 1).getContext('2d')!.getImageData(0, 0, 1, 1);
    return true;
  } catch {
    return false;
  }
}

/** Decodes an SVG string via a data URL (blob URLs taint the canvas in Chromium and WebKit). */
export async function decodeSvg(svg: string, width: number, height: number): Promise<HTMLImageElement> {
  const img = new Image(width, height);
  img.src = `data:image/svg+xml;charset=utf-8,${svg.replace(/[#%\r\n\t]/g, encodeURIComponent)}`;
  await img.decode();
  return img;
}

async function detectPath(): Promise<BitmapPath> {
  try {
    const img = await decodeSvg(PROBE_SVG, 1, 1);
    const direct = await createImageBitmap(img);
    const clean = isClean(direct);
    direct.close();
    if (clean) return 'direct';
    const viaCanvas = await canvasBitmap(img, 1, 1);
    tainted = !isClean(viaCanvas);
    viaCanvas.close();
  } catch {
    // Fall through to the conservative path.
  }
  return 'canvas';
}

function canvasBitmap(img: HTMLImageElement, width: number, height: number): Promise<ImageBitmap> {
  return createImageBitmap(drawToCanvas(img, width, height));
}

export function bitmapPath(): Promise<BitmapPath> {
  return (pathPromise ??= detectPath());
}

/** True when every path taints, so drawn snapshots make the canvas unreadable. */
export function snapshotsTaint(): boolean {
  return tainted;
}

export async function toBitmap(img: HTMLImageElement, width: number, height: number): Promise<ImageBitmap> {
  return (await bitmapPath()) === 'direct' ? createImageBitmap(img) : canvasBitmap(img, width, height);
}
