// Renders an element subtree to an ImageBitmap through an SVG <foreignObject>:
// clone the subtree, inline computed styles (diffed against UA defaults),
// pseudo-elements, form state, images and fonts as data URLs, then decode the
// SVG and convert it to a bitmap. See docs/SPIKE.md for the measurements
// behind these choices.

import { computedStyle, elementBoxSize, hiddenBox, px, rulesOf, styleSheetsOf, XHTML_NS } from '../dom.js';
import { GEOMETRY_ATTR } from '../geometry/state.js';
import { decodeSvg, toBitmap } from './bitmap.js';
import {
  CARET_VAR,
  caretBefore,
  cloneText,
  controlOverlay,
  readSelection,
  resetSelectionCaches,
  type SelectionState,
} from './selection.js';

export interface SnapshotOptions {
  /** Device pixels per CSS pixel, per axis. */
  scaleX: number;
  scaleY: number;
  /**
   * Descendants for which this returns true are drawn as empty boxes of the
   * same size (nested `drawable` elements have their own snapshots).
   */
  isBoundary?: (el: Element) => boolean;
  /** Declarations appended to the root, restoring authored values the polyfill overrides. */
  rootStyle?: string;
  /** Reuse styles read by earlier snapshots of the same element (docs/INCREMENTAL.md). */
  styles?: { cache: StyleCache; fresh: (el: Element) => boolean };
}

const SIDES = ['top', 'right', 'bottom', 'left'] as const;
const LOGICAL_SIDES = ['block-start', 'block-end', 'inline-start', 'inline-end'] as const;
const BOXES = [
  ['margin-', SIDES.map((s) => `margin-${s}`)],
  ['padding-', SIDES.map((s) => `padding-${s}`)],
  ['inset-', SIDES],
] as const;
const PHYSICAL_BOX = [...BOXES[0][1], ...BOXES[1][1]];
/** What element geometry overrides on the elements it applies to. */
const GEOMETRY_OVERRIDES = ['position', 'z-index', 'clip-path', 'translate', 'rotate', 'scale'];
const TRANSFORM_PROPS = ['transform', 'transform-origin', 'perspective-origin'];
const GRID_PROPS = ['grid-template-columns', 'grid-template-rows'];
const SIZE_PROPS = new Set(['width', 'height', 'inline-size', 'block-size']);

/**
 * Values read again for every element: getComputedStyle reports used values
 * for most of these, so they change with layout, anywhere. The others are the
 * ones element geometry overrides (position, z-index, clip-path and the
 * individual transforms), whose rules change as elements are drawn.
 */
const LAYOUT = new Set([
  ...SIZE_PROPS,
  ...TRANSFORM_PROPS,
  ...GRID_PROPS,
  ...SIDES,
  ...GEOMETRY_OVERRIDES,
  ...PHYSICAL_BOX,
  ...BOXES.flatMap(([p]) => LOGICAL_SIDES.map((s) => p + s)),
]);

interface StyleEntry {
  /** The values that differ from `defaults`, without the layout ones. */
  values: Map<string, string>;
  /** The UA default they were diffed against: a different one means the element's state changed. */
  defaults: Map<string, string>;
  /** Serialized non-layout declarations, ready for a `style` attribute. */
  base?: string;
  /** Serialized layout declarations for the current `layout` map; cleared when layout changes. */
  css?: string;
  /** The layout values the last snapshot used. */
  layout: Map<string, string>;
  /** Whether the element carried `GEOMETRY_ATTR` on the previous snapshot. */
  hadGeometry?: boolean;
  /** Bitmask of active pseudo-elements (1=::before, 2=::after). */
  pseudos?: number;
}

/**
 * Updates the layout values of a reused element in place, clearing `css`
 * when any value changes. Logical properties mirror physical ones, so when no
 * physical value changed in a mapped writing mode, none of them changed either.
 */
function relayout(el: Element, cs: CSSStyleDeclaration, kept: StyleEntry, defaults: Map<string, string>): void {
  const out = kept.layout;
  let changed = false;
  const set = (n: string, v: string) => {
    if (out.get(n) === v) return false;
    out.set(n, v);
    return (changed = true);
  };
  const read = (n: string) => set(n, cs.getPropertyValue(n));
  let resized = read('width');
  if (read('height')) resized = true;
  for (const n of PHYSICAL_BOX) read(n);
  const geometry = el.hasAttribute(GEOMETRY_ATTR);
  const checkGeometry = geometry || !!kept.hadGeometry;
  kept.hadGeometry = geometry;
  if (checkGeometry) for (const n of GEOMETRY_OVERRIDES) read(n);
  if (checkGeometry || out.get('position') !== 'static') for (const side of SIDES) read(side);
  if (checkGeometry || resized) for (const n of TRANSFORM_PROPS) read(n);
  const value = (n: string) => kept.values.get(n) ?? defaults.get(n) ?? '';
  if (value('display').includes('grid')) for (const n of GRID_PROPS) read(n);
  const wm = value('writing-mode');
  const horiz = wm === 'horizontal-tb';
  const mapped = horiz || wm === 'vertical-rl' || wm === 'vertical-lr';
  if (!mapped || changed) {
    const rtl = value('direction') === 'rtl';
    // In SIDES [top=0, right=1, bottom=2, left=3], opposite side is index ^ 2.
    const bs = horiz ? 0 : wm === 'vertical-rl' ? 1 : 3;
    const is = horiz ? (rtl ? 1 : 3) : rtl ? 2 : 0;
    const sides = [bs, bs ^ 2, is, is ^ 2];
    const update = (n: string, phys: string) => {
      if (out.has(n)) set(n, mapped ? out.get(phys)! : cs.getPropertyValue(n));
    };
    update('inline-size', horiz ? 'width' : 'height');
    update('block-size', horiz ? 'height' : 'width');
    for (const [p, phys] of BOXES) for (let i = 0; i < 4; i++) update(p + LOGICAL_SIDES[i]!, phys[sides[i]!]!);
  }
  if (changed) kept.css = undefined;
}

/** Computed values by name. */
interface Style {
  get(name: string): string | undefined;
}

/** A computed style as readStyle returns it. */
interface ReadStyle extends Style {
  /** The whole style, when read uncached (SVG or incremental disabled). */
  map: Map<string, string> | null;
  /** The UA defaults this element was diffed against. */
  defaults: Map<string, string>;
  /** What the cache keeps for it. */
  entry: StyleEntry | undefined;
}

let layoutNames: string[] | null = null;
let nonLayoutNames: string[] | null = null;
let inheritedNames: Set<string> | null = null;

const isTextInput = (el: Element) => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
const hasContent = (c: string) => c !== 'none' && c !== 'normal' && c !== '';
const pseudoMask = (el: Element) =>
  (hasContent(computedStyle(el, '::before').content) ? 1 : 0) |
  (hasContent(computedStyle(el, '::after').content) ? 2 : 0);

/** Styles kept between snapshots, per element and pseudo-element. */
export class StyleCache {
  readonly #entries = new WeakMap<Element, Map<string, StyleEntry>>();
  /** Elements read in full, and reused, by the last snapshot. */
  read = 0;
  reused = 0;
  /** Query containers (container-type other than normal) the last snapshot met. */
  containers: Element[] = [];
  /** What the last snapshot reused, to re-check in idle time: [element, pseudo-element]. */
  reusedList: Array<[Element, string | null]> = [];
  /** The custom properties the last snapshot read. */
  customProps: ReadonlySet<string> = EMPTY;

  get(el: Element, pseudo: string | null): StyleEntry | undefined {
    return this.#entries.get(el)?.get(pseudo ?? '');
  }

  set(el: Element, pseudo: string | null, entry: StyleEntry): void {
    let byPseudo = this.#entries.get(el);
    if (!byPseudo) this.#entries.set(el, (byPseudo = new Map()));
    byPseudo.set(pseudo ?? '', entry);
  }

  /** Drops what's kept for `el` (its pseudo-elements included). */
  delete(el: Element): void {
    this.#entries.delete(el);
  }

  /**
   * Reads `el`'s style and compares it with what's kept: false when a value
   * the cache would reuse (or its pseudo-elements or UA default) has changed,
   * so the kept entry is stale.
   */
  check(el: Element, pseudo: string | null): boolean {
    const kept = this.get(el, pseudo);
    if (!kept || !el.isConnected) return true;
    const cs = computedStyle(el, pseudo);
    if (getDefaultStyle(el, pseudo, cs) !== kept.defaults) return false;
    if (!pseudo && kept.pseudos !== undefined && pseudoMask(el) !== kept.pseudos) return false;
    for (const names of [nonLayoutNames!, this.customProps]) {
      for (const name of names) {
        if (cs.getPropertyValue(name) !== (kept.values.get(name) ?? kept.defaults.get(name) ?? '')) return false;
      }
    }
    return true;
  }
}

export interface SnapshotResult {
  /** Null when the element has an empty border box. */
  bitmap: ImageBitmap | null;
  /** The same snapshot without the caret, when it has one (the other blink phase). */
  caretOff?: ImageBitmap | null;
  /** Bitmap size in device pixels. */
  width: number;
  height: number;
  /** Border-box size in CSS pixels. */
  cssWidth: number;
  cssHeight: number;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const TRANSPARENT_PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const resourceCache = new Map<string, Promise<string | null>>();
const defaultStyleCache = new Map<string, Map<string, string>>();
let baseline: Map<string, string> | undefined;
let sandbox: HTMLIFrameElement | null = null;
let pseudoCounter = 0;

export function resetCaches(): void {
  resourceCache.clear();
  defaultStyleCache.clear();
  baseline = undefined;
  sandbox?.remove();
  sandbox = null;
  layoutUnit = undefined;
  resetSelectionCaches();
}

function getSandboxDoc(): Document {
  if (!sandbox) {
    sandbox = hiddenBox('iframe', 'width:100px;height:100px;border:0');
    const doc = sandbox.contentDocument!;
    doc.open();
    doc.write('<!doctype html><html><body></body></html>');
    doc.close();
  }
  return sandbox.contentDocument!;
}

let standardNames: { html: string[]; svg: string[] } | null = null;

// Properties that can't change a still picture: motion, scrolling and
// interaction. Snapshots set animation and transition to none, and the caret
// is drawn from the live element.
const NOT_PAINTED =
  /^(?:animation|transition|scroll-(?:behavior|margin|padding|snap|timeline|initial-target)|view-timeline|timeline-scope|overscroll-behavior|caret|cursor$|pointer-events$|touch-action$|(?:-webkit-)?user-(?:select|drag|modify)$|-webkit-tap-highlight-color$|interactivity$|interpolate-size$|speak$|(?:-webkit-)?app-region$)/;
// Properties only SVG elements use. An SVG descendant still reads them, and
// writes them, since its HTML parent has no value to inherit.
const SVG_ONLY =
  /^(?:fill|stroke|marker|stop-|flood-|lighting-color$|shape-rendering$|vector-effect$|dominant-baseline$|alignment-baseline$|baseline-shift$|text-anchor$|color-rendering$|color-interpolation$|clip-rule$|(?:cx|cy|r|rx|ry|x|y|d)$|buffered-rendering$|mask-type$)/;

function initStandardNames(cs: CSSStyleDeclaration): void {
  if (standardNames) return;
  const all: string[] = [];
  for (let i = 0; i < cs.length; i++) if (!cs[i]!.startsWith('--') && !NOT_PAINTED.test(cs[i]!)) all.push(cs[i]!);
  const html = all.filter((name) => !SVG_ONLY.test(name));
  standardNames = { svg: all, html };
  layoutNames = html.filter((n) => LAYOUT.has(n));
  nonLayoutNames = html.filter((n) => !LAYOUT.has(n));
  inheritedNames = new Set(all.filter(isInherited));
}

// Enumerating a computed style also yields every inherited custom property;
// design systems put hundreds on :root (Strata: ~300), tripling the cost.
// Computed values are already var()-resolved, so only custom properties used
// by verbatim-copied rules are read.
function styleToMap(cs: CSSStyleDeclaration, custom: ReadonlySet<string> = EMPTY, svg = false): Map<string, string> {
  initStandardNames(cs);
  const map = new Map<string, string>();
  for (const name of svg ? standardNames!.svg : standardNames!.html) map.set(name, cs.getPropertyValue(name));
  for (const name of custom) {
    const v = cs.getPropertyValue(name);
    if (v) map.set(name, v);
  }
  return map;
}

const EMPTY: ReadonlySet<string> = new Set();

/**
 * An element's (or pseudo-element's) computed style, as styleToMap reads it.
 * With a cache, an element that can't have changed is rebuilt from the values
 * kept last time, its UA default and a fresh read of the layout values.
 */
function readStyle(
  el: Element,
  pseudo: string | null,
  ctx: CloneContext,
  cs: CSSStyleDeclaration = computedStyle(el, pseudo),
): ReadStyle {
  const svg = el instanceof SVGElement;
  const styles = ctx.styles;
  const defaults = getDefaultStyle(el, pseudo, cs);
  // SVG geometry properties keep their own rules; SVG is read in full.
  if (!styles || svg) {
    const map = styleToMap(cs, ctx.customProps, svg);
    return { get: (n) => map.get(n), map, defaults, entry: undefined };
  }
  initStandardNames(cs);
  let entry = styles.cache.get(el, pseudo);
  if (entry?.base !== undefined && entry.defaults === defaults && !styles.fresh(el)) {
    styles.cache.reused++;
    styles.cache.reusedList.push([el, pseudo]);
    relayout(el, cs, entry, defaults);
  } else {
    styles.cache.read++;
    const values = new Map<string, string>();
    for (const names of [nonLayoutNames!, ctx.customProps]) {
      for (const name of names) {
        const value = cs.getPropertyValue(name);
        if (value !== (defaults.get(name) ?? '')) values.set(name, value);
      }
    }
    const layout = new Map<string, string>();
    for (const name of layoutNames!) layout.set(name, cs.getPropertyValue(name));
    entry = { values, defaults, layout, hadGeometry: !pseudo && el.hasAttribute(GEOMETRY_ATTR) };
    styles.cache.set(el, pseudo, entry);
  }
  const { layout, values } = entry;
  const style: ReadStyle = {
    get: (n) => layout.get(n) ?? values.get(n) ?? defaults.get(n),
    map: null,
    defaults,
    entry,
  };
  if (!pseudo && style.get('container-type') !== 'normal') styles.cache.containers.push(el);
  return style;
}

const joinCss = (a: string, b: string) => (a && b ? `${a};${b}` : a || b);

/**
 * Serialized declarations for a style. A reused entry keeps both its
 * non-layout CSS string and, when layout didn't change, its layout CSS string.
 */
function styleCss(
  style: ReadStyle,
  parent: Style | null,
  customProps: ReadonlySet<string>,
  skipFill: boolean,
  skipHeight: boolean,
): string {
  const { defaults, entry } = style;
  const themed = () => style.get('appearance') !== defaults.get('appearance');
  if (!entry) return diffPropsCss(style, defaults, parent, style.map!.keys(), themed(), skipFill, skipHeight);
  if (entry.base === undefined) {
    const names = customProps.size > 0 ? [...nonLayoutNames!, ...customProps] : nonLayoutNames!;
    entry.base = diffPropsCss(style, defaults, parent, names, false, skipFill, false);
  }
  entry.css ??= diffPropsCss(entry.layout, defaults, null, layoutNames!, themed(), false, skipHeight);
  return joinCss(entry.base, entry.css);
}

const LIST_TAGS = 'ul,ol,menu,dir';
const LISTS = new Set(LIST_TAGS.split(','));

// UA defaults differ per input type (a checkbox has margins, a text input does
// not), and UA rules key on state and context too: a `:disabled` field turns
// grey, a nested list gets circle markers, and a radio is round only with its
// native `appearance`. A value the page sets back to the plain default would be
// left out, and the clone would take the UA's, so the default is read from an
// element in the same state. Its `appearance` stays the UA's, so a changed one
// is still written.
function getDefaultStyle(src: Element, pseudo: string | null, cs?: CSSStyleDeclaration): Map<string, string> {
  const ns = src.namespaceURI ?? XHTML_NS;
  const tag = src.localName;
  const type = src instanceof HTMLInputElement ? src.type : '';
  const appearance = pseudo ? '' : (cs ?? computedStyle(src)).appearance;
  const disabled = ('disabled' in src || tag.includes('-')) && src.matches(':disabled');
  const nested = ns === XHTML_NS && LISTS.has(tag) && !!src.parentElement?.closest(LIST_TAGS);
  const key = `${ns}|${tag}[${type}]${pseudo ?? ''}${disabled ? ':' : ''}${nested ? '>' : ''}`;
  const read = (key: string, appearance = '') => {
    let style = defaultStyleCache.get(key);
    if (!style) {
      const doc = getSandboxDoc();
      const parent = nested
        ? doc.body.appendChild(doc.createElement('ul'))
        : ns === SVG_NS && tag !== 'svg'
          ? doc.body.appendChild(doc.createElementNS(SVG_NS, 'svg'))
          : doc.body;
      const el = parent.appendChild(doc.createElementNS(ns, tag));
      if (type) el.setAttribute('type', type);
      el.toggleAttribute('disabled', disabled);
      if (appearance) (el as HTMLElement).style.appearance = appearance;
      style = styleToMap(doc.defaultView!.getComputedStyle(el, pseudo), EMPTY, src instanceof SVGElement);
      (parent !== doc.body ? parent : el).remove();
      defaultStyleCache.set(key, style);
    }
    return style;
  };
  const plain = read(key);
  const ua = plain.get('appearance')!;
  if (!appearance || appearance === ua) return plain;
  const themed = read(`${key}{${appearance}}`, appearance);
  themed.set('appearance', ua);
  return themed;
}

function inlineUrl(url: string): Promise<string | null> {
  if (url.startsWith('data:')) return Promise.resolve(url);
  let pending = resourceCache.get(url);
  if (!pending) {
    pending = fetch(url, { mode: 'cors', credentials: 'same-origin' })
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then(
        (blob) =>
          new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as string);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          }),
      )
      .catch(() => null);
    resourceCache.set(url, pending);
  }
  return pending;
}

const URL_RE = /url\((['"]?)([^'")]+)\1\)/g;

async function inlineCssUrls(value: string, base: string): Promise<string> {
  const matches = [...value.matchAll(URL_RE)];
  if (matches.length === 0) return value;
  const replacements = await Promise.all(
    matches.map(async (m) => {
      const data = await inlineUrl(new URL(m[2]!, base).href);
      return `url("${data ?? TRANSPARENT_PIXEL}")`;
    }),
  );
  let i = 0;
  return value.replace(URL_RE, () => replacements[i++]!);
}

interface CloneContext {
  isBoundary: ((el: Element) => boolean) | undefined;
  styles: SnapshotOptions['styles'];
  rootStyle: string | undefined;
  pending: Promise<void>[];
  customProps: ReadonlySet<string>;
  pseudoRules: string[];
  families: Set<string> | null;
  root: Element;
  sel: SelectionState;
  /** Markup drawn over the root (text-control carets and selections). */
  overlays: string[];
}

const INHERITED_PREFIXES = ['font', 'text-', '-webkit-text-', 'list-style', 'fill', 'stroke', 'marker', 'white-space', 'word-', 'letter-', 'line-', 'hyphen', 'ruby', 'math-'];
const INHERITED = new Set([
  'color', 'direction', 'writing-mode', 'visibility', 'quotes', 'tab-size', 'overflow-wrap',
  'accent-color', 'color-scheme', 'border-collapse', 'border-spacing', 'caption-side',
  'empty-cells', 'orphans', 'widows', 'paint-order', 'image-rendering',
  'dominant-baseline', 'shape-rendering', 'clip-rule', 'color-interpolation',
  'color-rendering', 'print-color-adjust', 'forced-color-adjust', '-webkit-locale', '-webkit-font-smoothing',
  '-moz-osx-font-smoothing', '-webkit-border-horizontal-spacing', '-webkit-border-vertical-spacing',
  '-webkit-rtl-ordering', '-webkit-highlight', 'hanging-punctuation',
]);
// Prefix exceptions: text-decoration propagates rather than inherits.
const NOT_INHERITED = /^text-(decoration|overflow|box)|^-webkit-text-decorations|^line-clamp/;

function isInherited(name: string): boolean {
  if (INHERITED.has(name)) return true;
  if (NOT_INHERITED.test(name)) return false;
  return INHERITED_PREFIXES.some((p) => name.startsWith(p));
}

// Inherited properties are written when they differ from the parent;
// everything else when it differs from the UA default. Never writing UA
// defaults matters for form controls: an author-specified border/background
// (even an identical one) disables their native appearance.
function diffPropsCss(
  cs: Style,
  defaults: Map<string, string>,
  parent: Style | null,
  names: Iterable<string>,
  themed: boolean,
  skipFill: boolean,
  skipHeight: boolean,
): string {
  const out: string[] = [];
  const base = parent ? (baseline ??= getDefaultStyle(getSandboxDoc().createElement('div'), null)) : null;
  const unit = layoutUnit ??= measureLayoutUnit();
  for (const name of names) {
    if (skipFill && name === '-webkit-text-fill-color') continue;
    if (skipHeight && (name === 'height' || name === 'block-size')) continue;
    const value = cs.get(name)!;
    // Inherited properties compare against the parent, unless the UA sheet
    // resets them for this tag (e.g. `font` on form controls): then the
    // clone will not inherit either, so compare against the UA default.
    const ref =
      parent && inheritedNames!.has(name) && (defaults === base || defaults.get(name) === base!.get(name))
        ? parent.get(name)
        : defaults.get(name);
    if ((themed && name.startsWith('padding')) || value !== ref || ALWAYS_WRITE.has(name) || mustPairWidth(name, cs, defaults)) {
      out.push(`${name}:${SIZE_PROPS.has(name) ? snapToUnit(value, unit) : value}`);
    }
  }
  return out.join(';');
}

// Computed sizes are rounded to six significant digits ("273.281px"), while
// layout keeps a finer unit (1/64 px in Blink and WebKit, 1/60 in Gecko). Read
// back, a shrink-to-fit width can lose a unit and wrap its last item in the
// clone, so sizes are written in the engine's unit, measured once.
let layoutUnit: number | undefined;

function measureLayoutUnit(): number {
  const doc = getSandboxDoc();
  const probe = doc.body.appendChild(doc.createElement('div'));
  probe.style.width = '.02px';
  const read = parseFloat(doc.defaultView!.getComputedStyle(probe).width);
  probe.remove();
  // A width kept at 0.02px (no layout, as in a DOM emulation) says nothing.
  return read > 0 && read < 0.0199 ? 1 / Math.round(1 / read) : 0;
}

/** A computed `px` length, rounded to the nearest multiple of `unit` (none when 0). */
export function snapToUnit(value: string, unit: number): string {
  const n = unit && value.endsWith('px') ? Number(value.slice(0, -2)) : NaN;
  return n === n ? `${Math.round(n / unit) * unit}px` : value;
}

// `min-width: auto` computes to `0px` outside flex/grid items (like the UA
// default element), so a live `0px` can hide a needed override in context.
const ALWAYS_WRITE = new Set([...SIZE_PROPS].map((s) => `min-${s}`));

// A `none` style computes its width to 0, so a default's `0px` width hides the
// specified `medium` initial value. When the element has a visible style but a
// 0px width, the width must be written explicitly or the clone gets 3px.
function mustPairWidth(name: string, cs: Style, defaults: Map<string, string>): boolean {
  if (!name.endsWith('-width')) return false;
  const pair = name.slice(0, -5) + 'style';
  const style = cs.get(pair);
  return style !== undefined && style !== 'none' && style !== defaults.get(pair);
}

const normFamily = (s: string) => s.trim().replace(/^['"]|['"]$/g, '').toLowerCase();

function collectFamilies(value: string | undefined, into: Set<string> | null): void {
  if (!into || !value) return;
  for (const f of value.split(',')) into.add(normFamily(f));
}

function applyCss(css: string, ctx: CloneContext, apply: (css: string) => void): void {
  if (!css.includes('url(')) {
    apply(css);
    return;
  }
  ctx.pending.push(inlineCssUrls(css, document.baseURI).then(apply));
}

const PSEUDOS = ['::before', '::after', '::placeholder'] as const;

function clonePseudo(
  src: Element,
  clone: Element,
  hostStyle: ReadStyle,
  ctx: CloneContext,
): void {
  const known = hostStyle.entry?.pseudos;
  const textInput = isTextInput(src);
  if (known === 0 && !textInput) return;
  let mask = 0;
  for (let i = 0; i < 3; i++) {
    const pseudo = PSEUDOS[i]!;
    const bit = 1 << i;
    const isPlaceholder = i === 2;
    if (isPlaceholder ? !textInput : known !== undefined && !(known & bit)) continue;
    const cs = computedStyle(src, pseudo);
    const content = cs.content;
    if (!isPlaceholder && !hasContent(content)) continue;
    if (!isPlaceholder) mask |= bit;
    const style = readStyle(src, pseudo, ctx, cs);
    let css = styleCss(style, hostStyle, ctx.customProps, false, false);
    if (!isPlaceholder && style.get('content') === style.defaults.get('content')) css = joinCss(css, `content:${content}`);
    collectFamilies(style.get('font-family'), ctx.families);
    const cls = `hic-p${++pseudoCounter}`;
    clone.classList.add(cls);
    applyCss(css, ctx, (s) => ctx.pseudoRules.push(`.${cls}${pseudo}{${s}}`));
  }
  if (known === undefined && hostStyle.entry) hostStyle.entry.pseudos = mask;
}

const ROOT_RESET =
  'margin:0;inset:auto;transform:none;translate:none;rotate:none;scale:none;' +
  // Computed min/max sizes keep percentages, which would resolve against
  // the snapshot instead of the canvas. The pinned width/height suffice.
  'min-width:0;max-width:none;min-height:0;max-height:none';

function copyFormState(src: Element, clone: Element): void {
  if (src instanceof HTMLInputElement) {
    if (src.type === 'checkbox' || src.type === 'radio') {
      clone.toggleAttribute('checked', src.checked);
    } else if (src.type === 'password') {
      // The clone masks it the same way; the real value never enters the snapshot.
      clone.setAttribute('value', 'x'.repeat([...src.value].length));
    } else if (src.type !== 'file') {
      clone.setAttribute('value', src.value);
    }
  } else if (src instanceof HTMLTextAreaElement) {
    clone.textContent = src.value;
  } else if (src instanceof HTMLSelectElement) {
    const opts = clone.querySelectorAll('option');
    for (let i = 0; i < src.options.length; i++) opts[i]?.toggleAttribute('selected', src.options[i]!.selected);
  }
}

/**
 * Children in the flat tree: an open shadow root replaces the light children,
 * and a slot is replaced by its assigned nodes (or its fallback content).
 */
function flatChildren(el: Element): ArrayLike<Node> {
  if (el.shadowRoot) return el.shadowRoot.childNodes;
  if (el instanceof HTMLSlotElement && el.getRootNode() instanceof ShadowRoot) {
    const assigned = el.assignedNodes();
    if (assigned.length > 0) return assigned;
  }
  return el.childNodes;
}

function cloneNode(
  src: Node,
  parentStyle: Style | null,
  ctx: CloneContext,
  isRoot: boolean,
): Node | null {
  if (src.nodeType === Node.TEXT_NODE) return cloneText(src as Text, ctx.sel);
  if (src.nodeType !== Node.ELEMENT_NODE) return null;
  const el = src as Element;
  if (el.localName === 'script' || el.localName === 'style' || el.localName === 'noscript') return null;

  const boundary = !isRoot && ctx.isBoundary?.(el);
  if (boundary && computedStyle(el).display === 'inline') {
    // Nested drawables have their own snapshots. An inline one can wrap and
    // ignores width and height, so clone its content invisibly to keep the
    // parent's line boxes exact.
    const isBoundary = ctx.isBoundary;
    ctx.isBoundary = (e) => e !== el && isBoundary!(e);
    let box: Node | null;
    try {
      box = cloneNode(src, parentStyle, ctx, false);
    } finally {
      ctx.isBoundary = isBoundary;
    }
    if (box instanceof Element) {
      for (const e of [box, ...box.querySelectorAll('*')]) {
        e.setAttribute('style', `${e.getAttribute('style') ?? ''};visibility:hidden!important`);
      }
    }
    return box;
  }

  const style = readStyle(el, null, ctx);
  // currentcolor resolved; pinning it overrides WebKit's ::placeholder colour.
  const skipFill = style.get('-webkit-text-fill-color') === style.get('color');
  if (boundary) {
    // Nested drawables have their own snapshots. Keep the box so siblings lay
    // out the same, but paint nothing.
    const { width, height } = elementBoxSize(el);
    const base = styleCss(style, parentStyle, ctx.customProps, skipFill, false).replace(/url\([^)]*\)/g, 'none');
    const box = el.localName === 'canvas'
      ? document.createElement('span')
      : document.createElementNS(el.namespaceURI ?? XHTML_NS, el.localName);
    box.setAttribute(
      'style',
      joinCss(base, `box-sizing:border-box;width:${width}px;height:${height}px;visibility:hidden;animation:none;transition:none`),
    );
    return box;
  }

  let clone: Element;
  if (el instanceof HTMLCanvasElement) {
    clone = document.createElement('img');
    try {
      clone.setAttribute('src', el.toDataURL());
    } catch {
      // A tainted canvas can't be read, so it's left out.
    }
  } else {
    clone = el.cloneNode(false) as Element;
  }

  collectFamilies(style.get('font-family'), ctx.families);
  // WebKit's computed fieldset height excludes the rendered legend; pinning it
  // would clip the clone. A table's includes its caption in Blink and WebKit,
  // while a specified height doesn't, so let both size from their content.
  const skipHeight = el.localName === 'fieldset' || (el instanceof HTMLTableElement && !!el.caption);
  let css = joinCss(styleCss(style, parentStyle, ctx.customProps, skipFill, skipHeight), 'animation:none;transition:none');
  const overflowX = style.get('overflow-x');
  const overflowY = style.get('overflow-y');
  if (overflowX === 'auto' || overflowX === 'scroll' || overflowY === 'auto' || overflowY === 'scroll') {
    // A snapshot cannot scroll: clip instead, but keep the space classic
    // scrollbars take so content wraps exactly as in the live element.
    const he = el as HTMLElement;
    const cs = computedStyle(el);
    const gutterX = he.offsetWidth - he.clientWidth - px(cs.borderLeftWidth) - px(cs.borderRightWidth);
    const gutterY = he.offsetHeight - he.clientHeight - px(cs.borderTopWidth) - px(cs.borderBottomWidth);
    css += `;overflow:hidden${gutterX > 0 || gutterY > 0 ? ';scrollbar-gutter:stable' : ''}`;
  }
  if (el instanceof HTMLInputElement && el.scrollLeft !== 0) {
    // Inputs can't be scrolled in the snapshot; indent the text instead.
    css += `;text-indent:calc(${style.get('text-indent') ?? '0px'} - ${Math.abs(el.scrollLeft)}px)`;
  }
  if (isRoot) {
    css += `;${ROOT_RESET}`;
    if (ctx.rootStyle) css += `;${ctx.rootStyle}`;
  }
  applyCss(css, ctx, (s) => clone.setAttribute('style', s));
  clonePseudo(el, clone, style, ctx);

  const inlineAttr = (url: string, attr: string) =>
    ctx.pending.push(inlineUrl(url).then((data) => clone.setAttribute(attr, data ?? TRANSPARENT_PIXEL)));
  if (el instanceof HTMLImageElement) {
    const url = el.currentSrc || el.src;
    clone.removeAttribute('srcset');
    clone.removeAttribute('loading');
    if (url) inlineAttr(url, 'src');
  } else if (el instanceof SVGElement && el.localName === 'image') {
    const href = el.getAttribute('href') || el.getAttributeNS(XLINK_NS, 'href');
    clone.removeAttributeNS(XLINK_NS, 'href');
    if (href) inlineAttr(new URL(href, el.ownerDocument.baseURI).href, 'href');
  }

  let target: Element = clone;
  const scrollable =
    (overflowX !== 'visible' && overflowX !== 'clip') || (overflowY !== 'visible' && overflowY !== 'clip');
  if (scrollable && (el.scrollTop !== 0 || el.scrollLeft !== 0) && !isTextInput(el) && !(el instanceof HTMLSelectElement)) {
    // The snapshot is static, so emulate the scroll offset by shifting content.
    target = document.createElementNS(XHTML_NS, 'div');
    target.setAttribute('style', `transform:translate(${-el.scrollLeft}px,${-el.scrollTop}px)`);
    clone.appendChild(target);
  }
  const children = flatChildren(el);
  for (let i = 0; i < children.length; i++) {
    const caret = caretBefore(el, i, ctx.sel);
    if (caret) target.appendChild(caret);
    const c = cloneNode(children[i]!, style, ctx, false);
    if (c) target.appendChild(c);
  }
  const caret = caretBefore(el, children.length, ctx.sel);
  if (caret) target.appendChild(caret);
  // After children so <option> clones exist.
  copyFormState(el, clone);
  if (el === ctx.sel.control) ctx.overlays.push(controlOverlay(ctx.sel.control, ctx.root, ctx.sel));
  return clone;
}

// Pseudo-elements whose styles getComputedStyle cannot read (vendor form-control
// parts, ::marker, ::file-selector-button, ...). ::before/::after/::placeholder
// are cloned from computed style instead.
const OPAQUE_PSEUDO_RE = /::(?!before\b|after\b|placeholder\b)[\w-]+(?:\([^)]*\))?/g;

function conditionHolds(rule: CSSRule): boolean {
  if (rule instanceof CSSMediaRule) return matchMedia(rule.conditionText).matches;
  if (rule instanceof CSSSupportsRule) return CSS.supports(rule.conditionText);
  return true;
}

function matchesWithin(root: Element, base: string): boolean {
  try {
    return root.matches(base) || root.querySelector(base) !== null;
  } catch {
    return false;
  }
}

/** [length, items: [rule, enclosing condition rules, family or base selector][]] */
type CachedSheet = [number, Array<[CSSFontFaceRule | CSSStyleRule, CSSRule[], string]>];

const sheetScanCache = new WeakMap<CSSStyleSheet, CachedSheet>();
const VAR_RE = /var\(\s*(--[\w-]+)/g;

/**
 * Walks same-origin stylesheets once, collecting @font-face rules and verbatim
 * rules for opaque pseudo-elements that match inside `root`. Classes and
 * attributes survive cloning, so those rules still match in the snapshot as
 * long as they do not depend on ancestors outside `root`.
 */
function scanSheets(root: Element): [Array<[string, string, string]>, Array<[string, string]>, Set<string>] {
  const fontFaces: Array<[string, string, string]> = [];
  const pseudoRules: Array<[string, string]> = [];
  const customProps = new Set<string>();
  const doc = root.ownerDocument;
  const rootNode = root.getRootNode();
  const all = rootNode instanceof ShadowRoot ? [...styleSheetsOf(doc), ...styleSheetsOf(rootNode)] : styleSheetsOf(doc);
  for (const sheet of all) {
    const cssRules = rulesOf(sheet);
    if (!cssRules) continue;
    const base = sheet.href ?? doc.baseURI;
    let cached = sheetScanCache.get(sheet);
    if (!cached || cached[0] !== cssRules.length) {
      const items: CachedSheet[1] = [];
      const walk = (list: CSSRuleList, conds: CSSRule[]) => {
        for (const rule of list) {
          if (rule instanceof CSSFontFaceRule) {
            items.push([rule, conds, normFamily(rule.style.getPropertyValue('font-family'))]);
          } else if (rule instanceof CSSStyleRule) {
            const sel = rule.selectorText;
            const baseSel = sel.replace(OPAQUE_PSEUDO_RE, '');
            if (baseSel !== sel) items.push([rule, conds, baseSel]);
          } else if ('cssRules' in rule) {
            walk((rule as CSSGroupingRule).cssRules, [...conds, rule]);
          }
        }
      };
      walk(cssRules, []);
      sheetScanCache.set(sheet, (cached = [cssRules.length, items]));
    }
    for (const [rule, conds, key] of cached[1]) {
      if (!conds.every(conditionHolds)) continue;
      if (rule instanceof CSSFontFaceRule) {
        fontFaces.push([key, rule.cssText, base]);
      } else if (matchesWithin(root, key)) {
        const cssText = rule.cssText;
        pseudoRules.push([cssText, base]);
        for (const m of cssText.matchAll(VAR_RE)) customProps.add(m[1]!);
      }
    }
  }
  return [fontFaces, pseudoRules, customProps];
}

export async function snapshot(el: Element, opts: SnapshotOptions): Promise<SnapshotResult> {
  const { width: cssWidth, height: cssHeight } = elementBoxSize(el);
  const width = Math.round(cssWidth * opts.scaleX);
  const height = Math.round(cssHeight * opts.scaleY);
  if (width <= 0 || height <= 0) return { bitmap: null, width: 0, height: 0, cssWidth, cssHeight };

  const [fontFaces, pseudoRules, customProps] = scanSheets(el);
  if (opts.styles) opts.styles.cache.customProps = customProps;
  const ctx: CloneContext = {
    isBoundary: opts.isBoundary,
    styles: opts.styles,
    rootStyle: opts.rootStyle,
    pending: [],
    customProps,
    pseudoRules: [],
    families: fontFaces.length > 0 ? new Set() : null,
    root: el,
    sel: readSelection(),
    overlays: [],
  };
  const clone = cloneNode(el, null, ctx, true) as Element;
  const toInline = [
    ...fontFaces.filter(([f]) => ctx.families!.has(f)).map(([, t, b]) => inlineCssUrls(t, b)),
    ...pseudoRules.map(([t, b]) => inlineCssUrls(t, b)),
  ];
  if (ctx.pending.length > 0) await Promise.all(ctx.pending);
  const css = `${toInline.length > 0 ? (await Promise.all(toInline)).join('\n') : ''}\n${ctx.pseudoRules.join('\n')}`;

  const body = new XMLSerializer().serializeToString(clone) + ctx.overlays.join('');
  const svgFor = (caret: string) =>
    // Scale with a CSS transform rather than viewBox: WebKit rasterizes
    // foreignObject content at 1x and ignores the viewBox scale.
    `<svg xmlns="${SVG_NS}" width="${width}" height="${height}">` +
    `<foreignObject x="0" y="0" width="${width}" height="${height}">` +
    `<div xmlns="${XHTML_NS}" style="width:${cssWidth}px;height:${cssHeight}px;${CARET_VAR}:${caret};` +
    `transform:scale(${width / cssWidth},${height / cssHeight});transform-origin:0 0">` +
    `<style>${css.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</style>${body}</div></foreignObject></svg>`;
  const render = async (svg: string) => toBitmap(await decodeSvg(svg, width, height), width, height);
  const caret = ctx.sel.caretColor;
  const svg = svgFor(caret ?? 'transparent');
  const [bitmap, caretOff] = await Promise.all([render(svg), caret ? render(svgFor('transparent')) : null]);
  return { bitmap, caretOff, width, height, cssWidth, cssHeight };
}
