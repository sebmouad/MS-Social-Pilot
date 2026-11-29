// Slot order (2026-11-29): the Page with the biggest usual reach chooses first, so its slots get the best recipes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePicker } from '@/modules/feeds/server/wordpress-pick';
import { autopilotOf } from '@/modules/feeds/wordpress/autopilot';

test('pick order: bigger Pages choose first, then their strongest hours, then time', () => {
  const base = { pilot: autopilotOf(undefined), timeZone: 'Europe/Paris', ratings: new Map(), history: () => null, weather: new Map(), timeline: new Map(), winners: new Set<string>(), winnerQuota: 0, candidates: [] };
  const at = (iso: string) => new Date(iso);
  const needs = [{ targetId: 'small', slotAt: at('2026-12-01T07:00:00Z') }, { targetId: 'big', slotAt: at('2026-12-01T18:00:00Z') }, { targetId: 'big', slotAt: at('2026-12-01T08:00:00Z') }];
  const sized = makePicker({ ...base, pageSize: new Map([['big', Math.log1p(10_000)], ['small', Math.log1p(40)]]) });
  assert.deepEqual(sized.orderNeeds(needs).map(n => `${n.targetId} ${n.slotAt.toISOString().slice(11, 16)}`), ['big 08:00', 'big 18:00', 'small 07:00']);
  // Without Page sizes the order is as before (strongest hours, then time).
  assert.deepEqual(makePicker(base).orderNeeds(needs).map(n => n.targetId), ['small', 'big', 'big']);
});
