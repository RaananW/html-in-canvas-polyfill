import { expect, test } from '@playwright/test';

// With native HTML-in-Canvas, install() without `force` must leave the
// browser's own API alone. Runs only in the `native` project.
test('install() defers to native support', async ({ page }, info) => {
  test.skip(info.project.name !== 'native', 'needs native HTML-in-Canvas');
  // Keep the native functions from before the fixture imports and installs the polyfill.
  await page.addInitScript(() => {
    (window as unknown as { __native: unknown }).__native = {
      drawElementImage: CanvasRenderingContext2D.prototype.drawElementImage,
      requestPaint: HTMLCanvasElement.prototype.requestPaint,
    };
  });
  await page.goto('/tests/browser/fixtures/index.html');
  await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready);
  const result = await page.evaluate(() => {
    const w = window as unknown as {
      __native: { drawElementImage: unknown; requestPaint: unknown };
      __status: { native: boolean; polyfilled: boolean };
      __polyfill: { install(): { native: boolean; polyfilled: boolean } };
    };
    // The fixture called install() without force; call it again to check the returned status directly.
    const again = w.__polyfill.install();
    return {
      present: typeof w.__native.drawElementImage === 'function' && typeof w.__native.requestPaint === 'function',
      first: { native: w.__status.native, polyfilled: w.__status.polyfilled },
      again: { native: again.native, polyfilled: again.polyfilled },
      sameDraw: CanvasRenderingContext2D.prototype.drawElementImage === w.__native.drawElementImage,
      samePaint: HTMLCanvasElement.prototype.requestPaint === w.__native.requestPaint,
    };
  });
  expect(result.present).toBe(true);
  expect(result.first).toEqual({ native: true, polyfilled: false });
  expect(result.again).toEqual({ native: true, polyfilled: false });
  expect(result.sameDraw).toBe(true);
  expect(result.samePaint).toBe(true);
});
