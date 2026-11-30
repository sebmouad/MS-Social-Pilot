// 100 posting times a day on one Page (2026-11-30, owner: « Post 100 a day » on Recettes - Faciles).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { channelConfig, planConfigPatchSchema, type PlanConfig } from '@/modules/feeds/wordpress/recipe';
import { WORDPRESS_DEFAULTS } from '@/modules/feeds/wordpress/config';

const hundred = Array.from({ length: 100 }, (_, i) => { const m = 7 * 60 + Math.round(i * 191 / 99) * 5; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; });

test('a Page may post 100 times a day', () => {
  assert.equal(new Set(hundred).size, 100);
  assert.equal(hundred.at(-1), '22:55');
  const schema = planConfigPatchSchema({ template: 2000, horizon: { min: 1, max: 14 }, cooldown: { min: 0, max: 730 }, age: { min: 0, max: 3650 }, delay: { min: 0, max: 60 } });
  const patch = schema.parse({ channels: { rf: { slots: hundred } } });
  assert.equal(patch.channels?.rf?.slots?.length, 100);
  assert.equal(channelConfig({ ...WORDPRESS_DEFAULTS, ...patch } as unknown as PlanConfig, 'rf').slots.length, 100);
});
