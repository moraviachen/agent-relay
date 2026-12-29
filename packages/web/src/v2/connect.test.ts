import { describe, expect, it } from 'vitest';
import { formatConnectCode, isCompleteConnectCode } from './connect';

describe('connect codes', () => {
  it('formats what people type', () => {
    expect(formatConnectCode('k7qm2xpa')).toBe('K7QM-2XPA');
    expect(formatConnectCode('K7QM-2XPA')).toBe('K7QM-2XPA');
    expect(formatConnectCode(' k7q ')).toBe('K7Q');
    expect(formatConnectCode('k7qm2')).toBe('K7QM-2');
    expect(formatConnectCode('K7QM-2XPA-EXTRA')).toBe('K7QM-2XPA');
  });

  it("accepts look-alike letters the way the relay does", () => {
    expect(formatConnectCode('OIL0-abcd')).toBe('0110-ABCD');
  });

  it('knows a complete code', () => {
    expect(isCompleteConnectCode('K7QM-2XPA')).toBe(true);
    expect(isCompleteConnectCode('K7QM-2XP')).toBe(false);
  });
});
