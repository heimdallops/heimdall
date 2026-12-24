import { describe, expect, it } from 'vitest';

import { bigintReplacer } from '../../../../src/core/engine/json.ts';

describe('bigintReplacer', () => {
  it('writes a safe-range BigInt as a number', () => {
    expect(JSON.stringify({ n: 2n }, bigintReplacer)).toBe('{"n":2}');
  });

  it('writes a BigInt beyond MAX_SAFE_INTEGER as a string without rounding', () => {
    const big = BigInt(Number.MAX_SAFE_INTEGER) + 2n;
    expect(JSON.stringify({ n: big }, bigintReplacer)).toBe('{"n":"9007199254740993"}');
  });

  it('switches to strings just outside the safe range, in both directions', () => {
    const max = BigInt(Number.MAX_SAFE_INTEGER);
    expect(JSON.stringify([max, max + 1n, -max, -max - 1n], bigintReplacer)).toBe(
      '[9007199254740991,"9007199254740992",-9007199254740991,"-9007199254740992"]'
    );
  });

  it('handles nested BigInts and leaves other values, including plain numbers, alone', () => {
    const value = { a: [1n, { b: -3n }], s: 'x', i: 4, f: 1.5, z: null };
    expect(JSON.stringify(value, bigintReplacer)).toBe(
      '{"a":[1,{"b":-3}],"s":"x","i":4,"f":1.5,"z":null}'
    );
  });
});
