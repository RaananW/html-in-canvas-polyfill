import { expect, test } from '@playwright/test';
import { BASIC, load } from './helpers';

// Element geometry and hit testing. Native Chromium's geometry differs from the
// explainer (see docs/LIMITATIONS.md), so the native project does not run this file.
test.beforeEach(async ({ page }) => {
  await load(page, false);
  await page.evaluate(async (html) => {
    document.body.innerHTML = html;
    const c = document.getElementById('c') as HTMLCanvasElement;
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
  }, BASIC);
});

test('getElementTransform returns identity, then the exact transform set', async ({ page }) => {
  const result = await page.evaluate(() => {
    const c = document.getElementById('c') as HTMLCanvasElement;
    const a = document.getElementById('a')!;
    const before = c.getElementTransform(a);
    const m = new DOMMatrix().translate(10, 20, 3).rotate(10, 20, 30);
    m.m34 = -0.002;
    c.updateElementGeometry(a, { canvasTransform: m });
    const after = c.getElementTransform(a);
    return {
      identity: before.isIdentity,
      exact: Array.from(after.toFloat64Array()).every((v, i) => Math.abs(v - m.toFloat64Array()[i]!) < 1e-9),
      is2D: after.is2D,
      copy: c.getElementTransform(a) !== after,
    };
  });
  expect(result).toEqual({ identity: true, exact: true, is2D: false, copy: true });
});

test('2D draws update geometry unless preserveElementGeometry is set', async ({ page }) => {
  const result = await page.evaluate(() => {
    const c = document.getElementById('c') as HTMLCanvasElement;
    const a = document.getElementById('a')!;
    const ctx = c.getContext('2d')!;
    const t = () => {
      const m = c.getElementTransform(a);
      return [m.a, m.b, m.c, m.d, m.e, m.f].map((v) => Math.round(v * 1000) / 1000 + 0);
    };
    const out: Record<string, number[]> = {};
    ctx.drawElementImage(a, 20, 10);
    out.two = t();
    ctx.drawElementImage(a, 0, 0, 200, 80);
    out.four = t();
    ctx.drawElementImage(a, 10, 0, 20, 20, 40, 40);
    out.six = t();
    ctx.drawElementImage(a, 0, 0, 50, 20, 0, 0, 50, 20);
    out.eight = t();
    ctx.translate(100, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawElementImage(a, 0, 0);
    out.rotated = t();
    ctx.resetTransform();
    ctx.drawElementImage(a, 300, 100, { preserveElementGeometry: true });
    out.preserved = t();
    return out;
  });
  expect(result.two).toEqual([1, 0, 0, 1, 10, 5]);
  expect(result.four).toEqual([2, 0, 0, 2, 0, 0]);
  expect(result.six).toEqual([1, 0, 0, 1, 10, 20]);
  expect(result.eight).toEqual([0.5, 0, 0, 0.5, 0, 0]);
  expect(result.rotated).toEqual([0, 1, -1, 0, 50, 0]);
  expect(result.preserved).toEqual(result.rotated);
});

// Polyfill only, like this whole file. Pins the polyfill's draw geometry,
// ctx · translate(d) · scale(dsize / ssize) · translate(−s): it has no
// transform-origin term, whatever the element's own transform and origin.
test('draw geometry has no transform-origin term (polyfill only)', async ({ page }) => {
  const result = await page.evaluate(() => {
    const c = document.getElementById('c') as HTMLCanvasElement;
    const a = document.getElementById('a')!;
    const ctx = c.getContext('2d')!;
    const t = () => {
      const m = c.getElementTransform(a);
      return [m.a, m.b, m.c, m.d, m.e, m.f].map((v) => Math.round(v * 1000) / 1000 + 0);
    };
    const out: number[][] = [];
    for (const origin of ['0 0', '50% 50%', '100% 100%']) {
      a.style.transform = 'rotate(30deg) scale(0.5)';
      a.style.transformOrigin = origin;
      ctx.resetTransform();
      ctx.drawElementImage(a, 20, 10);
      out.push(t());
      ctx.translate(100, 50);
      ctx.rotate(Math.PI / 2);
      ctx.drawElementImage(a, 0, 0);
      out.push(t());
    }
    return out;
  });
  const plain = [1, 0, 0, 1, 10, 5];
  const rotated = [0, 1, -1, 0, 50, 25];
  expect(result).toEqual([plain, rotated, plain, rotated, plain, rotated]);
});

// Polyfill only, like this whole file. Pins today's geometry for degenerate
// rectangles. A zero source size leaves the last geometry in place; a zero
// destination size collapses it. A negative destination size mirrors the
// geometry, while drawImage draws the pixels normalised and unmirrored (see
// the conformance test), so hits inside the element land mirrored: a known
// gap, listed under "Spec status" in docs/LIMITATIONS.md.
test('draw geometry for zero and negative rectangles (polyfill only)', async ({ page }) => {
  const result = await page.evaluate(() => {
    const c = document.getElementById('c') as HTMLCanvasElement;
    const a = document.getElementById('a')!;
    const ctx = c.getContext('2d')!;
    const t = () => {
      const m = c.getElementTransform(a);
      return [m.a, m.b, m.c, m.d, m.e, m.f].map((v) => Math.round(v * 1000) / 1000 + 0);
    };
    const out: Record<string, number[]> = {};
    ctx.drawElementImage(a, 20, 10);
    out.before = t();
    ctx.drawElementImage(a, 0, 0, 0, 20, 0, 0);
    out.zeroSource = t();
    ctx.drawElementImage(a, 0, 0, 0, 40);
    out.zeroDestination = t();
    ctx.drawElementImage(a, 100, 0, -100, 40);
    out.negativeDestination = t();
    return out;
  });
  expect(result.before).toEqual([1, 0, 0, 1, 10, 5]);
  expect(result.zeroSource).toEqual(result.before);
  expect(result.zeroDestination).toEqual([0, 0, 0, 1, 0, 0]);
  expect(result.negativeDestination).toEqual([-1, 0, 0, 1, 50, 0]);
});

test('hit testing follows transform and clip', async ({ page }) => {
  const result = await page.evaluate(() => {
    const c = document.getElementById('c') as HTMLCanvasElement;
    const a = document.getElementById('a')!;
    const r = c.getBoundingClientRect();
    const hit = (x: number, y: number) => document.elementFromPoint(r.left + x, r.top + y)?.id ?? null;
    const out: Record<string, unknown[] | string | null> = { none: hit(10, 10) };
    c.updateElementGeometry(a, { canvasTransform: new DOMMatrix().translate(50, 25) });
    out.moved = [hit(60, 30), hit(10, 10)];
    const box = a.getBoundingClientRect();
    out.rect = [box.left - r.left, box.top - r.top, box.width, box.height];
    c.updateElementGeometry(a, { canvasTransform: new DOMMatrix().translate(100, 50).rotate(90) });
    out.rotated = [hit(90, 90), hit(120, 55)];
    c.updateElementGeometry(a, { canvasClip: new DOMRect(0, 0, 25, 20) });
    out.clipped = [hit(90, 55), hit(90, 90)];
    c.updateElementGeometry(a, { canvasTransform: new DOMMatrix().translate(180, 0), canvasClip: new DOMRect(0, 0, 50, 20) });
    out.bounded = [hit(190, 10), hit(210, 10)];
    c.clearElementGeometry(a);
    out.cleared = [hit(190, 10), c.getElementTransform(a).isIdentity];
    return out;
  });
  expect(result.none).toBe('c');
  expect(result.moved).toEqual(['a', 'c']);
  expect(result.rect).toEqual([50, 25, 50, 20]);
  expect(result.rotated).toEqual(['a', 'c']);
  expect(result.clipped).toEqual(['a', 'c']);
  // Hits are bounded by the canvas content box.
  const bounded = result.bounded as unknown[];
  expect(bounded[0]).toBe('a');
  expect(bounded[1]).not.toBe('a');
  expect(result.cleared).toEqual(['c', true]);
});

// Frameworks lock transforms inline with !important (Underglass does, to keep its
// own CSS transform off a layer the canvas already moves). Siblings laid out in
// the same place must still be hit where they are drawn.
test('hit testing follows geometry when the page locks the transform inline', async ({ page }) => {
  const result = await page.evaluate(async () => {
    document.body.innerHTML = `
      <canvas id="c" width="400" height="200" content="drawable">
        <div id="p" drawable style="width:50px;height:20px;transform:none!important;transform-origin:0 0!important"></div>
        <div id="q" drawable style="width:50px;height:20px;transform:translate(7px,3px) rotate(5deg)!important"></div>
        <div id="s" drawable style="width:50px;height:20px;transform:none!important"></div>
      </canvas>`;
    const c = document.getElementById('c') as HTMLCanvasElement;
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
    const r = c.getBoundingClientRect();
    const hit = (x: number, y: number) => document.elementFromPoint(r.left + x, r.top + y)?.id ?? null;
    const [p, q, s] = ['p', 'q', 's'].map((id) => document.getElementById(id)!);
    // The canvas is 200 × 100 CSS pixels.
    c.updateElementGeometry(p!, { canvasTransform: new DOMMatrix().translate(60, 0) });
    c.updateElementGeometry(q!, { canvasTransform: new DOMMatrix().translate(100, 40).rotate(90) });
    c.updateElementGeometry(s!, { canvasTransform: new DOMMatrix().translate(130, 60).skewX(30) });
    await new Promise((resolve) => requestAnimationFrame(resolve));
    return {
      p: [hit(70, 10), hit(10, 10)],
      // Rotated 90° about (100, 40): the box spans x 80..100, y 40..90.
      q: [hit(90, 65), hit(130, 50)],
      // A skew can't be expressed beside a locked transform: not hit at all, rather than hit in the wrong place.
      s: [hit(150, 70), hit(25, 10)],
      inline: [p!.style.getPropertyValue('transform'), p!.style.getPropertyPriority('transform')],
    };
  });
  expect(result.p).toEqual(['p', 'c']);
  expect(result.q).toEqual(['q', 'c']);
  expect(result.s[0]).not.toBe('s');
  expect(result.s[1]).not.toBe('s');
  // The page's own declaration is left alone.
  expect(result.inline).toEqual(['none', 'important']);
});

test('later updates are on top unless preserveHitTestOrder is set', async ({ page }) => {
  const result = await page.evaluate(() => {
    const c = document.getElementById('c') as HTMLCanvasElement;
    const a = document.getElementById('a')!;
    const b = document.getElementById('b')!;
    const r = c.getBoundingClientRect();
    const hit = () => document.elementFromPoint(r.left + 15, r.top + 5)?.id;
    const at = { canvasTransform: new DOMMatrix() };
    c.updateElementGeometry(a, at);
    c.updateElementGeometry(b, at);
    const first = hit();
    c.updateElementGeometry(a, { ...at, preserveHitTestOrder: true });
    const preserved = hit();
    c.updateElementGeometry(a, at);
    return [first, preserved, hit()];
  });
  expect(result).toEqual(['b', 'b', 'a']);
});

test('nested drawables without geometry are not hit', async ({ page }) => {
  const result = await page.evaluate(async () => {
    document.body.innerHTML = `
      <canvas id="c" width="400" height="200" content="drawable">
        <div id="outer" drawable style="width:100px;height:50px;background:yellow">
          <div id="inner" drawable style="width:20px;height:20px;background:red"></div>
          <span id="text">text</span>
        </div>
      </canvas>`;
    const c = document.getElementById('c') as HTMLCanvasElement;
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
    const r = c.getBoundingClientRect();
    const hit = (x: number, y: number) => document.elementFromPoint(r.left + x, r.top + y)?.id;
    c.updateElementGeometry(document.getElementById('outer')!, { canvasTransform: new DOMMatrix() });
    const before = [hit(5, 5), hit(5, 30)];
    c.updateElementGeometry(document.getElementById('inner')!, { canvasTransform: new DOMMatrix().translate(50, 0) });
    return { before, after: [hit(5, 5), hit(55, 5)] };
  });
  expect(result.before).toEqual(['outer', 'text']);
  expect(result.after).toEqual(['outer', 'inner']);
});

test('canvas border and padding offset automatic geometry', async ({ page }) => {
  const result = await page.evaluate(async (html) => {
    document.body.innerHTML = html;
    const c = document.getElementById('c') as HTMLCanvasElement;
    c.style.cssText = 'padding:3px;border:2px solid black;width:200px;height:100px;box-sizing:content-box';
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
    const a = document.getElementById('a')!;
    c.getContext('2d')!.drawElementImage(a, 0, 0);
    const m = c.getElementTransform(a);
    const r = c.getBoundingClientRect();
    return { offset: [m.e, m.f], hit: document.elementFromPoint(r.left + 6, r.top + 6)?.id };
  }, BASIC);
  expect(result).toEqual({ offset: [5, 5], hit: 'a' });
});

test('drawn inputs receive clicks and typing', async ({ page }) => {
  const point = await page.evaluate(async () => {
    document.body.innerHTML = `
      <canvas id="c" width="400" height="200" content="drawable">
        <input id="i" drawable style="width:80px;height:20px;box-sizing:border-box">
      </canvas>`;
    const c = document.getElementById('c') as HTMLCanvasElement;
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
    c.getContext('2d')!.drawElementImage(document.getElementById('i')!, 200, 100);
    const r = c.getBoundingClientRect();
    return { x: r.left + 140, y: r.top + 60 };
  });
  await page.mouse.click(point.x, point.y);
  await page.keyboard.type('hello');
  const state = await page.evaluate(() => ({
    focused: document.activeElement?.id,
    value: (document.getElementById('i') as HTMLInputElement).value,
  }));
  expect(state).toEqual({ focused: 'i', value: 'hello' });
});

test('geometry methods validate their arguments', async ({ page }) => {
  const result = await page.evaluate(() => {
    const c = document.getElementById('c') as HTMLCanvasElement;
    const a = document.getElementById('a')!;
    const error = (fn: () => void) => {
      try {
        fn();
        return null;
      } catch (e) {
        return (e as Error).name;
      }
    };
    const other = document.createElement('canvas');
    other.setAttribute('content', 'drawable');
    const plain = document.createElement('div');
    document.querySelector('[data-hic-host]')!.append(plain);
    return {
      notElement: error(() => c.updateElementGeometry({} as Element)),
      wrongCanvas: error(() => other.updateElementGeometry(a)),
      notDrawable: error(() => c.updateElementGeometry(plain)),
      clearWrong: error(() => other.clearElementGeometry(a)),
      image: error(() => c.updateElementGeometry(c.captureElementImage(a), { canvasTransform: { e: 3 } })),
      viaImage: c.getElementTransform(a).e,
      foreign: c.getElementTransform(plain).isIdentity,
      ctor: new ElementGeometryUpdateEvent('elementgeometryupdate', { elements: [a] }).elements[0] === a,
    };
  });
  expect(result).toEqual({
    notElement: 'TypeError',
    wrongCanvas: 'InvalidStateError',
    notDrawable: 'InvalidStateError',
    clearWrong: 'InvalidStateError',
    image: null,
    viaImage: 3,
    foreign: true,
    ctor: true,
  });
});

test('OffscreenCanvas updates are batched and announced', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const c = document.getElementById('c') as HTMLCanvasElement;
    const a = document.getElementById('a')!;
    const b = document.getElementById('b')!;
    const offscreen = c.transferControlToOffscreen();
    const events: string[][] = [];
    c.addEventListener('elementgeometryupdate', (e) =>
      events.push((e as ElementGeometryUpdateEvent).elements.map((el) => el.id)),
    );
    offscreen.updateElementGeometry(a, { canvasTransform: new DOMMatrix().translate(10, 0) });
    offscreen.updateElementGeometry(b, { canvasTransform: new DOMMatrix().translate(20, 0) });
    const sync = c.getElementTransform(a).e;
    await Promise.resolve();
    await new Promise((r) => setTimeout(r));
    const applied = [c.getElementTransform(a).e, c.getElementTransform(b).e];
    offscreen.clearElementGeometry(a);
    await new Promise((r) => setTimeout(r));
    return { sync, applied, cleared: c.getElementTransform(a).isIdentity, events };
  });
  expect(result).toEqual({ sync: 0, applied: [10, 20], cleared: true, events: [['a', 'b'], ['a']] });
});

test('hover and active states are drawn, including on enclosing drawables', async ({ page }) => {
  const nextPaint = () =>
    page.evaluate(async () => {
      const c = document.getElementById('c') as HTMLCanvasElement;
      const e = await new Promise<CanvasPaintEvent>((r) => c.addEventListener('paint', r as EventListener, { once: true }));
      const ctx = c.getContext('2d', { willReadFrequently: true })!;
      ctx.reset();
      ctx.drawElementImage(document.getElementById('o')!, 0, 0);
      const px = (x: number, y: number) => Array.from(ctx.getImageData(x, y, 1, 1).data);
      return { changed: e.changedElements.map((el) => el.id).sort(), outer: px(150, 10) };
    });
  await page.evaluate(async () => {
    document.body.innerHTML = `
      <style>
        body { margin: 0 }
        #o:hover { background: rgb(0, 0, 255) !important }
        #a:hover { background: rgb(255, 0, 0) !important }
        #a:active { background: rgb(0, 255, 0) !important }
      </style>
      <canvas id="c" width="400" height="200" content="drawable" style="display:block;width:200px;height:100px">
        <div id="o" drawable style="width:100px;height:40px;background:rgb(0,0,0)">
          <button id="a" drawable style="display:block;width:40px;height:20px;border:0;padding:0;background:rgb(255,255,255)"></button>
        </div>
      </canvas>`;
    const c = document.getElementById('c') as HTMLCanvasElement;
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
    const ctx = c.getContext('2d')!;
    ctx.drawElementImage(document.getElementById('o')!, 0, 0);
    ctx.drawElementImage(document.getElementById('a')!, 0, 0);
  });
  const hovered = nextPaint();
  await page.mouse.move(10, 5);
  expect(await hovered).toEqual({ changed: ['a', 'o'], outer: [0, 0, 255, 255] });
  const pressed = page.evaluate(() =>
    new Promise<number[]>((resolve) => {
      const c = document.getElementById('c') as HTMLCanvasElement;
      c.addEventListener('paint', () => {
        const ctx = c.getContext('2d', { willReadFrequently: true })!;
        ctx.reset();
        ctx.drawElementImage(document.getElementById('a')!, 0, 0);
        resolve(Array.from(ctx.getImageData(20, 20, 1, 1).data));
      }, { once: true });
    }),
  );
  await page.mouse.down();
  expect(await pressed).toEqual([0, 255, 0, 255]);
  await page.mouse.up();
  // Repaints for the release may still be pending when the pointer leaves, so
  // wait (bounded) for a paint that drew the un-hovered state.
  const left = page.evaluate(
    () =>
      new Promise<number[]>((resolve) => {
        const c = document.getElementById('c') as HTMLCanvasElement;
        let last: number[] = [];
        const done = () => {
          c.removeEventListener('paint', onPaint);
          resolve(last);
        };
        const onPaint = () => {
          const ctx = c.getContext('2d', { willReadFrequently: true })!;
          ctx.reset();
          ctx.drawElementImage(document.getElementById('o')!, 0, 0);
          last = Array.from(ctx.getImageData(150, 10, 1, 1).data);
          if (last[2] === 0) done();
        };
        c.addEventListener('paint', onPaint);
        setTimeout(done, 2000);
      }),
  );
  await page.mouse.move(190, 90);
  expect(await left).toEqual([0, 0, 0, 255]);
});

/** Four 40×20 CSS px cells in a row; moving onto #a turns #b red through a sibling combinator. */
const HOVER_ROW = `
  <style>
    body { margin: 0 }
    #a:hover ~ #b { background: rgb(255, 0, 0) !important }
  </style>
  <canvas id="c" width="400" height="200" content="drawable" style="display:block;width:200px;height:100px">
    <div id="o" drawable style="display:flex;width:160px;height:20px;background:rgb(0,0,0)">
      <i id="a" style="width:40px;background:rgb(255,255,255)"></i>
      <i id="b" style="width:40px;background:rgb(0,0,255)"></i>
      <i id="p" style="width:40px"></i>
      <i id="q" style="width:40px"></i>
    </div>
  </canvas>`;

/** Sets up HOVER_ROW (plus `extra` markup) and counts the paints that redraw #o. */
async function hoverRow(page: import('@playwright/test').Page, extra = ''): Promise<void> {
  await page.evaluate(async (html) => {
    document.body.innerHTML = html;
    const c = document.getElementById('c') as HTMLCanvasElement;
    await new Promise((r) => c.addEventListener('paint', r, { once: true }));
    c.getContext('2d')!.drawElementImage(document.getElementById('o')!, 0, 0);
    const w = window as unknown as { snapshots: number; bPixel: () => number[] };
    w.snapshots = 0;
    c.addEventListener('paint', (e) => {
      if ((e as CanvasPaintEvent).changedElements.some((el) => el.id === 'o')) w.snapshots++;
    });
    w.bPixel = () => {
      const ctx = c.getContext('2d', { willReadFrequently: true })!;
      ctx.reset();
      ctx.drawElementImage(document.getElementById('o')!, 0, 0);
      return Array.from(ctx.getImageData(100, 10, 1, 1).data);
    };
  }, HOVER_ROW + extra);
}

const snapshots = (page: import('@playwright/test').Page) => page.evaluate(() => (window as unknown as { snapshots: number }).snapshots);

test('pointer moves that change no :hover match take no new snapshot', async ({ page }) => {
  await hoverRow(page);
  // #p and #q match no :hover rule, so moving among them changes nothing.
  await page.mouse.move(100, 10);
  await page.mouse.move(140, 10);
  await page.mouse.move(100, 10);
  await page.waitForTimeout(300);
  expect(await snapshots(page)).toBe(0);
  // Entering #a turns #b red, and leaving it turns #b back.
  await page.mouse.move(10, 10);
  await expect.poll(() => page.evaluate(() => (window as unknown as { bPixel: () => number[] }).bPixel())).toEqual([255, 0, 0, 255]);
  await page.mouse.move(100, 10);
  await expect.poll(() => page.evaluate(() => (window as unknown as { bPixel: () => number[] }).bPixel())).toEqual([0, 0, 255, 255]);
});

test('pointer moves still take snapshots when a stylesheet cannot be read', async ({ page, baseURL }) => {
  // A cross-origin stylesheet without CORS hides its :hover rules.
  const crossOrigin = new URL('/tests/browser/fixtures/plain.css', baseURL!.replace('localhost', '127.0.0.1')).href;
  await hoverRow(page, `<link rel="stylesheet" href="${crossOrigin}">`);
  await page.waitForFunction(() => [...document.styleSheets].some((s) => s.href?.includes('plain.css')));
  await page.mouse.move(100, 10);
  await page.mouse.move(140, 10);
  await expect.poll(() => snapshots(page)).toBeGreaterThan(0);
});
