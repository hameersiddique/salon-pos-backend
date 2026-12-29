import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { toMillis, fromMillis, allocate, percentOf } = require('../dist/core/money.js');
const { normalizePhone, localToUtc, presetRange } = require('../dist/core/util.js');

describe('money', () => {
  it('uses whole thousandths, never floating point sums', () => {
    expect(toMillis('0.1') + toMillis('0.2')).toBe(toMillis('0.3'));
    expect(toMillis('1.0005')).toBe(1001);
    expect(fromMillis(8550)).toBe('8.550');
    expect(percentOf(9000, 500)).toBe(450);
    for (const total of [1, 100, 999, 1001]) expect(allocate(total, [3, 3, 3]).reduce((a, b) => a + b)).toBe(total);
  });
});

describe('phones and dates', () => {
  it('normalises numbers and rejects nonsense', () => {
    expect(normalizePhone('5000 0001')).toBe('+96550000001');
    expect(normalizePhone('+44 20 7946 0958')).toBe('+442079460958');
    expect(normalizePhone('123')).toBeNull();
  });

  it('works in salon time', () => {
    expect(localToUtc('2026-01-01', '00:30', 'Asia/Kuwait').toISOString()).toBe('2025-12-31T21:30:00.000Z');
    expect(presetRange('this_week', '2026-12-28')).toEqual({ from: '2026-12-27', to: '2026-12-28' });
  });
});

// The web app and the API must apply identical rules.
const web = new URL('../../frontend/src/core/', import.meta.url);
describe.skipIf(!existsSync(web))('shared rules', () => {
  it('are the same in the frontend and the backend', () => {
    const api = new URL('../src/core/', import.meta.url);
    expect(readdirSync(api).sort()).toEqual(readdirSync(web).sort());
    for (const file of readdirSync(web)) expect(readFileSync(new URL(file, api), 'utf8'), file).toBe(readFileSync(new URL(file, web), 'utf8'));
  });
});
