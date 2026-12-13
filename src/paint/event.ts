export interface CanvasPaintEventInit extends EventInit {
  changedElements?: Element[];
}

export class CanvasPaintEvent extends Event {
  readonly #changed: readonly Element[];

  constructor(type: string, init: CanvasPaintEventInit = {}) {
    super(type, init);
    this.#changed = Object.freeze([...(init.changedElements ?? [])]);
  }

  get changedElements(): readonly Element[] {
    return this.#changed;
  }
}

export interface ElementGeometryUpdateEventInit extends EventInit {
  elements?: Element[];
}

/** Fired on a canvas after geometry updates from its OffscreenCanvas are applied. */
export class ElementGeometryUpdateEvent extends Event {
  readonly #elements: readonly Element[];

  constructor(type: string, init: ElementGeometryUpdateEventInit = {}) {
    super(type, init);
    this.#elements = Object.freeze([...(init.elements ?? [])]);
  }

  get elements(): readonly Element[] {
    return this.#elements;
  }
}
