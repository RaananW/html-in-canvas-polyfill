import { describe, expect, it } from 'vitest';
import { elementBoxSize } from '../../src/dom';
import { snapToUnit } from '../../src/snapshot/serializer';

describe('elementBoxSize', () => {
  it('computes border-box dimensions for SVG elements without offsetWidth', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.style.cssText = 'width:40px;height:20px;padding:3px 5px;border:2px solid black;box-sizing:content-box';
    document.body.append(svg);
    try {
      expect(elementBoxSize(svg)).toEqual({ width: 54, height: 30 });
      svg.style.boxSizing = 'border-box';
      expect(elementBoxSize(svg)).toEqual({ width: 40, height: 20 });
      svg.style.display = 'none';
      expect(elementBoxSize(svg)).toEqual({ width: 0, height: 0 });
    } finally {
      svg.remove();
    }
  });
});

describe('snapToUnit', () => {
  it('restores a size rounded to six significant digits', () => {
    // 273.28125 px (17490/64) computes as "273.281px", which Blink reads back as 273.265625.
    expect(snapToUnit('273.281px', 1 / 64)).toBe('273.28125px');
    expect(snapToUnit('60.9219px', 1 / 64)).toBe('60.921875px');
  });

  it('keeps whole pixels and Gecko units', () => {
    expect(snapToUnit('34px', 1 / 64)).toBe('34px');
    expect(Number.parseFloat(snapToUnit('273.283px', 1 / 60)) * 60).toBeCloseTo(16397, 6);
  });

  it('leaves other values, and every value without a unit', () => {
    expect(snapToUnit('auto', 1 / 64)).toBe('auto');
    expect(snapToUnit('50%', 1 / 64)).toBe('50%');
    expect(snapToUnit('calc(1px + 2%)', 1 / 64)).toBe('calc(1px + 2%)');
    expect(snapToUnit('273.281px', 0)).toBe('273.281px');
  });
});
