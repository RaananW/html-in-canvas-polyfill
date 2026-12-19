import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { BASIC, load } from './helpers';

// Polyfill-specific behavior (the native project does not run this file).
test.beforeEach(async ({ page }) => {
  await load(page, false);
});

test('lays the host over the canvas content box', async ({ page }) => {
  const result = await page.evaluate(async (html) => {
    document.body.innerHTML = `<div style="padding:13px 7px">${html}</div>`;
    const c = document.getElementById('c') as HTMLCanvasElement;
    c.style.cssText = 'padding:3px;border:2px solid black;width:200px;height:100px;box-sizing:content-box';
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
    const host = document.querySelector('[data-hic-host]') as HTMLElement;
    const a = document.getElementById('a')!;
    const cr = c.getBoundingClientRect();
    const hr = host.getBoundingClientRect();
    const ar = a.getBoundingClientRect();
    return {
      host: [hr.left - cr.left, hr.top - cr.top, hr.width, hr.height],
      child: [ar.left - cr.left, ar.top - cr.top],
      hidden: [getComputedStyle(host).opacity, getComputedStyle(host).filter],
      // Moved children still report the canvas as their parent, as natively.
      parent: [a.parentNode === c, a.parentElement === c],
      hit: document.elementFromPoint(cr.left + 10, cr.top + 10) === c,
    };
  }, BASIC);
  expect(result.host).toEqual([5, 5, 200, 100]);
  expect(result.child).toEqual([5, 5]);
  expect(result.hidden).toEqual(['1', 'opacity(0)']);
  expect(result.parent).toEqual([true, true]);
  expect(result.hit).toBe(true);
});

test('uninstall restores canvas children and prototypes', async ({ page }) => {
  const result = await page.evaluate(async (html) => {
    document.body.innerHTML = html;
    const c = document.getElementById('c') as HTMLCanvasElement;
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
    const w = window as unknown as { __polyfill: { uninstall(): void } };
    w.__polyfill.uninstall();
    return {
      children: Array.from(c.children).map((e) => e.id),
      hosts: document.querySelectorAll('[data-hic-host]').length,
      patched:
        'drawElementImage' in CanvasRenderingContext2D.prototype ||
        'texElementSubImage2D' in WebGL2RenderingContext.prototype ||
        'texElementImage2D' in WebGL2RenderingContext.prototype ||
        (typeof GPUQueue !== 'undefined' && 'drawElementImageToTexture' in GPUQueue.prototype),
    };
  }, BASIC);
  expect(result.children).toEqual(['a', 'b']);
  expect(result.hosts).toBe(0);
  expect(result.patched).toBe(false);
});

test('moved children report the canvas as parentNode, and child-list calls on the canvas reach the host', async ({ page }) => {
  const result = await page.evaluate(async (html) => {
    document.body.innerHTML = html;
    const c = document.getElementById('c') as HTMLCanvasElement;
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
    const host = document.querySelector('[data-hic-host]') as HTMLElement;
    const a = document.getElementById('a')!;
    const b = document.getElementById('b')!;
    const ids = () => Array.from(host.children).map((e) => e.id);
    const r: Record<string, unknown> = { parent: [a.parentNode === c, b.parentNode === c] };

    // Events still bubble through the host, the real parent.
    let heard = false;
    host.addEventListener('click', () => (heard = true), { once: true });
    a.click();
    r.heard = heard;

    const x = document.createElement('div');
    x.id = 'x';
    x.setAttribute('drawable', '');
    r.inserted = c.insertBefore(x, b) === x;
    r.afterInsert = [ids(), x.parentNode === c];
    const y = document.createElement('div');
    y.id = 'y';
    r.replaced = c.replaceChild(y, x) === x;
    r.afterReplace = [ids(), y.parentNode === c, x.parentNode, Object.hasOwn(x, 'parentNode')];
    // The common removal idiom, now that parentNode is the canvas.
    r.removed = b.parentNode!.removeChild(b) === b;
    r.afterRemove = [ids(), b.parentNode, Object.hasOwn(b, 'parentNode')];
    // A node that is not a moved child still gets the native errors.
    try {
      c.removeChild(document.body);
      r.foreign = 'no error';
    } catch (e) {
      r.foreign = (e as Error).name;
    }
    // Appending to the canvas still adopts the child into the host.
    c.appendChild(b);
    await new Promise((res) => c.addEventListener('paint', res, { once: true }));
    r.readopted = [ids(), b.parentNode === c];
    // Moving a child out of the host drops its shims.
    document.body.append(a);
    await Promise.resolve();
    r.out = [a.parentNode === document.body, Object.hasOwn(a, 'parentNode'), Object.hasOwn(a, 'parentElement')];
    return r;
  }, BASIC);
  expect(result).toEqual({
    parent: [true, true],
    heard: true,
    inserted: true,
    afterInsert: [['a', 'x', 'b'], true],
    replaced: true,
    afterReplace: [['a', 'y', 'b'], true, null, false],
    removed: true,
    afterRemove: [['a', 'y'], null, false],
    foreign: 'NotFoundError',
    readopted: [['a', 'y', 'b'], true],
    out: [true, false, false],
  });
});

test('snapshots text, borders and nested drawables', async ({ page }) => {
  const result = await page.evaluate(async () => {
    document.body.innerHTML = `
      <canvas id="c" width="400" height="200" content="drawable">
        <div id="outer" drawable style="width:100px;height:50px;background:rgb(255,255,0);border:5px solid rgb(0,128,0);box-sizing:border-box">
          <div id="inner" drawable style="width:20px;height:20px;background:rgb(255,0,255)"></div>
        </div>
      </canvas>`;
    const c = document.getElementById('c') as HTMLCanvasElement;
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    ctx.drawElementImage(document.getElementById('outer')!, 0, 0);
    const px = (x: number, y: number) => Array.from(ctx.getImageData(x, y, 1, 1).data);
    return { border: px(4, 50), fill: px(150, 50), hole: px(20, 20) };
  });
  expect(result.border).toEqual([0, 128, 0, 255]);
  expect(result.fill).toEqual([255, 255, 0, 255]);
  // Nested drawables are excluded from the parent's snapshot.
  expect(result.hole).toEqual([255, 255, 0, 255]);
});

test('authoring mode lays out an existing host without moving children', async ({ page }) => {
  const result = await page.evaluate(async () => {
    document.body.innerHTML = `
      <canvas id="c" width="400" height="200" content="drawable"></canvas>
      <div data-hic-host="c"><div id="a" drawable style="width:50px;height:20px;background:rgb(255,0,0)"></div></div>`;
    const c = document.getElementById('c') as HTMLCanvasElement;
    const host = c.nextElementSibling as HTMLElement;
    const event = await new Promise<CanvasPaintEvent>((r) => c.addEventListener('paint', r as EventListener, { once: true }));
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    const a = document.getElementById('a')!;
    ctx.drawElementImage(a, 0, 0);
    const cr = c.getBoundingClientRect();
    const hr = host.getBoundingClientRect();
    return {
      changed: event.changedElements.map((e) => e.id),
      parent: a.parentElement === host,
      generated: document.querySelectorAll('[data-hic-host]').length,
      offset: [hr.left - cr.left, hr.top - cr.top, hr.width, hr.height],
      pixel: Array.from(ctx.getImageData(10, 10, 1, 1).data),
    };
  });
  expect(result.changed).toEqual(['a']);
  expect(result.parent).toBe(true);
  expect(result.generated).toBe(1);
  expect(result.offset).toEqual([0, 0, 200, 100]);
  expect(result.pixel).toEqual([255, 0, 0, 255]);
});

test('getElementImageDefaultSize returns grid pixels', async ({ page }) => {
  const result = await page.evaluate(async (html) => {
    document.body.innerHTML = html;
    const c = document.getElementById('c') as HTMLCanvasElement;
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
    const a = document.getElementById('a')!;
    const image = c.captureElementImage(a);
    return [c.getElementImageDefaultSize(a), c.getElementImageDefaultSize(image)];
  }, BASIC);
  expect(result).toEqual([
    { width: 100, height: 40 },
    { width: 100, height: 40 },
  ]);
});

test('legacy texElementImage2D: both shapes, layoutsubtree canvases, and no upload before the first snapshot', async ({ page }) => {
  const ok = await page.evaluate(() => !!document.createElement('canvas').getContext('webgl2'));
  test.skip(!ok, 'WebGL 2 is unavailable');
  const result = await page.evaluate(async () => {
    document.body.innerHTML = `
      <canvas id="c" width="400" height="200" layoutsubtree><div id="a" style="width:50px;height:20px;background:rgb(255,0,0)"></div></canvas>
      <canvas id="p" width="400" height="200"></canvas>`;
    const c = document.getElementById('c') as HTMLCanvasElement;
    const a = document.getElementById('a')!;
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
    type Legacy = WebGL2RenderingContext & { texElementImage2D(...args: unknown[]): void };
    const gl = c.getContext('webgl2') as Legacy;
    const fb = gl.createFramebuffer();
    /** Uploads into a new texture, then reads its size and a pixel. */
    const upload = (...args: unknown[]) => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      try {
        gl.texElementImage2D(...args);
      } catch (e) {
        return `${(e as Error).name}`;
      }
      const error = gl.getError();
      const fits = (x: number, y: number) => {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
        return gl.getError() === gl.NO_ERROR;
      };
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      const pixel = new Uint8Array(4);
      gl.readPixels(10, 10, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      let width = 0;
      let height = 0;
      while (width < 1024 && fits(width, 0)) width++;
      while (height < 1024 && fits(0, height)) height++;
      return { error, size: [width, height], pixel: Array.from(pixel) };
    };
    const r: Record<string, unknown> = { length: gl.texElementImage2D.length };
    r.short = upload(gl.TEXTURE_2D, gl.RGBA8, a);
    r.long = upload(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, a);
    // Added and adopted, but not yet snapshotted: the texture is left alone.
    const b = document.createElement('div');
    b.style.cssText = 'width:30px;height:30px;background:rgb(0,0,255)';
    c.appendChild(b);
    await Promise.resolve();
    r.pending = upload(gl.TEXTURE_2D, gl.RGBA8, b);
    r.tooFew = upload(gl.TEXTURE_2D, gl.RGBA8);
    r.notChild = upload(gl.TEXTURE_2D, gl.RGBA8, document.body);
    const p = document.getElementById('p') as HTMLCanvasElement;
    const pgl = p.getContext('webgl2') as Legacy;
    try {
      pgl.texElementImage2D(pgl.TEXTURE_2D, pgl.RGBA8, a);
      r.plainCanvas = 'no error';
    } catch (e) {
      r.plainCanvas = (e as Error).name;
    }
    return r;
  });
  expect(result).toEqual({
    length: 3,
    short: { error: 0, size: [100, 40], pixel: [255, 0, 0, 255] },
    long: { error: 0, size: [100, 40], pixel: [255, 0, 0, 255] },
    pending: { error: 0, size: [0, 0], pixel: [0, 0, 0, 0] },
    tooFew: 'TypeError',
    notChild: 'InvalidStateError',
    plainCanvas: 'InvalidStateError',
  });
});

test('the script build installs and reports status', async ({ page }) => {
  await page.goto('/tests/browser/fixtures/iife.html');
  const status = await page.evaluate(() => {
    const s = (
      window as unknown as {
        HTMLInCanvasPolyfill: { polyfilled: boolean; nativeShape: string; limitations: string[]; version: string };
      }
    ).HTMLInCanvasPolyfill;
    return {
      polyfilled: s.polyfilled,
      nativeShape: s.nativeShape,
      limitations: s.limitations.length > 0,
      api: typeof CanvasRenderingContext2D.prototype.drawElementImage,
      version: s.version,
    };
  });
  const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
  expect(status).toEqual({ polyfilled: true, nativeShape: 'none', limitations: true, api: 'function', version });
});

test('SVG drawables report size, render, and inline <image href>', async ({ page }) => {
  const result = await page.evaluate(async () => {
    // Build a 10x10 red PNG blob URL so it only renders in the SVG data-URL snapshot if inlined.
    const tmp = document.createElement('canvas');
    tmp.width = tmp.height = 10;
    const tctx = tmp.getContext('2d')!;
    tctx.fillStyle = 'rgb(255, 0, 0)';
    tctx.fillRect(0, 0, 10, 10);
    const blob = await new Promise<Blob>((r) => tmp.toBlob((b) => r(b!), 'image/png'));
    const blobUrl = URL.createObjectURL(blob);
    try {
      document.body.innerHTML = `
        <canvas id="c" width="400" height="200" content="drawable" style="display:block;width:200px;height:100px">
          <svg id="s" drawable width="60" height="40" style="display:block">
            <rect width="60" height="40" fill="rgb(0, 128, 255)"/>
            <image href="${blobUrl}" x="0" y="0" width="20" height="20"/>
          </svg>
        </canvas>`;
      const c = document.getElementById('c') as HTMLCanvasElement;
      const s = document.getElementById('s')!;
      await new Promise((r) => c.addEventListener('paint', r, { once: true }));
      const ctx = c.getContext('2d', { willReadFrequently: true })!;
      ctx.drawElementImage(s, 0, 0);
      const px = (x: number, y: number) => Array.from(ctx.getImageData(x, y, 1, 1).data);
      return {
        size: c.getElementImageDefaultSize(s),
        imagePixel: px(20, 20),
        rectPixel: px(80, 40),
      };
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  });
  expect(result.size).toEqual({ width: 120, height: 80 });
  expect(result.imagePixel).toEqual([255, 0, 0, 255]);
  expect(result.rectPixel).toEqual([0, 128, 255, 255]);
});

test('clearing element geometry does not leave stale position/z-index in incremental cache', async ({ page }) => {
  const result = await page.evaluate(async () => {
    document.body.innerHTML = `
      <canvas id="c" width="400" height="200" content="drawable" style="display:block;width:200px;height:100px">
        <div id="wrap" style="width:40px;height:20px">
          <div id="a" drawable style="isolation:auto;will-change:auto;width:40px;height:20px;background:rgb(0,0,255)">
            <div style="position:relative;z-index:-1;width:40px;height:20px;background:rgb(255,0,0)"></div>
            <span id="tick" style="display:none">0</span>
          </div>
        </div>
      </canvas>`;
    const c = document.getElementById('c') as HTMLCanvasElement;
    const a = document.getElementById('a')!;
    const tick = document.getElementById('tick')!;
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    const nextPaint = () => new Promise((r) => c.addEventListener('paint', r, { once: true }));
    await nextPaint();
    ctx.drawElementImage(a, 0, 0);
    const initial = Array.from(ctx.getImageData(20, 20, 1, 1).data);
    // Apply geometry (sets position:relative;z-index:1 -> stacking context -> z-index:-1 child paints above blue).
    // Mutating #tick (not #a) keeps #a in incremental relayout() reuse mode.
    c.updateElementGeometry(a, { canvasTransform: new DOMMatrix().translate(10, 0) });
    await Promise.resolve();
    tick.textContent = '1';
    await nextPaint();
    ctx.reset();
    ctx.drawElementImage(a, 0, 0);
    const withGeometry = Array.from(ctx.getImageData(20, 20, 1, 1).data);
    // Clear geometry and trigger another incremental relayout of #a; stacking context must be gone.
    c.clearElementGeometry(a);
    await Promise.resolve();
    tick.textContent = '2';
    await nextPaint();
    ctx.reset();
    ctx.drawElementImage(a, 0, 0);
    const afterClear = Array.from(ctx.getImageData(20, 20, 1, 1).data);
    return { initial, withGeometry, afterClear };
  });
  expect(result.initial).toEqual([0, 0, 255, 255]);
  expect(result.withGeometry).toEqual([255, 0, 0, 255]);
  expect(result.afterClear).toEqual([0, 0, 255, 255]);
});

test('mirrors removal of lang and dir, cleans up removed auto-mode child shim and uninstall caches', async ({ page }) => {
  const result = await page.evaluate(async () => {
    document.body.innerHTML = `
      <canvas id="c" lang="fr" dir="rtl" width="200" height="100" content="drawable" style="display:block;width:100px;height:50px">
        <div id="a" drawable style="width:40px;height:20px;background:red"></div>
      </canvas>`;
    const c = document.getElementById('c') as HTMLCanvasElement;
    const a = document.getElementById('a')!;
    const nextPaint = () => new Promise((r) => c.addEventListener('paint', r, { once: true }));
    await nextPaint();
    const host = document.querySelector('[data-hic-host]') as HTMLElement;
    const initial = { lang: host.getAttribute('lang'), dir: host.getAttribute('dir') };
    c.removeAttribute('lang');
    c.removeAttribute('dir');
    await nextPaint();
    const afterRemoveAttrs = { lang: host.getAttribute('lang'), dir: host.getAttribute('dir') };

    // Removing a child from an auto-mode host removes its own parentElement shim.
    const box = document.createElement('div');
    document.body.append(box);
    box.append(a);
    await new Promise(requestAnimationFrame);
    const detached = {
      parentIsBox: a.parentElement === box,
      hasOwnShim: Object.prototype.hasOwnProperty.call(a, 'parentElement'),
    };

    const w = window as unknown as { __polyfill: { uninstall(): void } };
    w.__polyfill.uninstall();
    const leftoverSandboxes = document.querySelectorAll('iframe[aria-hidden="true"]').length;
    return { initial, afterRemoveAttrs, detached, leftoverSandboxes };
  });
  expect(result.initial).toEqual({ lang: 'fr', dir: 'rtl' });
  expect(result.afterRemoveAttrs).toEqual({ lang: null, dir: null });
  expect(result.detached).toEqual({ parentIsBox: true, hasOwnShim: false });
  expect(result.leftoverSandboxes).toBe(0);
});

test('scans adoptedStyleSheets and invalidates shadow-root authored getComputedStyle in the same task', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const hostEl = document.createElement('div');
    document.body.append(hostEl);
    const shadow = hostEl.attachShadow({ mode: 'open' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('input::placeholder { color: rgb(255, 0, 0); opacity: 1 }');
    shadow.adoptedStyleSheets = [sheet];
    shadow.innerHTML = `
      <canvas id="c" width="200" height="100" content="drawable" style="display:block;width:100px;height:50px">
        <div id="a" drawable style="z-index:2;width:80px;height:30px;background:white">
          <input id="i" placeholder="MMMM" style="width:80px;height:30px;border:0;padding:0;font:20px sans-serif;background:white">
        </div>
      </canvas>`;
    const c = shadow.getElementById('c') as HTMLCanvasElement;
    const a = shadow.getElementById('a') as HTMLElement;
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    ctx.drawElementImage(a, 0, 0);
    const data = ctx.getImageData(0, 0, 160, 60).data;
    let sawRedPlaceholder = false;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i]! > 200 && data[i + 1]! < 80 && data[i + 2]! < 80 && data[i + 3]! > 200) {
        sawRedPlaceholder = true;
        break;
      }
    }

    // Same-task authored style cache invalidation inside a ShadowRoot.
    c.updateElementGeometry(a, { canvasTransform: new DOMMatrix().translate(20, 0) });
    await Promise.resolve();
    const before = getComputedStyle(a).zIndex;
    a.style.zIndex = '5';
    const after = getComputedStyle(a).zIndex;
    return { sawRedPlaceholder, before, after };
  });
  expect(result).toEqual({ sawRedPlaceholder: true, before: '2', after: '5' });
});

test('stops caret blink timer when the focused drawable is removed', async ({ page }) => {
  const paintsAfterRemove = await page.evaluate(async () => {
    document.body.innerHTML = `
      <canvas id="c" width="200" height="100" content="drawable" style="display:block;width:100px;height:50px">
        <div id="keep" drawable style="width:20px;height:20px;background:blue"></div>
        <input id="ed" drawable value="hi" style="width:60px;height:20px">
      </canvas>`;
    const c = document.getElementById('c') as HTMLCanvasElement;
    const ed = document.getElementById('ed') as HTMLInputElement;
    const nextPaint = () => new Promise((r) => c.addEventListener('paint', r, { once: true }));
    await nextPaint();
    ed.focus();
    await nextPaint();
    ed.remove();
    await nextPaint();
    let count = 0;
    c.addEventListener('paint', () => count++);
    // Wait longer than two 500ms blink half-periods.
    await new Promise((r) => setTimeout(r, 1200));
    return count;
  });
  expect(paintsAfterRemove).toBe(0);
});

test('non-drawable DOM changes inside one drawable do not re-snapshot an unrelated sibling drawable', async ({ page }) => {
  const changed = await page.evaluate(async () => {
    document.body.innerHTML = `
      <canvas id="c" width="200" height="100" content="drawable" style="display:block;width:100px;height:50px">
        <div id="a" drawable style="width:40px;height:20px;background:red"></div>
        <div id="b" drawable style="width:40px;height:20px;background:blue"></div>
      </canvas>`;
    const c = document.getElementById('c') as HTMLCanvasElement;
    const a = document.getElementById('a')!;
    const nextPaint = () => new Promise<CanvasPaintEvent>((r) => c.addEventListener('paint', r as EventListener, { once: true }));
    await nextPaint();
    const child = document.createElement('span');
    child.textContent = 'hi';
    a.append(child);
    const added = (await nextPaint()).changedElements.map((e) => e.id);
    child.remove();
    const removed = (await nextPaint()).changedElements.map((e) => e.id);
    return { added, removed };
  });
  expect(changed).toEqual({ added: ['a'], removed: ['a'] });
});

test('continuously animating drawable does not starve requestPaint while mutated sibling waits for fresh pixels', async ({ page }) => {
  const result = await page.evaluate(async () => {
    document.body.innerHTML = `
      <style>
        @keyframes pulse { from { opacity: 0.4; } to { opacity: 1; } }
        #spin { animation: pulse 200ms linear infinite alternate; }
      </style>
      <canvas id="c" width="400" height="200" content="drawable" style="display:block;width:200px;height:100px">
        <div id="spin" drawable style="width:20px;height:20px;background:rgb(0,0,255)"></div>
        <div id="a" drawable style="width:50px;height:20px">
          <div style="width:50px;height:20px;background:rgb(255,0,0)"></div>
        </div>
      </canvas>`;
    const c = document.getElementById('c') as HTMLCanvasElement;
    const a = document.getElementById('a')!;
    const ctx = c.getContext('2d', { willReadFrequently: true })!;
    const nextPaint = () => new Promise<CanvasPaintEvent>((r) => c.addEventListener('paint', r as EventListener, { once: true }));

    // Let the initial paint and at least one animation frame run.
    await nextPaint();
    await nextPaint();

    a.replaceChildren();
    c.requestPaint();
    const first = await nextPaint();
    ctx.reset();
    ctx.drawElementImage(a, 0, 0);
    const afterMutation = Array.from(ctx.getImageData(20, 20, 1, 1).data);

    // Repeated requestPaint() calls while #spin keeps animating still fire promptly.
    let paints = 0;
    for (let i = 0; i < 3; i++) {
      c.requestPaint();
      await nextPaint();
      paints++;
    }
    return {
      changed: first.changedElements.map((e) => e.id),
      afterMutation,
      paints,
    };
  });
  expect(result.changed).toContain('a');
  expect(result.afterMutation).toEqual([0, 0, 0, 0]);
  expect(result.paints).toBe(3);
});
