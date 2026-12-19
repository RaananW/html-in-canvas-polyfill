# @underglass/html-in-canvas-polyfill

[![npm](https://img.shields.io/npm/v/@underglass/html-in-canvas-polyfill)](https://www.npmjs.com/package/@underglass/html-in-canvas-polyfill)

An open-source, engine-agnostic polyfill for the WICG
[HTML-in-Canvas](https://github.com/WICG/html-in-canvas) proposal. It aims to
work as well as possible in browsers without native support, and it documents
its limitations clearly.

> **Status:** phases 1 (core 2D), 2 (element geometry), 3 (WebGL and
> WebGPU), 4 (fidelity), and 5 (testing) are done. `content="drawable"`, `paint`, `requestPaint()`,
> `drawElementImage`, `captureElementImage`, and `getElementImageDefaultSize`
> work in Chromium, WebKit, and Firefox, and are checked against native
> Chromium. `updateElementGeometry`, `clearElementGeometry`, and
> `getElementTransform` make drawn elements clickable and focusable where
> they're drawn. `texElementSubImage2D` and `drawElementImageToTexture` upload
> elements to WebGL and WebGPU textures. Snapshots include `:hover` and
> `:active`, open shadow trees, form state, the selection highlight, and a
> blinking caret. The WICG demos and Strata components are compared with
> native Chromium, [Underglass](https://github.com/RaananW/underglass) and
> the WICG WebGPU jelly slider run through the polyfill, and perf budgets guard paint latency. See
> [docs/PLAN.md](docs/PLAN.md) and [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## Why not html2canvas or dom-to-image?

Libraries such as html2canvas and dom-to-image turn an element into an image
through their own API, when you ask for one. This package is a polyfill for
the proposed standard instead:

- **Same API as the proposal.** You write code against the WICG API
  (`content="drawable"`, the `paint` event, `requestPaint()`,
  `drawElementImage`, and the rest listed under [Goals](#goals)). The same code
  runs on the native implementation where a browser has it.
- **Nothing to remove later.** Where the browser supports HTML-in-Canvas
  natively, the polyfill does nothing.
- **Drawn elements stay live.** Elements drawn into the canvas remain
  clickable and focusable where they're drawn, through element geometry, and
  are drawn again when they change.
- **Not a screenshot library.** It draws children of a `content="drawable"`
  canvas, not arbitrary parts of the page. If you need a one-off image of any
  element, a screenshot library is the better fit.

It has real limits: snapshots lag DOM changes by a few frames, some content
(cross-origin resources without CORS, iframes, video) isn't drawn, and canvas
children are moved into a sibling host element. All of them are listed in
[docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## Usage

```sh
npm install @underglass/html-in-canvas-polyfill
```

```js
import '@underglass/html-in-canvas-polyfill/auto';
```

or, with control over installation:

```js
import { install } from '@underglass/html-in-canvas-polyfill';

const status = install(); // { native, polyfilled, nativeShape, version, limitations }
```

A `<script>` build is also available: `dist/html-in-canvas-polyfill.iife.js`
(`@underglass/html-in-canvas-polyfill/iife`).
In every case the polyfill does nothing when the browser supports
HTML-in-Canvas natively. `install({ force: true })` overrides that for
testing.

Native support comes in two shapes, and `status.nativeShape` says which one
the browser has:

- `'current'`: the current spec's API, including `captureElementImage`.
  `limitations` is empty.
- `'legacy'`: only the older origin-trial API, as in Chrome builds with the
  trial or the flag up to about Chrome 156. These have `requestPaint` and
  `drawElementImage` but not the current names (`captureElementImage`,
  `texElementSubImage2D`, `content="drawable"`, …). The polyfill still leaves
  the native API alone, since both would patch the same prototypes;
  `native` is `true`, `polyfilled` is `false`, and `limitations` has one line
  saying the current names are missing. Such pages get the current API once
  the browser updates. `hasNativeSupport()` returns `false` here.
- `'none'`: no native API; the polyfill installs.

```html
<canvas id="canvas" content="drawable">
  <form id="form" drawable>…</form>
</canvas>
<script type="module">
  const canvas = document.getElementById('canvas');
  const ctx = canvas.getContext('2d');
  canvas.onpaint = () => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawElementImage(document.getElementById('form'), 0, 0);
  };
</script>
```

An `ElementImage` from `captureElementImage()` can be transferred to a worker
with `postMessage(message, [image])`, as natively. Two imports make that work
in the polyfill, and both do nothing where the browser supports the API
natively.

The page needs the messaging entry. It wraps `postMessage`,
`structuredClone` and `MessageEvent.data`, and adds about 1.1 KB min+gzip, so
the main entry leaves it out. `/auto` and the `<script>` build include it.
Without it, transferring an `ElementImage` throws `DataCloneError`:

```js
import { install } from '@underglass/html-in-canvas-polyfill';
import '@underglass/html-in-canvas-polyfill/messaging';

install();
```

The worker needs the worker entry, to receive images and to draw or upload
them:

```js
// In a module worker. Classic workers: importScripts('…/html-in-canvas-polyfill.worker.iife.js').
import '@underglass/html-in-canvas-polyfill/worker';

self.onmessage = ({ data }) => {
  ctx.drawElementImage(data.image, 0, 0); // ctx: the 2D context of a transferred OffscreenCanvas
};
```

See [docs/WORKERS.md](docs/WORKERS.md) and the
[Workers section of the limitations](docs/LIMITATIONS.md#workers).

The polyfill moves canvas children into a sibling host element. If a
framework renders those children, render them into
`<div data-hic-host>` right after the canvas instead. See
[docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## Development

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test   # static checks and unit tests
pnpm test:browser                          # builds, then runs Playwright
pnpm build && pnpm serve                   # http://localhost:4173/examples/strata/
pnpm bench                                 # builds, then benchmarks snapshot cost
```

`pnpm bench` runs the workloads in `bench/workloads.mjs` (a form, a 1,000-row
list, a hover grid, a theme switch, a transition in a large layer, and the
WICG demos) and reports snapshots taken, their main-thread time, input to
paint latency and long tasks. Its options are listed at the top of
`scripts/bench.mjs`: `--browser`, `--runs`, `--dist` to compare another
build, and `--external` for the Underglass demos. Each snapshot is also an
`html-in-canvas snapshot` user timing, visible in the browser's performance
panel.

The Playwright project `native` runs the conformance tests against Chromium
with `--enable-blink-features=CanvasDrawElement`, and checks that `install()`
leaves the native API in place. The other projects run the same tests against
the polyfill. Chrome 157 ships HTML-in-Canvas, so the flag is needed only while
Playwright's bundled Chromium is older than 157. Once it is 157 or later, empty
`NATIVE_FLAGS` in `tests/browser/helpers.ts` to drop the flag. When Chrome Canary is installed (macOS
default path, or set `CANARY_PATH`), the `canary` project runs Underglass and
the WICG jelly slider on the full native API and compares each with the
polyfill in the same browser.

## Goals

- Implement the spec API surface: `content="drawable"`, `drawable`, `paint` /
  `requestPaint()`, `drawElementImage`, `captureElementImage`,
  `texElementSubImage2D`, `drawElementImageToTexture`, and element geometry.
- Never override native support. Chrome 157 and later have it, and the
  `native` test project checks that `install()` leaves it alone.
- Work with any engine or plain 2D canvas, WebGL and WebGPU.
- Keep limitations explicit. They're listed in
  [docs/LIMITATIONS.md](docs/LIMITATIONS.md).

## License

MIT
