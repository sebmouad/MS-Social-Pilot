// The daily replan (2026-11-28): a replacement the planner scores lower than the recipe it replaced is undone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replacementWorse } from '@/modules/feeds/server/wordpress-cockpit';

test('replan: a replacement scored below the original is undone; equal, better or unscored stays', () => {
  // « Œufs mimosa au saumon fumé » (86) replaced by « Paris-Brest » (63) on 28 Nov.
  assert.equal(replacementWorse(86, 63), true);
  assert.equal(replacementWorse(53, 72), false);
  assert.equal(replacementWorse(70, 70), false);
  assert.equal(replacementWorse(null, 40), false);
  assert.equal(replacementWorse(80, null), false);
});
