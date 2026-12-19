import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Only the detection is under test: patching and the runtime are stubbed.
const { patch, unpatch, start, stop } = vi.hoisted(() => ({
  patch: vi.fn(),
  unpatch: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
}));

vi.mock('../../src/api.js', () => ({ patch, unpatch }));
vi.mock('../../src/runtime.js', () => ({ start, stop }));
vi.mock('../../src/snapshot/bitmap.js', () => ({ snapshotsTaint: () => false }));
vi.mock('../../src/host/canvas-state.js', () => ({ snapshotSettings: { incremental: true } }));

type Shape = 'current' | 'legacy' | 'none';

// The DOM test environment may not define a 2D context class; the detection only needs its prototype.
if (typeof CanvasRenderingContext2D === 'undefined') {
  vi.stubGlobal('CanvasRenderingContext2D', class CanvasRenderingContext2D {});
}

const canvasProto = HTMLCanvasElement.prototype as unknown as Record<string, unknown>;
const ctxProto = CanvasRenderingContext2D.prototype as unknown as Record<string, unknown>;
const added: Array<[Record<string, unknown>, string]> = [];

function fake(target: Record<string, unknown>, name: string): void {
  if (name in target) return;
  Object.defineProperty(target, name, { value: () => {}, configurable: true, writable: true });
  added.push([target, name]);
}

/** Fakes the browser's native API in the given shape. */
function fakeNative(shape: Shape): void {
  if (shape === 'none') return;
  // Both names existed in the origin-trial API too.
  fake(canvasProto, 'requestPaint');
  fake(ctxProto, 'drawElementImage');
  if (shape === 'current') fake(canvasProto, 'captureElementImage');
}

async function load() {
  vi.resetModules();
  return import('../../src/index.js');
}

beforeEach(() => {
  for (const name of ['requestPaint', 'captureElementImage']) expect(name in canvasProto).toBe(false);
  expect('drawElementImage' in ctxProto).toBe(false);
});

afterEach(() => {
  for (const [target, name] of added.splice(0)) delete target[name];
  vi.clearAllMocks();
});

describe('native API shape', () => {
  it('leaves the current native API alone and reports it with no limitations', async () => {
    fakeNative('current');
    const { install, getStatus, hasNativeSupport } = await load();
    expect(hasNativeSupport()).toBe(true);
    install();
    expect(patch).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(getStatus()).toMatchObject({ native: true, polyfilled: false, nativeShape: 'current', limitations: [] });
  });

  it('leaves the old origin-trial API alone and reports it as legacy with one limitation', async () => {
    fakeNative('legacy');
    const { install, getStatus, hasNativeSupport } = await load();
    expect(hasNativeSupport()).toBe(false);
    install();
    expect(patch).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    const status = getStatus();
    expect(status).toMatchObject({ native: true, polyfilled: false, nativeShape: 'legacy' });
    expect(status.limitations).toHaveLength(1);
    expect(status.limitations[0]).toMatch(/origin-trial/);
    expect(status.limitations[0]).toMatch(/captureElementImage/);
  });

  it('installs the polyfill when there is no native API', async () => {
    fakeNative('none');
    const { install, getStatus, hasNativeSupport } = await load();
    expect(hasNativeSupport()).toBe(false);
    install();
    expect(patch).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    const status = getStatus();
    expect(status).toMatchObject({ native: false, polyfilled: true, nativeShape: 'none' });
    expect(status.limitations.length).toBeGreaterThan(0);
  });

  it('reports the legacy shape again after uninstalling a forced install', async () => {
    fakeNative('legacy');
    const { install, uninstall, getStatus } = await load();
    install({ force: true });
    expect(patch).toHaveBeenCalledOnce();
    expect(getStatus()).toMatchObject({ native: true, polyfilled: true, nativeShape: 'legacy' });
    uninstall();
    expect(unpatch).toHaveBeenCalledOnce();
    expect(getStatus()).toMatchObject({ native: true, polyfilled: false, nativeShape: 'legacy' });
    expect(getStatus().limitations).toHaveLength(1);
  });
});
