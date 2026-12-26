import test from 'node:test';
import assert from 'node:assert/strict';
import { ago, compact, span } from '../public/format.js';

const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;

test('lengths of time name at most two units', () => {
  assert.deepEqual([0, 900, 42 * SEC, MIN, 8 * MIN + 50 * SEC, HOUR, 3 * HOUR + 12 * MIN, DAY, 2 * DAY + 4 * HOUR + 59 * MIN].map(span),
    ['0 秒', '0 秒', '42 秒', '1 分钟', '8 分钟', '1 小时', '3 小时 12 分', '1 天', '2 天 4 小时']);
  // The clocks of two computers differ a little.
  assert.equal(span(-3000), '0 秒');
});

test('moments are told from now, and by their date after a day', () => {
  const now = new Date(2026, 11, 26, 20, 0).getTime();
  assert.deepEqual([now + 2000, now - 3 * SEC, now - 42 * SEC, now - 48 * MIN, now - 5 * HOUR - 59 * MIN].map((at) => ago(at, now)),
    ['刚刚', '刚刚', '42 秒前', '48 分钟前', '5 小时前']);
  assert.equal(ago(new Date(2026, 11, 24, 9, 30).getTime(), now), '12 月 24 日');
  assert.equal(ago(new Date(2025, 2, 1).getTime(), now), '2025 年 3 月 1 日');
});

test('amounts stay exact while they are small, and what nobody reported is a dash', () => {
  assert.deepEqual([undefined, null, 0, 48, 9999, 10_000, 31_240, 1_820_400, 14_200_000, 99_960_000, 123_400_000].map(compact),
    ['—', '—', '0', '48', '9,999', '1 万', '3.1 万', '182 万', '1,420 万', '9,996 万', '1.2 亿']);
});
