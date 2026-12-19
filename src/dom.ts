export const HOST_ATTR = 'data-hic-host';
export const XHTML_NS = 'http://www.w3.org/1999/xhtml';

/** Inherited typography and text-layout properties shared by the host and text-control mirror. */
export const TEXT_LAYOUT_PROPS =
  'direction font-family font-feature-settings font-kerning font-size font-stretch font-style font-variant font-weight letter-spacing line-height text-align text-indent text-transform white-space word-spacing'.split(
    ' ',
  );

export const isTextInput = (el: unknown): el is HTMLInputElement | HTMLTextAreaElement =>
  el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;

/** The unpatched `getComputedStyle`: the polyfill reads its own geometry rules. */
export const computedStyle: typeof getComputedStyle = globalThis.getComputedStyle?.bind(globalThis);

const nativeParentNode = typeof Node === 'undefined' ? undefined : Object.getOwnPropertyDescriptor(Node.prototype, 'parentNode')!.get!;

/**
 * `parentNode` as the DOM has it. Children moved into an auto-mode host
 * report the canvas as their `parentNode`; the polyfill's own walks need the
 * host.
 */
export function realParent(node: Node): ParentNode | null {
  return nativeParentNode ? (nativeParentNode.call(node) as ParentNode | null) : node.parentNode;
}

export function composedParent(node: Node): Node | null {
  const parent = realParent(node);
  return parent instanceof ShadowRoot ? parent.host : parent;
}

export function isElement(node: unknown): node is Element {
  return typeof node === 'object' && node !== null && (node as Node).nodeType === 1;
}

export function invalidState(message: string): DOMException {
  return new DOMException(message, 'InvalidStateError');
}

export const px = (v: string) => parseFloat(v) || 0;

/** Border-box size in CSS pixels, untransformed for HTML and SVG elements. */
export function elementBoxSize(el: Element): { width: number; height: number } {
  const he = el as HTMLElement;
  if (typeof he.offsetWidth === 'number') return { width: he.offsetWidth, height: he.offsetHeight };
  const cs = computedStyle(el);
  if (cs.display === 'none') return { width: 0, height: 0 };
  const w = parseFloat(cs.width);
  const h = parseFloat(cs.height);
  if (!(w >= 0 && h >= 0)) return el.getBoundingClientRect();
  if (cs.boxSizing === 'border-box') return { width: w, height: h };
  return {
    width: w + px(cs.paddingLeft) + px(cs.paddingRight) + px(cs.borderLeftWidth) + px(cs.borderRightWidth),
    height: h + px(cs.paddingTop) + px(cs.paddingBottom) + px(cs.borderTopWidth) + px(cs.borderBottomWidth),
  };
}

/** Readable document or shadow-root stylesheets, excluding the polyfill's own style tag. */
export function styleSheetsOf(root: Document | ShadowRoot): CSSStyleSheet[] {
  return [...root.styleSheets, ...(root.adoptedStyleSheets ?? [])].filter(
    (s) => !(isElement(s.ownerNode) && s.ownerNode.hasAttribute('data-hic-style')),
  );
}

/** Rules of a stylesheet, or null when cross-origin restrictions block reading it. */
export function rulesOf(sheet: CSSStyleSheet): CSSRuleList | null {
  try {
    return sheet.cssRules;
  } catch {
    return null;
  }
}

/** Accumulated offsetLeft/offsetTop up the offsetParent chain, stopping at `stop` (null = page). */
export function offsetTo(el: HTMLElement | null, stop: Element | null = null): { x: number; y: number; reached: boolean } {
  let x = 0;
  let y = 0;
  let n = el;
  while (n && n !== stop) {
    x += n.offsetLeft;
    y += n.offsetTop;
    const p = n.offsetParent as HTMLElement | null;
    if (p && p !== stop) {
      x += p.clientLeft;
      y += p.clientTop;
    }
    n = p;
  }
  return { x, y, reached: n === stop };
}

/** Appends a hidden offscreen box to the document element for style or text measurement. */
export function hiddenBox<K extends keyof HTMLElementTagNameMap>(tag: K, extra: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.setAttribute('aria-hidden', 'true');
  el.style.cssText = `position:fixed;left:-10000px;top:0;visibility:hidden;${extra}`;
  return document.documentElement.appendChild(el);
}

/** Sorts elements into reverse tree order (descendants before ancestors). */
export function reverseTreeOrder(elements: Iterable<Element>): Element[] {
  return [...elements].sort((a, b) => {
    const pos = a.compareDocumentPosition(b);
    return pos & Node.DOCUMENT_POSITION_FOLLOWING ? 1 : pos & Node.DOCUMENT_POSITION_PRECEDING ? -1 : 0;
  });
}
