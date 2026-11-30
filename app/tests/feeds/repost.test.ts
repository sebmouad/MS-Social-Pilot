// Re-posting when recipes run low (2026-11-30, owner's choice by form): a Page with fewer than 7 days of recipes left may
// post again what it posted itself more than 60 days ago, when no Page has used it since. Other Pages keep their blocks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '@/server/platforms/registry';
import { supplyLedgerView, REPOST_AFTER_DAYS, type PlannerPorts } from '@/modules/feeds/server/wordpress-planner';
import type { WordpressSettings } from '@/modules/feeds/server/wordpress-settings';
import type { LedgerRow, SourceRow } from '@/modules/feeds/server/wordpress-store';

const now = new Date('2026-12-20T10:00:00Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000);
const pages = [{ id: 'rf', name: 'RF' }, { id: 'other', name: 'Other' }];
const row = (id: string, targetId: string, wpPostId: string, title: string, at: Date, extra: Partial<LedgerRow> = {}): LedgerRow =>
  ({ id, sourceId: 'src1', targetId, wpPostId, slotAt: at, state: 'planned', postId: `post-${id}`, title, permalink: null, publishedAt: at, reason: null, skipped: [], claimedAt: at, ...extra });
const rows = [
  row('1', 'rf', 'w1', 'Old RF hit', daysAgo(90)),
  row('2', 'rf', 'w2', 'Recent RF post', daysAgo(30)),
  row('3', 'other', 'w3', 'Old post on the other Page', daysAgo(90)),
  row('4', 'rf', 'w4', 'Old on RF, recent elsewhere', daysAgo(90)), row('5', 'other', 'w4', 'Old on RF, recent elsewhere', daysAgo(10)),
  row('6', 'rf', 'w6', 'Old, then failed here', daysAgo(90)), row('7', 'rf', 'w7', 'Some recipe', daysAgo(20), { skipped: ['w6'] }),
];
const outside = [{ targetId: 'rf', title: 'Owner posted long ago', at: daysAgo(100) }, { targetId: 'rf', title: 'Owner posted lately', at: daysAgo(5) }];
const ports = { store: { async pages() { return pages; }, async ledgerSince() { return rows; }, async outsideTitles() { return outside; } } } as unknown as PlannerPorts;
const settings = { reuse: { enabled: false, cooldownDays: 30 }, targetTypes: ['page'], maxTargets: 50,
  defaults: { distinctAcrossPages: true, cooldownDays: 365 } } as unknown as WordpressSettings;
const source = { id: 'src1', config: { distinctAcrossPages: true, cooldownDays: 365 } } as unknown as SourceRow;

test('repost: off unless asked, every old recipe stays blocked', async () => {
  const view = await supplyLedgerView(settings, ports, source, now);
  for (const id of ['w1', 'w3', 'w4']) assert.ok(view.blocked.get('rf')?.has(id), id);
  assert.ok(view.blocked.get('rf')?.has('title:owner posted long ago'));
});

test('repost: a low Page gets back what it posted itself more than 60 days ago, and nothing else', async () => {
  const view = await supplyLedgerView(settings, ports, source, now, { pages: new Set(['rf']), afterDays: REPOST_AFTER_DAYS });
  const rf = view.blocked.get('rf')!;
  assert.ok(!rf.has('w1') && !rf.has('title:old rf hit'), 'its own post of 90 days ago is back');
  assert.ok(!rf.has('title:owner posted long ago'), "the owner's own post of 100 days ago is back");
  assert.ok(rf.has('w2'), 'its post of 30 days ago stays blocked');
  assert.ok(rf.has('w3'), "another Page's old post stays blocked");
  assert.ok(rf.has('w4'), 'a recipe another Page used 10 days ago stays blocked');
  assert.ok(rf.has('title:owner posted lately'));
  assert.ok(rf.has('w6'), 'a recipe that failed for one of its slots stays away');
  assert.ok(view.blocked.get('other')?.has('w1'), 'the other Page keeps its blocks');
});
