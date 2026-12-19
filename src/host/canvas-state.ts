import { composedParent, computedStyle, HOST_ATTR, isElement, px, realParent, reverseTreeOrder, TEXT_LAYOUT_PROPS } from '../dom.js';
import { Geometry } from '../geometry/state.js';
import { CanvasPaintEvent } from '../paint/event.js';
import { SnapshotRecord } from '../snapshot/record.js';
import { changedMatches, type PageRules, pageRules, sameSignature, type Signature, stateSignature } from '../snapshot/selectors.js';
import { deepActiveElement, selectionRange, textControl } from '../snapshot/selection.js';
import { snapshot, StyleCache } from '../snapshot/serializer.js';

export type HostMode = 'auto' | 'authoring';

/** Owning state of every live host element, for nearest-canvas lookups. */
const hostStates = new WeakMap<Element, CanvasState>();

/** Inherited properties copied from the canvas so the host behaves as if the content were still inside it. */
const INHERITED_FROM_CANVAS = [
  ...TEXT_LAYOUT_PROPS,
  ...'color text-shadow writing-mode visibility cursor color-scheme accent-color caret-color -webkit-font-smoothing'.split(' '),
];

/**
 * Static layout styles keeping the invisible host aligned over the canvas
 * content box. `filter`, not `opacity: 0`: natively the children are visible to
 * `checkVisibility({ opacityProperty: true })`, and an `opacity: 0` ancestor
 * would make every one of them report hidden.
 */
const HOST_STATIC =
  'box-sizing:content-box;margin:0px;padding:0px;border:none;filter:opacity(0);pointer-events:none;overflow:clip;display:block;transform:none';

/** Native caret blink half-period. */
const CARET_BLINK_MS = 500;

/**
 * A running animation redraws natively every frame. Re-serializing a drawable
 * that often can take the whole main thread when the drawable is large (an
 * 18 px spinner in a 500-element panel took the page to 4 frames a second), so
 * captures that only follow a running animation wait this many times their
 * measured cost after the previous one, keeping them to about a quarter of the
 * main thread. Cheap drawables still capture every frame. Real changes (input,
 * mutations, hover, the animation's end) are captured at once.
 */
const ANIMATION_CAPTURE_SPACING = 3;
/** Milliseconds of idle time each slice of the re-check of reused styles may take. */
const RECHECK_SLICE_MS = 4;

/** Incremental snapshots (docs/INCREMENTAL.md); install({ incremental: false }) turns them off. */
export const snapshotSettings = { incremental: true };

/** What a drawable's last snapshot was taken against. */
interface CaptureContext {
  signature: Signature;
  /** The page rules' key: stylesheets added, removed or edited at the top level. */
  key: string;
  viewport: string;
  /** With container queries: each query container's size, in and above the drawable. */
  containers?: string;
}

/** The sizes of `list`, as getComputedStyle reports them (used, unrounded px). */
function sizes(list: Element[]): string {
  return list.map((e) => {
    const cs = computedStyle(e);
    return `${cs.width}x${cs.height}`;
  }).join();
}

export interface StateCallbacks {
  schedule(): void;
  onError(error: unknown): void;
  /** The polyfill stylesheet of a document or shadow root, injecting it if needed. */
  sheetFor(root: Node): CSSStyleSheet | null;
}

export class CanvasState {
  readonly host: HTMLElement;
  readonly mode: HostMode;
  readonly #hostStyleBackup: string | null;
  /** Committed snapshots: the ones drawElementImage uses. */
  readonly snapshots = new Map<Element, SnapshotRecord>();
  /** Finished snapshots waiting for the next paint event, with the batch tick they started in. */
  readonly #ready = new Map<Element, [SnapshotRecord, number]>();
  readonly #dirty = new Set<Element>();
  /**
   * Captures in flight, mapped to the tick they started in. Captures started
   * together are painted together, like native's single paint per frame.
   */
  readonly #inFlight = new Map<Element, number>();
  #ticks = 0;
  readonly #redo = new Set<Element>();
  readonly #animating = new Set<Element>();
  /** Drawables a pointer entered or left, checked for :hover changes on the next tick. */
  readonly #hoverChecks = new Set<Element>();
  readonly #captured = new WeakMap<Element, CaptureContext>();
  /** Styles kept between snapshots; null when incremental snapshots are off. */
  readonly #styleCache = snapshotSettings.incremental ? new StyleCache() : null;
  /**
   * Per drawable, the elements whose subtrees may have new styles since its
   * last snapshot, from DOM changes; 'all' when anything may have changed.
   */
  readonly #styleChanges = new Map<Element, Set<Element> | 'all'>();
  /** Per drawable, what its last snapshot reused, still to re-check in idle time. */
  readonly #recheck = new Map<Element, Array<[Element, string | null]>>();
  #cancelRecheck: (() => void) | null = null;
  /** Per drawable, the query containers it and its ancestors had at its last snapshot. */
  readonly #queryContainers = new WeakMap<Element, Element[]>();
  /** Main-thread timestamp before which an animating drawable skips its next capture. */
  readonly #nextCapture = new Map<Element, number>();
  readonly #observed = new Set<Element>();
  #allDirty = true;
  /** Whether requestPaint() is pending; 'new' records a wait barrier on the next tick. */
  #paintRequest: 'none' | 'new' | 'waiting' = 'none';
  /** Captures a pending requestPaint() must wait for, mapped to the minimum batch tick required. */
  readonly #paintWait = new Map<Element, number>();
  /** In-flight captures started only for a running animation, not a DOM or style change. */
  readonly #animationCaptures = new Set<Element>();
  #structureChanged = true;
  readonly #resizeObserver: ResizeObserver;
  readonly #abort = new AbortController();
  /** Drawables in the last selection, which need a redraw when it moves. */
  readonly #selected = new Set<Element>();
  /** Committed records whose caret blink phase flipped since the last paint. */
  readonly #blinked = new Set<Element>();
  /** Per-drawable collections cleared when a drawable is removed or the host is destroyed. */
  readonly #stores: ReadonlyArray<{ delete(el: Element): unknown; clear(): void }> = [
    this.#observed, this.snapshots, this.#ready, this.#animating,
    this.#nextCapture, this.#styleChanges, this.#recheck, this.#dirty, this.#redo,
    this.#paintWait, this.#hoverChecks, this.#selected, this.#blinked,
  ];
  #blinkTimer: ReturnType<typeof setInterval> | undefined;
  readonly geometry: Geometry;
  #scaleX = 1;
  #scaleY = 1;
  contentWidth = 0;
  contentHeight = 0;
  /** The content-box origin relative to the canvas border box, in CSS pixels. */
  contentLeft = 0;
  contentTop = 0;
  #hostLeft = 0;
  #hostTop = 0;
  readonly #callbacks: StateCallbacks;

  constructor(readonly canvas: HTMLCanvasElement, callbacks: StateCallbacks) {
    this.#callbacks = callbacks;
    const authoring = findAuthoringHost(canvas);
    this.mode = authoring ? 'authoring' : 'auto';
    this.host = authoring ?? canvas.ownerDocument.createElement('div');
    this.#hostStyleBackup = authoring ? authoring.getAttribute('style') : null;
    if (!authoring) {
      this.host.setAttribute(HOST_ATTR, '');
      canvas.after(this.host);
      this.adoptChildren();
      Object.defineProperties(canvas, childShims(canvas, this.host));
    }
    hostStates.set(this.host, this);
    this.geometry = new Geometry({
      host: this.host,
      owns: (el) => this.isDrawable(el) && nearestState(el) === this,
      contentOrigin: () => ({ x: this.contentLeft, y: this.contentTop }),
      sheetFor: (root) => this.#callbacks.sheetFor(root),
    });

    // Observation always reports an initial size; only real changes matter.
    const sizes = new WeakMap<Element, string>();
    this.#resizeObserver = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const box = entry.borderBoxSize?.[0];
        const size = box ? `${box.inlineSize}x${box.blockSize}` : `${entry.contentRect.width}x${entry.contentRect.height}`;
        const previous = sizes.get(entry.target);
        sizes.set(entry.target, size);
        if (previous === undefined || previous === size) continue;
        changed = true;
        if (entry.target === this.canvas) this.#invalidateAll();
        else this.#markWithAncestors(entry.target);
      }
      if (changed) this.#callbacks.schedule();
    });
    this.#resizeObserver.observe(canvas);

    const opts = { capture: true, signal: this.#abort.signal };
    const on = (types: string[], fn: (el: Element) => void) => {
      const listener: EventListener = (e) => {
        if (isElement(e.target)) fn(e.target);
      };
      for (const type of types) this.host.addEventListener(type, listener, opts);
    };
    // :hover, :active and :focus-within also match the target's ancestors,
    // which may be enclosing drawables.
    const markInto = (into: Set<Element>) => (el: Element) => {
      this.#markWithAncestors(el, into);
      this.#callbacks.schedule();
    };
    on(['input', 'change', 'scroll', 'load', 'error', 'toggle'], (el) => this.markNode(el));
    on(['focusin', 'focusout', 'pointerdown', 'pointerup', 'pointercancel'], markInto(this.#dirty));
    // Most pointer moves change no :hover match; those are checked on the next tick.
    on(['pointerover', 'pointerout'], markInto(this.#hoverChecks));
    // An animation's target has new styles when it starts, and again when it
    // ends (getAnimations no longer lists it then).
    on(['animationstart', 'transitionrun'], (el) => {
      const d = this.#drawableFor(el);
      if (d) this.#animating.add(d);
      this.markStyle(el);
      this.#callbacks.schedule();
    });
    on(['animationend', 'transitionend', 'animationcancel', 'transitioncancel'], (el) => {
      this.markNode(el);
      this.markStyle(el);
    });
    canvas.ownerDocument.addEventListener('selectionchange', () => this.#selectionChanged(), opts);

    for (const d of HOST_STATIC.split(';')) {
      const [k, v] = d.split(':');
      this.host.style.setProperty(k!, v!, 'important');
    }
    this.#layoutHost();
    this.#callbacks.schedule();
  }

  /** Auto mode: canvas children become children of the host, in order. */
  adoptChildren(): void {
    if (this.mode !== 'auto' || !this.canvas.firstChild) return;
    const { canvas, host } = this;
    const move = (host as Partial<Pick<HTMLElement, 'moveBefore'>>).moveBefore;
    for (let child = canvas.firstChild; child; child = canvas.firstChild) {
      // `moveBefore` keeps focus, iframes and animations alive across the move.
      try {
        if (move) move.call(host, child, null);
        else host.appendChild(child);
      } catch {
        host.appendChild(child);
      }
      shimParent(child, canvas, host);
    }
    this.#structureChanged = true;
    this.#allDirty = true;
  }

  get #legacy(): boolean {
    return this.canvas.hasAttribute('layoutsubtree') && !this.canvas.hasAttribute('content');
  }

  isDrawable(el: Element): boolean {
    if (el.hasAttribute('drawable')) return true;
    // The legacy `layoutsubtree` API made every child drawable.
    return this.#legacy && realParent(el) === this.host;
  }

  /** The nearest drawable at or above `node` within this host, or null. */
  #drawableFor(node: Node | null): Element | null {
    for (let n = node; n && n !== this.host; n = composedParent(n)) {
      if (isElement(n) && this.isDrawable(n)) return n;
    }
    return null;
  }

  #drawables(): Element[] {
    const found: Element[] = [];
    const visit = (root: ParentNode) => {
      for (const el of root.querySelectorAll('*')) {
        if (this.isDrawable(el) && nearestState(el) === this) found.push(el);
        if (el.shadowRoot) visit(el.shadowRoot);
      }
    };
    visit(this.host);
    return found;
  }

  markNode(node: Node): void {
    const d = this.#drawableFor(node);
    if (d) this.#dirty.add(d);
    else this.#allDirty = true;
    this.#callbacks.schedule();
  }

  /** A change on `el` itself can affect inherited styles of nested drawables too. */
  markSubtree(el: Element): void {
    this.markNode(el);
    for (const d of this.#observed) if (el.contains(d)) this.#dirty.add(d);
  }

  #markWithAncestors(el: Element, into = this.#dirty): void {
    for (let d = this.#drawableFor(el); d; d = this.#drawableFor(composedParent(d))) into.add(d);
  }

  /** Redraws the drawables a selection or caret left and the ones it entered. */
  #selectionChanged(): void {
    const now = new Set<Element>();
    const range = selectionRange();
    // Text controls keep their selection out of the document selection.
    const control = textControl(deepActiveElement());
    const d = control && this.#drawableFor(control);
    if (d) now.add(d);
    if (range && !range.collapsed) {
      for (const d of this.#observed) if (range.intersectsNode(d)) now.add(d);
    } else if (range && this.host.contains(range.startContainer)) {
      // Only editing hosts draw a collapsed selection (the caret).
      const parent = isElement(range.startContainer) ? range.startContainer : range.startContainer.parentElement;
      const d = parent instanceof HTMLElement && parent.isContentEditable ? this.#drawableFor(parent) : null;
      if (d) now.add(d);
    }
    for (const d of this.#selected) this.#dirty.add(d);
    this.#selected.clear();
    for (const d of now) {
      this.#dirty.add(d);
      this.#selected.add(d);
    }
    if (this.#dirty.size > 0) this.#callbacks.schedule();
  }

  /** Restarts the caret blink, visible first, while any committed snapshot has a caret. */
  #restartBlink(): void {
    clearInterval(this.#blinkTimer);
    this.#blinkTimer = undefined;
    let hasCaret = false;
    for (const record of this.snapshots.values()) {
      record.caretHidden = false;
      if (record.caretOff) hasCaret = true;
    }
    if (!hasCaret) return;
    const flip = (el: Element, record: SnapshotRecord) => {
      record.caretHidden = !record.caretHidden;
      this.#blinked.add(el);
      this.#callbacks.schedule();
    };
    this.#blinkTimer = setInterval(() => {
      for (const [el, record] of this.snapshots) {
        const off = record.caretOff;
        if (!off) continue;
        if (typeof off !== 'function') flip(el, record);
        else {
          record.caretOff = null;
          void off().then(
            (bmp) => (this.snapshots.get(el) === record ? ((record.caretOff = bmp), flip(el, record)) : bmp.close()),
            () => {},
          );
        }
      }
    }, CARET_BLINK_MS);
  }

  #invalidateAll(): void {
    this.#allDirty = true;
    for (const d of this.#observed) this.#styleChanges.set(d, 'all');
  }

  markAll(): void {
    this.#invalidateAll();
    this.#callbacks.schedule();
  }

  /**
   * An attribute or child-list change on `el`: its subtree may have new
   * styles, and so may its following siblings' through + and ~.
   */
  markStyle(el: Element): void {
    let siblings: boolean | undefined;
    for (const d of this.#observed) {
      const changes = this.#styleChanges.get(d);
      if (changes === 'all') continue;
      if (d === el || d.contains(el)) {
        if (changes) changes.add(el);
        else this.#styleChanges.set(d, new Set([el]));
      } else if (el.contains(d)) {
        this.#styleChanges.set(d, 'all');
      } else if (realParent(el)?.contains(d) && (siblings ??= pageRules(el.ownerDocument)?.siblings ?? true)) {
        // A sibling of an element containing the drawable.
        this.#styleChanges.set(d, 'all');
      }
    }
  }

  markStructure(): void {
    this.#structureChanged = true;
    this.#callbacks.schedule();
  }

  requestPaint(): void {
    this.#paintRequest = 'new';
    this.#callbacks.schedule();
  }

  /** The canvas content box in CSS pixels and the CSS-to-grid scale. */
  measure(cs = computedStyle(this.canvas)) {
    const canvas = this.canvas;
    const padL = px(cs.paddingLeft);
    const padT = px(cs.paddingTop);
    const width = Math.max(0, canvas.clientWidth - padL - px(cs.paddingRight));
    const height = Math.max(0, canvas.clientHeight - padT - px(cs.paddingBottom));
    const scaleX = width > 0 ? canvas.width / width : 1;
    const scaleY = height > 0 ? canvas.height / height : 1;
    return { padL, padT, width, height, scaleX, scaleY };
  }

  /** Sizes and positions the host over the canvas content box. */
  #layoutHost(): void {
    const canvas = this.canvas;
    const cs = computedStyle(canvas);
    const { padL, padT, width, height, scaleX, scaleY } = this.measure(cs);
    if (scaleX !== this.#scaleX || scaleY !== this.#scaleY || width !== this.contentWidth || height !== this.contentHeight) {
      this.#invalidateAll();
    }
    this.#scaleX = scaleX;
    this.#scaleY = scaleY;
    this.contentWidth = width;
    this.contentHeight = height;
    this.contentLeft = canvas.clientLeft + padL;
    this.contentTop = canvas.clientTop + padT;

    const style = this.host.style;
    // Only write changed values: every style write queues a mutation record.
    const set = (name: string, value: string, important = true) => {
      if (style.getPropertyValue(name) !== value || (style.getPropertyPriority(name) === 'important') !== important) {
        style.setProperty(name, value, important ? 'important' : '');
      }
    };
    const position = cs.position === 'fixed' ? 'fixed' : 'absolute';
    if (style.getPropertyValue('position') !== position) this.#hostLeft = this.#hostTop = 0;
    set('position', position);
    set('width', `${width}px`);
    set('height', `${height}px`);
    // Stay above the canvas so drawn elements with geometry receive hits.
    set('z-index', cs.position !== 'static' && cs.zIndex !== 'auto' ? cs.zIndex : 'auto');
    // `inherit` keeps values such as a unitless line-height, which computed
    // styles report in pixels, when the canvas inherits the same value.
    const parent = this.host.parentElement;
    const ps = parent ? computedStyle(parent) : null;
    for (const name of INHERITED_FROM_CANVAS) {
      const value = cs.getPropertyValue(name);
      if (value) set(name, ps?.getPropertyValue(name) === value ? 'inherit' : value, false);
    }
    // Mirrored attributes keep descendant selectors (`.chart .label`) and
    // language/direction matching the moved children; the important styles above keep the box.
    for (const attr of this.mode === 'auto' ? ['class', 'lang', 'dir'] : ['lang', 'dir']) {
      const value = canvas.getAttribute(attr);
      if (this.host.getAttribute(attr) !== value) {
        if (value === null) this.host.removeAttribute(attr);
        else this.host.setAttribute(attr, value);
      }
    }

    // Move the host by the difference between where it is and where the
    // canvas content box is. This works for any offset parent.
    const setPos = () => {
      set('left', `${this.#hostLeft}px`);
      set('top', `${this.#hostTop}px`);
    };
    setPos();
    const cr = canvas.getBoundingClientRect();
    const hr = this.host.getBoundingClientRect();
    const dx = cr.left + this.contentLeft - hr.left;
    const dy = cr.top + this.contentTop - hr.top;
    if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
      this.#hostLeft += dx;
      this.#hostTop += dy;
      setPos();
    }
  }

  #syncStructure(): void {
    const current = new Set(this.#drawables());
    let caretRemoved = false;
    for (const el of this.#observed) {
      if (!current.has(el)) {
        this.#resizeObserver.unobserve(el);
        const snap = this.snapshots.get(el);
        if (snap?.caretOff) caretRemoved = true;
        snap?.release();
        this.#ready.get(el)?.[0].release();
        for (const c of this.#stores) c.delete(el);
        this.geometry.clear(el);
      }
    }
    if (caretRemoved) this.#restartBlink();
    for (const el of current) {
      if (!this.#observed.has(el)) {
        this.#observed.add(el);
        this.#dirty.add(el);
        this.#resizeObserver.observe(el);
      }
    }
  }

  /** One frame of work. Returns true while more frames are needed. */
  tick(): boolean {
    this.#ticks++;
    if (this.#structureChanged) {
      this.#structureChanged = false;
      this.#syncStructure();
    }
    let rules: PageRules | null | undefined;
    let hoverSigs: Map<Element, Signature> | undefined;
    if (this.#hoverChecks.size > 0) {
      rules = pageRules(this.canvas.ownerDocument);
      for (const el of this.#hoverChecks) {
        const sig = rules ? stateSignature(el, rules) : null;
        if (!sameSignature(this.#captured.get(el)?.signature ?? null, sig)) {
          this.#dirty.add(el);
          (hoverSigs ??= new Map()).set(el, sig);
        }
      }
      this.#hoverChecks.clear();
    }
    const hasPaint = this.#ready.size > 0 || this.#blinked.size > 0 || this.#paintRequest !== 'none';
    if (!this.#allDirty && !this.#dirty.size && !this.#animating.size && !hasPaint) {
      return this.#inFlight.size > 0;
    }
    this.#layoutHost();
    // Layout may have moved the live boxes that carry hit-test geometry.
    this.geometry.invalidate();
    if (this.#allDirty) {
      this.#allDirty = false;
      for (const el of this.#observed) this.#dirty.add(el);
    }
    const now = performance.now();
    let animatingOnly: Set<Element> | undefined;
    for (const el of this.#animating) {
      if (!el.isConnected || !el.getAnimations({ subtree: true }).some((a) => a.playState === 'running')) {
        // The end state is captured at once.
        this.#animating.delete(el);
        this.#dirty.add(el);
        continue;
      }
      if (this.#dirty.has(el) || this.#inFlight.has(el) || now < (this.#nextCapture.get(el) ?? 0)) continue;
      this.#dirty.add(el);
      (animatingOnly ??= new Set()).add(el);
    }
    if (this.#dirty.size > 0) {
      if (rules === undefined) rules = pageRules(this.canvas.ownerDocument);
      for (const el of this.#dirty) {
        if (!this.#observed.has(el)) continue;
        if (this.#inFlight.has(el)) this.#redo.add(el);
        else this.#capture(el, rules, hoverSigs?.get(el), animatingOnly?.has(el));
      }
      this.#dirty.clear();
    }
    if (this.#paintRequest === 'new') {
      this.#paintRequest = 'waiting';
      for (const [el, batch] of this.#inFlight) {
        if (!this.#observed.has(el)) continue;
        const redo = this.#redo.has(el);
        if (!redo && this.#animationCaptures.has(el)) continue;
        // A redo waits for the fresh capture that starts after the superseded batch settles.
        const target = redo ? this.#ticks : batch;
        if (target > (this.#paintWait.get(el) ?? 0)) this.#paintWait.set(el, target);
      }
    }

    if (
      hasPaint &&
      this.#paintWait.size === 0 &&
      ![...this.#inFlight.keys()].some((el) => !this.snapshots.has(el) && !this.#ready.has(el))
    ) {
      // A snapshot waits for the others that started in the same tick.
      const running = new Set(this.#inFlight.values());
      if (![...this.#ready.values()].some(([, batch]) => running.has(batch))) this.#dispatchPaint();
    }
    return this.#inFlight.size > 0 || this.#dirty.size > 0 || this.#animating.size > 0;
  }

  #capture(el: Element, rules: PageRules | null, sig?: Signature, animationOnly = false): void {
    const batch = this.#ticks;
    this.#inFlight.set(el, batch);
    if (animationOnly) this.#animationCaptures.add(el);
    const styles = this.#styleCache ? { cache: this.#styleCache, fresh: this.#freshStyles(el, rules, sig) } : undefined;
    const scaleX = this.#scaleX;
    const scaleY = this.#scaleY;
    // Cloning the element and reading its styles, the main-thread work, runs
    // before the snapshot first waits.
    const started = performance.now();
    const pending = snapshot(el, {
      scaleX,
      scaleY,
      isBoundary: (e) => hostStates.has(e) || this.isDrawable(e),
      rootStyle: this.geometry.authoredStyle(el),
      styles,
    });
    const ms = performance.now() - started;
    if (styles) {
      if (rules?.containers) this.#recordContainers(el);
      this.#scheduleRecheck(el, this.#styleCache!.reusedList);
    }
    // Visible in DevTools' performance panel, and read by scripts/bench.mjs.
    // Browsers without the options form (Safari before 14.1) throw.
    try {
      const detail = this.#styleCache ? { read: this.#styleCache.read, reused: this.#styleCache.reused } : undefined;
      performance.measure('html-in-canvas snapshot', { start: started, duration: ms, detail });
    } catch {
      // No measure, no harm.
    }
    pending
      .then(
        (result) => {
          if (!this.#observed.has(el)) {
            result.bitmap?.close();
            return;
          }
          this.#ready.get(el)?.[0].release();
          this.#ready.set(el, [new SnapshotRecord(result, scaleX, scaleY, el), batch]);
        },
        (error: unknown) => this.#callbacks.onError(error),
      )
      .finally(() => {
        if (this.#observed.has(el)) this.#nextCapture.set(el, performance.now() + ms * ANIMATION_CAPTURE_SPACING);
        this.#inFlight.delete(el);
        this.#animationCaptures.delete(el);
        const wait = this.#paintWait.get(el);
        if (wait !== undefined && batch >= wait) this.#paintWait.delete(el);
        if (this.#redo.delete(el)) this.#dirty.add(el);
        this.#callbacks.schedule();
      });
  }

  /**
   * Which elements of `el` the next snapshot must read in full, and records
   * what it's taken against (docs/INCREMENTAL.md).
   */
  #freshStyles(el: Element, rules: PageRules | null, precomputed?: Signature): (e: Element) => boolean {
    const signature = precomputed ?? (rules ? stateSignature(el, rules) : null);
    const viewport = `${innerWidth}x${innerHeight}`;
    const last = this.#captured.get(el);
    const changes = this.#styleChanges.get(el);
    this.#styleChanges.delete(el);
    const context: CaptureContext = { signature, key: rules?.key ?? '', viewport };
    this.#captured.set(el, context);
    const cache = this.#styleCache!;
    cache.read = cache.reused = 0;
    cache.containers = [];
    cache.reusedList = [];
    const all = () => true;
    if (!last || !rules || changes === 'all' || last.key !== rules.key || last.viewport !== viewport) return all;
    // Container queries follow container sizes, which come from layout: compare
    // the sizes of the containers this drawable met last time.
    if (rules.containers && last.containers !== sizes(this.#queryContainers.get(el) ?? [])) return all;
    const matched = changedMatches(last.signature, signature);
    if (!matched) return all;
    const roots = new Set(changes);
    for (const m of matched) {
      // A changed ancestor changes what the whole drawable inherits.
      if (m !== el && m.contains(el)) return all;
      roots.add(m);
    }
    for (const animation of el.getAnimations?.({ subtree: true }) ?? []) {
      const target = (animation.effect as KeyframeEffect | null)?.target;
      if (target) roots.add(target);
    }
    if (rules.siblings) {
      // Set iteration visits added siblings too, so overlapping chains are walked only once.
      for (const root of roots) {
        const next = root.nextElementSibling;
        if (next) roots.add(next);
      }
    }
    const fresh = new Set<Element>();
    for (const r of roots) {
      if (r !== el && !el.contains(r)) continue;
      fresh.add(r);
      for (const e of r.querySelectorAll('*')) fresh.add(e);
    }
    return (e) => fresh.has(e);
  }

  /**
   * The safety net of docs/INCREMENTAL.md: a change the invalidation rules
   * miss (a stylesheet edited in place, say) would otherwise leave reused
   * styles stale. In idle time, re-read what the last snapshot of `el` reused,
   * a few milliseconds at a time, and take a new snapshot if any of it changed.
   */
  #scheduleRecheck(el: Element, reused: Array<[Element, string | null]>): void {
    if (reused.length === 0) this.#recheck.delete(el);
    else this.#recheck.set(el, reused);
    if (this.#recheck.size === 0 || this.#cancelRecheck) return;
    const ric = globalThis.requestIdleCallback as typeof requestIdleCallback | undefined;
    const later = (fn: () => void) => {
      const id = ric ? ric(fn, { timeout: 1000 }) : setTimeout(fn, 50);
      this.#cancelRecheck = () => (ric ? cancelIdleCallback(id as number) : clearTimeout(id));
    };
    const slice = () => {
      this.#cancelRecheck = null;
      const end = performance.now() + RECHECK_SLICE_MS;
      for (const [drawable, list] of this.#recheck) {
        if (!this.#observed.has(drawable)) {
          this.#recheck.delete(drawable);
          continue;
        }
        while (list.length > 0 && performance.now() < end) {
          const [target, pseudo] = list.pop()!;
          if (this.#styleCache!.check(target, pseudo)) continue;
          // Stale: drop what's kept and redraw. The new snapshot replaces the rest of the list.
          this.#styleCache!.delete(target);
          this.markStyle(target);
          this.#dirty.add(drawable);
          this.#callbacks.schedule();
          list.length = 0;
        }
        if (list.length === 0) this.#recheck.delete(drawable);
        if (performance.now() >= end) break;
      }
      if (this.#recheck.size > 0) later(slice);
    };
    later(slice);
  }

  /** The query containers in and above `el`, and their sizes, for the next snapshot to compare. */
  #recordContainers(el: Element): void {
    const list = this.#styleCache!.containers;
    for (let n = el.parentElement; n; n = n.parentElement) {
      if (computedStyle(n).containerType !== 'normal') list.push(n);
    }
    this.#queryContainers.set(el, list);
    const context = this.#captured.get(el);
    if (context) context.containers = sizes(list);
  }

  #dispatchPaint(): void {
    let caretChanged = false;
    for (const [el, [record]] of this.#ready) {
      const prev = this.snapshots.get(el);
      if (record.caretOff || prev?.caretOff) caretChanged = true;
      prev?.release();
      this.snapshots.set(el, record);
    }
    // A new caret starts visible, like native after typing or moving it.
    if (caretChanged) this.#restartBlink();
    const changedElements = reverseTreeOrder(new Set([...this.#ready.keys(), ...this.#blinked]));
    this.#ready.clear();
    this.#blinked.clear();
    this.#paintRequest = 'none';
    this.canvas.dispatchEvent(new CanvasPaintEvent('paint', { changedElements }));
  }

  destroy(): void {
    this.geometry.destroy();
    this.#resizeObserver.disconnect();
    clearInterval(this.#blinkTimer);
    this.#cancelRecheck?.();
    this.#cancelRecheck = null;
    this.#abort.abort();
    for (const record of this.snapshots.values()) record.release();
    for (const [record] of this.#ready.values()) record.release();
    for (const c of this.#stores) c.clear();
    hostStates.delete(this.host);
    if (this.mode === 'auto') {
      for (const name of CHILD_SHIMS) delete (this.canvas as unknown as Record<string, unknown>)[name];
      for (const child of this.host.children) unshimParent(child);
      while (this.host.firstChild) this.canvas.appendChild(this.host.firstChild);
      this.host.remove();
    } else if (this.#hostStyleBackup === null) {
      this.host.removeAttribute('style');
    } else {
      this.host.setAttribute('style', this.#hostStyleBackup);
    }
  }
}

const CHILD_READS = ['children', 'firstElementChild', 'lastElementChild', 'childElementCount', 'querySelector', 'querySelectorAll'] as const;
const CHILD_SHIMS = [...CHILD_READS, 'insertBefore', 'removeChild', 'replaceChild'] as const;

/**
 * Auto mode: element-level child reads on the canvas see the relocated
 * children, so code such as `for (const el of canvas.children)` keeps working.
 * Node-level reads (`firstChild`, `childNodes`) still see the canvas itself.
 * Moved children report the canvas as their parent, so `insertBefore`,
 * `removeChild` and `replaceChild` act on the host when the child or
 * reference node is in it: `el.parentNode.removeChild(el)` keeps working.
 */
function childShims(canvas: HTMLCanvasElement, host: HTMLElement): PropertyDescriptorMap {
  const shims: PropertyDescriptorMap = {};
  for (const name of CHILD_READS) {
    shims[name] = name.startsWith('query')
      ? { value: (selectors: string) => host[name as 'querySelector'](selectors), configurable: true, writable: true }
      : { get: () => host[name], configurable: true };
  }
  const { insertBefore, removeChild, replaceChild } = Node.prototype;
  const inHost = (node: unknown): node is Node => node instanceof Node && realParent(node) === host;
  const value = (fn: (...args: never[]) => unknown): PropertyDescriptor => ({ value: fn, configurable: true, writable: true });
  shims.insertBefore = value(<T extends Node>(node: T, child: Node | null): T => {
    if (!inHost(child)) return insertBefore.call(canvas, node, child) as T;
    host.insertBefore(node, child);
    shimParent(node, canvas, host);
    return node;
  });
  shims.removeChild = value(<T extends Node>(child: T): T => {
    if (!inHost(child)) return removeChild.call(canvas, child) as T;
    host.removeChild(child);
    unshimParent(child);
    return child;
  });
  shims.replaceChild = value(<T extends Node>(node: Node, child: T): T => {
    if (!inHost(child)) return replaceChild.call(canvas, node, child) as T;
    host.replaceChild(node, child);
    unshimParent(child);
    shimParent(node, canvas, host);
    return child;
  });
  return shims;
}

const PARENT_SHIMS = ['parentNode', 'parentElement'] as const;
let nativeParents: Record<(typeof PARENT_SHIMS)[number], () => Node | null> | undefined;

/**
 * Auto mode: a relocated child still reports the canvas as its `parentNode`
 * and `parentElement`, as it would natively. Engines check
 * `el.parentNode === canvas` before uploading. The polyfill reads the real
 * tree with `realParent()`.
 */
export function shimParent(node: Node, canvas: HTMLCanvasElement, host: HTMLElement): void {
  if (!isElement(node)) return;
  nativeParents ??= {
    parentNode: Object.getOwnPropertyDescriptor(Node.prototype, 'parentNode')!.get!,
    parentElement: Object.getOwnPropertyDescriptor(Node.prototype, 'parentElement')!.get!,
  };
  for (const name of PARENT_SHIMS) {
    if (Object.hasOwn(node, name)) continue;
    const read = nativeParents[name];
    Object.defineProperty(node, name, {
      get(this: Node) {
        const parent = read.call(this);
        return parent === host ? canvas : parent;
      },
      configurable: true,
    });
  }
}

/** Removes the parent shims from a child that left an auto-mode host. */
export function unshimParent(node: Node): void {
  for (const name of PARENT_SHIMS) delete (node as unknown as Record<string, unknown>)[name];
}

function findAuthoringHost(canvas: HTMLCanvasElement): HTMLElement | null {
  const usable = (el: Element | null): el is HTMLElement => el instanceof HTMLElement && !hostStates.has(el);
  const next = canvas.nextElementSibling;
  if (usable(next) && next.getAttribute(HOST_ATTR) === '') return next;
  if (canvas.id) {
    const named = canvas.ownerDocument.querySelector(`[${HOST_ATTR}="${CSS.escape(canvas.id)}"]`);
    if (usable(named)) return named;
  }
  return null;
}

/** Auto mode: the canvas whose relocated content `host` holds. */
export function autoCanvasOf(host: Element): HTMLCanvasElement | null {
  const state = hostStates.get(host);
  return state?.mode === 'auto' ? state.canvas : null;
}

/** The state of the nearest polyfilled canvas that `node` belongs to. */
export function nearestState(node: Node): CanvasState | null {
  for (let n = composedParent(node); n; n = composedParent(n)) {
    if (isElement(n)) {
      const state = hostStates.get(n);
      if (state) return state;
    }
  }
  return null;
}

export function stateForHost(el: Element): CanvasState | undefined {
  return hostStates.get(el);
}
