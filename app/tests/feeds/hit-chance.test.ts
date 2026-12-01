// Hit chance per Page (2026-12-01): dish kinds that hit on a Page go up, kinds that never hit there go down.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hitChanceModel, HIT_CEIL, HIT_FLOOR } from '@/modules/feeds/wordpress/memory';

const posts: Array<{ targetId: string; title: string; reach: number }> = [];
const add = (title: string, n: number, hits: number) => { for (let i = 0; i < n; i++) posts.push({ targetId: 'rf', title: `${title} ${i}`, reach: i < hits ? 200_000 : 15_000 }); };
add('Wrap jambon fromage grillé', 10, 6);      // hits often
add('Ragoût de boeuf mijoté', 20, 0);          // never hits
add('Tarte aux pommes', 40, 2);                // about the Page's rate
for (let i = 0; i < 10; i++) posts.push({ targetId: 'small', title: `Wrap ${i}`, reach: 30 });

test('hit chance: a kind that hits often goes up, one that never hits goes down, within bounds', () => {
  const chance = hitChanceModel(posts);
  const wrap = chance('rf', 'Wrap au poulet grillé')!; const stew = chance('rf', 'Bœuf mijoté aux carottes')!;
  assert.ok(wrap > 1.2 && wrap <= HIT_CEIL, `wrap ${wrap}`);
  assert.ok(stew < 0.8 && stew >= HIT_FLOOR, `stew ${stew}`);
});

test('hit chance: unknown kinds, unknown Pages and Pages with too few posts get nothing', () => {
  const chance = hitChanceModel(posts);
  assert.equal(chance('rf', 'Soupe miso'), null);
  assert.equal(chance('other', 'Wrap jambon'), null);
  assert.equal(chance('small', 'Wrap jambon'), null);
  assert.equal(chance(null, 'Wrap jambon'), null);
});
