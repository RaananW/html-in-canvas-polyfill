import { expect, type Page, test } from '@playwright/test';
import { load } from './helpers';

// Polyfill only: the upload paths of WebGL engines that use HTML-in-Canvas,
// copied from their source so the tests need no engine dependency. Each page
// adds a 50×20 CSS px red element to a 400×200 canvas laid out at 200×100,
// so its default size is 100×40.
test.beforeEach(async ({ page }) => {
  await load(page, false);
  const ok = await page.evaluate(() => !!document.createElement('canvas').getContext('webgl2'));
  test.skip(!ok, 'WebGL 2 is unavailable');
});

/** Runs the engine's upload once a frame while it wants one, until it has uploaded after a paint; then reads the texture. */
async function run(page: Page, engine: string) {
  return page.evaluate(async (engine) => {
    document.body.innerHTML = `<canvas id="c" width="400" height="200"></canvas>`;
    const canvas = document.getElementById('c') as HTMLCanvasElement;
    const gl = canvas.getContext('webgl2')!;
    const image = document.createElement('div');
    image.style.cssText = 'width:50px;height:20px;background:rgb(255,0,0)';
    type Legacy = WebGL2RenderingContext & { texElementImage2D(target: number, internalformat: number, element: Element): void };
    const legacy = gl as Legacy;
    const texture = gl.createTexture();
    const errors: string[] = [];
    let needsUpdate = true;

    // three.js r187, WebGLTextures.uploadTexture for an HTMLTexture.
    const r187 = () => {
      if (!('texElementImage2D' in gl)) return 'unsupported';
      if (!canvas.hasAttribute('layoutsubtree')) canvas.setAttribute('layoutsubtree', 'true');
      if (image.parentNode !== canvas) {
        canvas.appendChild(image);
        canvas.onpaint = (event) => {
          if (event.changedElements.includes(image)) needsUpdate = true;
        };
        canvas.requestPaint();
        return 'appended';
      }
      if (legacy.texElementImage2D.length !== 3) return 'wrong shape';
      legacy.texElementImage2D(gl.TEXTURE_2D, gl.RGBA8, image);
      return 'uploaded';
    };

    // three.js dev (after r187), the same function.
    const dev = () => {
      if (typeof gl.texElementSubImage2D !== 'function') return 'unsupported';
      if (canvas.getAttribute('content') !== 'drawable') canvas.setAttribute('content', 'drawable');
      if (!image.hasAttribute('drawable')) image.setAttribute('drawable', '');
      if (image.parentNode !== canvas) {
        canvas.appendChild(image);
        canvas.onpaint = (event) => {
          if (event.changedElements.includes(image)) needsUpdate = true;
        };
        canvas.requestPaint();
        return 'appended';
      }
      let s;
      try {
        s = canvas.getElementImageDefaultSize(image);
      } catch (e) {
        if ((e as Error).name !== 'InvalidStateError') throw e;
        canvas.requestPaint();
        return 'waiting';
      }
      const width = Math.ceil(s.width);
      const height = Math.ceil(s.height);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texElementSubImage2D(gl.TEXTURE_2D, 0, 0, 0, image, { width, height });
      return 'uploaded';
    };

    // PlayCanvas 2.25.0, WebglTexture.upload for an HTML element source; the
    // application puts the element in the canvas and uploads on `paint`.
    const playcanvas = () => {
      if (typeof gl.texElementSubImage2D !== 'function') return 'unsupported';
      if (!image.parentNode) {
        canvas.setAttribute('content', 'drawable');
        image.setAttribute('drawable', '');
        canvas.appendChild(image);
        canvas.onpaint = () => (needsUpdate = true);
        canvas.requestPaint();
        return 'appended';
      }
      const rect = image.getBoundingClientRect();
      const w = Math.floor(rect.width);
      const h = Math.floor(rect.height);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texElementSubImage2D(gl.TEXTURE_2D, 0, 0, 0, image, { width: w, height: h });
      return 'uploaded';
    };

    const step = { r187, dev, playcanvas }[engine as 'r187']!;
    const steps: string[] = [];
    let painted = false;
    canvas.addEventListener('paint', () => (painted = true));
    for (let frame = 0; frame < 120 && !(steps.at(-1) === 'uploaded' && painted && !needsUpdate); frame++) {
      await new Promise(requestAnimationFrame);
      if (!needsUpdate) continue;
      gl.bindTexture(gl.TEXTURE_2D, texture);
      try {
        const result = step();
        if (steps.at(-1) !== result) steps.push(result);
        // As three.js, an early return leaves the texture marked for upload; PlayCanvas waits for `paint`.
        if (result === 'uploaded' || (engine === 'playcanvas' && result === 'appended')) needsUpdate = false;
      } catch (e) {
        errors.push(`${(e as Error).name}: ${(e as Error).message}`);
        needsUpdate = true;
      }
    }

    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const pixel = new Uint8Array(4);
    gl.readPixels(10, 10, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    // The texture's size: a 1×1 write at (x, 0) or (0, y) is valid only inside it.
    const fits = (x: number, y: number) => {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      return gl.getError() === gl.NO_ERROR;
    };
    let width = 0;
    let height = 0;
    while (width < 1024 && fits(width, 0)) width++;
    while (height < 1024 && fits(0, height)) height++;
    const size = [width, height];
    return { steps, errors, pixel: Array.from(pixel), size, parentIsCanvas: image.parentNode === canvas };
  }, engine);
}

test('three.js r187 HTMLTexture uploads through the legacy texElementImage2D', async ({ page }) => {
  const r = await run(page, 'r187');
  expect(r.errors).toEqual([]);
  expect(r.steps.at(-1)).toBe('uploaded');
  expect(r.parentIsCanvas).toBe(true);
  expect(r.pixel).toEqual([255, 0, 0, 255]);
  expect(r.size).toEqual([100, 40]);
});

test('three.js dev HTMLTexture uploads through texElementSubImage2D', async ({ page }) => {
  const r = await run(page, 'dev');
  expect(r.errors).toEqual([]);
  expect(r.steps.at(-1)).toBe('uploaded');
  expect(r.parentIsCanvas).toBe(true);
  expect(r.pixel).toEqual([255, 0, 0, 255]);
  expect(r.size).toEqual([100, 40]);
});

test('PlayCanvas uploads an HTML element source through texElementSubImage2D', async ({ page }) => {
  const r = await run(page, 'playcanvas');
  expect(r.errors).toEqual([]);
  expect(r.steps).toEqual(['appended', 'uploaded']);
  expect(r.pixel).toEqual([255, 0, 0, 255]);
  // PlayCanvas sizes the texture to the element's CSS box.
  expect(r.size).toEqual([50, 20]);
});
