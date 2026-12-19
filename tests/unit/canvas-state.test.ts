import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanvasPaintEvent } from '../../src/paint/event';
import type { SnapshotResult } from '../../src/snapshot/serializer';

interface PendingCapture {
  el: Element;
  resolve(tag: string): { bitmap: ImageBitmap; close: ReturnType<typeof vi.fn> };
  reject(err: Error): void;
}

const captures: PendingCapture[] = [];

vi.mock('../../src/snapshot/serializer.js', () => ({
  StyleCache: class {
    read = 0;
    reused = 0;
    containers: Element[] = [];
    reusedList: Array<[Element, string | null]> = [];
    check() {
      return true;
    }
    delete() {}
  },
  snapshot(el: Element): Promise<SnapshotResult> {
    return new Promise<SnapshotResult>((resolve, reject) => {
      captures.push({
        el,
        resolve(tag: string) {
          const close = vi.fn();
          const bitmap = { close, tag } as unknown as ImageBitmap;
          resolve({ bitmap, width: 100, height: 40, cssWidth: 50, cssHeight: 20 });
          return { bitmap, close };
        },
        reject,
      });
    });
  },
}));

const { CanvasState, unshimParent } = await import('../../src/host/canvas-state.js');

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function setup(innerHTML: string) {
  document.body.innerHTML = `<canvas id="c" width="200" height="100" content="drawable">${innerHTML}</canvas>`;
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  const paints: Array<{ changed: string[]; tags: Record<string, string | undefined> }> = [];
  const state = new CanvasState(canvas, {
    schedule: vi.fn(),
    onError: vi.fn(),
    sheetFor: () => null,
  });
  // happy-dom builds event paths from the public `parentNode`, which auto mode
  // points at the canvas; browsers dispatch through the real tree (the host).
  for (const child of state.host.children) unshimParent(child);
  canvas.addEventListener('paint', (e) => {
    const tags: Record<string, string | undefined> = {};
    for (const [el, rec] of state.snapshots) {
      tags[el.id] = (rec.bitmap as unknown as { tag?: string } | null)?.tag;
    }
    paints.push({
      changed: (e as CanvasPaintEvent).changedElements.map((el) => el.id),
      tags,
    });
  });
  return { canvas, state, paints };
}

afterEach(() => {
  captures.length = 0;
  document.body.innerHTML = '';
});

describe('CanvasState.requestPaint() snapshot barrier', () => {
  it('waits for an in-flight capture of an already-captured drawable before dispatching paint', async () => {
    const { state, paints } = setup('<div id="a" drawable></div>');
    const a = document.getElementById('a')!;
    try {
      // Initial capture and paint.
      state.tick();
      expect(captures).toHaveLength(1);
      captures.shift()!.resolve('v1');
      await flush();
      state.tick();
      expect(paints).toEqual([{ changed: ['a'], tags: { a: 'v1' } }]);

      // Same-task mutation + requestPaint() while `a` already has committed snapshot v1.
      state.markNode(a);
      state.requestPaint();
      state.tick();
      expect(captures).toHaveLength(1);
      // Must not dispatch an intermediate paint with changedElements: [] and stale v1.
      expect(paints).toHaveLength(1);

      captures.shift()!.resolve('v2');
      await flush();
      state.tick();
      expect(paints).toHaveLength(2);
      expect(paints[1]).toEqual({ changed: ['a'], tags: { a: 'v2' } });
    } finally {
      state.destroy();
    }
  });

  it('waits for a queued #redo capture instead of committing the superseded snapshot', async () => {
    const { state, paints } = setup('<div id="a" drawable></div>');
    const a = document.getElementById('a')!;
    try {
      // Initial capture.
      state.tick();
      captures.shift()!.resolve('v1');
      await flush();
      state.tick();
      expect(paints).toHaveLength(1);

      // Mutation 1 starts an in-flight capture.
      state.markNode(a);
      state.tick();
      expect(captures).toHaveLength(1);
      const superseded = captures.shift()!;

      // Mutation 2 + requestPaint() while Mutation 1 is still in flight -> queued in #redo.
      state.markNode(a);
      state.requestPaint();
      state.tick();
      expect(captures).toHaveLength(0);
      expect(paints).toHaveLength(1);

      // Superseded capture resolves first; next tick starts the fresh #redo capture and must NOT paint v2.
      const { close: supersededClose } = superseded.resolve('v2-stale');
      await flush();
      state.tick();
      expect(captures).toHaveLength(1);
      expect(paints).toHaveLength(1);

      // Fresh #redo capture resolves -> releases superseded bitmap and paints v3 on first paint.
      captures.shift()!.resolve('v3-fresh');
      await flush();
      expect(supersededClose).toHaveBeenCalledOnce();
      state.tick();
      expect(paints).toHaveLength(2);
      expect(paints[1]).toEqual({ changed: ['a'], tags: { a: 'v3-fresh' } });
    } finally {
      state.destroy();
    }
  });

  it('holds earlier #ready snapshots from another drawable so requestPaint is not consumed with stale pixels', async () => {
    const { state, paints } = setup('<div id="a" drawable></div><div id="b" drawable></div>');
    const a = document.getElementById('a')!;
    const b = document.getElementById('b')!;
    try {
      // Initial captures.
      state.tick();
      expect(captures).toHaveLength(2);
      captures.shift()!.resolve('a1');
      captures.shift()!.resolve('b1');
      await flush();
      state.tick();
      expect(paints).toHaveLength(1);

      // `b` finishes a capture and sits in #ready before the next tick.
      state.markNode(b);
      state.tick();
      captures.shift()!.resolve('b2');
      await flush();

      // Before `b`'s #ready snapshot is painted, `a` mutates and caller calls requestPaint().
      state.markNode(a);
      state.requestPaint();
      state.tick();
      expect(captures).toHaveLength(1);
      // Must hold `b`'s #ready snapshot instead of firing paint with stale `a1`.
      expect(paints).toHaveLength(1);

      captures.shift()!.resolve('a2');
      await flush();
      state.tick();
      expect(paints).toHaveLength(2);
      expect(paints[1]!.changed.slice().sort()).toEqual(['a', 'b']);
      expect(paints[1]!.tags).toEqual({ a: 'a2', b: 'b2' });
    } finally {
      state.destroy();
    }
  });

  it('is not starved by an unrelated continuously animating drawable', async () => {
    const { state, paints } = setup('<div id="spin" drawable></div><div id="a" drawable></div>');
    const spin = document.getElementById('spin')!;
    const a = document.getElementById('a')!;
    // Simulate a continuously running CSS animation on #spin.
    (spin as unknown as { getAnimations: () => Array<{ playState: string }> }).getAnimations = () => [{ playState: 'running' }];
    try {
      state.tick();
      captures.shift()!.resolve('s1');
      captures.shift()!.resolve('a1');
      await flush();
      state.tick();
      expect(paints).toHaveLength(1);

      // Enter #animating on #spin.
      spin.dispatchEvent(new Event('animationstart', { bubbles: true }));
      state.tick();
      // #spin starts an animation-only capture.
      expect(captures).toHaveLength(1);
      expect(captures[0]!.el).toBe(spin);

      // Calling requestPaint() while #spin's animation-only capture is in flight does not hang.
      state.requestPaint();
      state.tick();
      expect(paints).toHaveLength(2);
      expect(paints[1]).toEqual({ changed: [], tags: { spin: 's1', a: 'a1' } });

      // Mutating `a` + requestPaint() while #spin keeps animating still waits for `a` and paints once `a` finishes.
      state.markNode(a);
      state.requestPaint();
      state.tick();
      expect(captures).toHaveLength(2);
      expect(paints).toHaveLength(2);

      // Resolve `a` while #spin's animation capture is STILL in flight.
      captures.pop()!.resolve('a2');
      await flush();
      state.tick();
      expect(paints).toHaveLength(3);
      expect(paints[2]).toEqual({ changed: ['a'], tags: { spin: 's1', a: 'a2' } });

      // Clean up remaining in-flight capture on #spin.
      captures.shift()!.resolve('s2');
      await flush();
    } finally {
      state.destroy();
    }
  });
});
