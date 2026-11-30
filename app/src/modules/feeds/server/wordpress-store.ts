import { randomUUID } from 'node:crypto';
import { prisma } from '@/server/data';
import { Prisma } from '../../../../generated/client';

/** Persistence of recipe sources and the plan ledger. Every statement is scoped by workspace. */
export type PlanState = 'claimed' | 'planned' | 'uncertain' | 'failed';
export type SourceRow = {
  id: string; workspaceId: string; name: string; siteUrl: string; /** Encrypted "username:application-password" or Bearer token for this blog; null when none is saved. */ apiCredential: string | null; enabled: boolean; allTargets: boolean; targetIds: string[]; config: unknown;
  lastRunAt: Date | null; lastError: string | null; lastSummary: unknown; createdAt: Date; updatedAt: Date;
};
export type LedgerRow = {
  id: string; sourceId: string; targetId: string; wpPostId: string; slotAt: Date; state: PlanState; postId: string | null; title: string; permalink: string | null;
  publishedAt?: Date | null;
  reason: string | null; skipped: string[]; claimedAt: Date; targetName?: string;
  /** Autopilot score (0–100) and kind the slot was filled with, when it chose (2026-11-16). */
  score?: number | null; kind?: string | null;
};
export type ClaimInput = { workspaceId: string; sourceId: string; targetId: string; wpPostId: string; slotAt: Date; title: string; permalink: string | null; skipped: string[]; score?: number | null; kind?: string | null };
export type Settlement = { state: PlanState; postId?: string | null; reason?: string | null; skipped?: string[]; style?: string | null; imageSource?: 'site' | 'generated' | null };
export type RunRecord = { at: Date; error: string | null; summary: Record<string, unknown> };

export interface RecipeStore {
  enabledSources(limit: number): Promise<SourceRow[]>;
  pages(source: SourceRow, types: readonly string[], limit: number): Promise<Array<{ id: string; name: string }>>;
  ledgerSince(sourceId: string, from: Date): Promise<LedgerRow[]>;
  expireStale(sourceId: string, before: Date): Promise<number>;
  /** Upcoming planned slots whose post a member moved back to draft are released (2026-11-19); optional for test stores. */
  releaseDrafted?(sourceId: string, now: Date): Promise<number>;
  /** First lines of the Pages' posts published outside this app since `from` (2026-11-21); optional for test stores. */
  outsideTitles?(pageIds: readonly string[], from: Date): Promise<Array<{ targetId: string; title: string; at?: Date }>>;
  /** The biggest posts made outside this app before `before` (2026-11-22): at least `minReach` and 5× their Page's usual. */
  outsideHits?(pageIds: readonly string[], before: Date, minReach: number, limit: number): Promise<Array<{ targetId: string; title: string; reach: number }>>;
  claim(input: ClaimInput): Promise<string | null>;
  settle(workspaceId: string, id: string, settlement: Settlement): Promise<void>;
  recordRun(workspaceId: string, sourceId: string, run: RunRecord): Promise<void>;
  /** Failed and uncertain slots at or after `from`, soonest first. */
  unresolved(sourceId: string, from: Date, limit: number): Promise<LedgerRow[]>;
  /** Scheduled slots after `from` that hold a post, least recently attempted first. */
  plannedUpcoming(sourceId: string, from: Date, limit: number): Promise<LedgerRow[]>;
  /** Record a refused cancellation without changing its state, receipt or reason. */
  deferCancellation?(workspaceId: string, id: string, postId: string): Promise<void>;
  /** Settle a slot only while it is still in `expected`; false when another actor already changed it. */
  settleIf(workspaceId: string, id: string, expected: PlanState, settlement: Settlement & { expectedPostId?: string | null }): Promise<boolean>;
}

const SOURCE_COLUMNS = `id, "workspaceId", name, "siteUrl", "apiCredential", enabled, "allTargets", "targetIds", config, "lastRunAt", "lastError", "lastSummary", "createdAt", "updatedAt"`;
const LEDGER_COLUMNS = `id, "sourceId", "targetId", "wpPostId", "slotAt", state, "postId", title, permalink, reason, skipped, "claimedAt", score, kind`;
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
type RawSource = Omit<SourceRow, 'targetIds'> & { targetIds: unknown };
type RawLedger = Omit<LedgerRow, 'skipped'> & { skipped: unknown };
export const toSource = (row: RawSource): SourceRow => ({ ...row, targetIds: strings(row.targetIds) });
export const toLedger = (row: RawLedger): LedgerRow => ({ ...row, skipped: strings(row.skipped) });

export async function selectSource(workspaceId: string): Promise<SourceRow | null> {
  const rows = await prisma.$queryRawUnsafe<RawSource[]>(`SELECT ${SOURCE_COLUMNS} FROM wordpress_recipe_sources WHERE "workspaceId" = $1 LIMIT 1`, workspaceId);
  return rows[0] ? toSource(rows[0]) : null;
}
/** Read as a plan (2026-11-17): what is still to come first, soonest first, then what has passed, latest first. */
export async function selectPlans(workspaceId: string, sourceId: string, offset: number, limit: number, now = new Date()): Promise<LedgerRow[]> {
  const rows = await prisma.$queryRawUnsafe<Array<RawLedger & { targetName: string | null }>>(
    `SELECT p.id, p."sourceId", p."targetId", p."wpPostId", p."slotAt", p.state, p."postId", p.title, p.permalink, p.reason, p.skipped, p."claimedAt", p.score, p.kind, t.name AS "targetName"
     FROM wordpress_recipe_plans p LEFT JOIN targets t ON t.id = p."targetId" AND t."workspaceId" = p."workspaceId"
     WHERE p."workspaceId" = $1 AND p."sourceId" = $2 ORDER BY (p."slotAt" >= $5) DESC, CASE WHEN p."slotAt" >= $5 THEN p."slotAt" END ASC, p."slotAt" DESC, p.id ASC OFFSET $3 LIMIT $4`, workspaceId, sourceId, offset, limit, now);
  return rows.map(row => ({ ...toLedger(row), targetName: row.targetName ?? '' }));
}
export async function countPlans(workspaceId: string, sourceId: string): Promise<Record<string, number>> {
  const rows = await prisma.$queryRaw<Array<{ state: string; count: bigint }>>`SELECT state, COUNT(*)::bigint AS count FROM wordpress_recipe_plans WHERE "workspaceId" = ${workspaceId} AND "sourceId" = ${sourceId} GROUP BY state`;
  return Object.fromEntries(rows.map(r => [r.state, Number(r.count)]));
}

export const prismaRecipeStore: RecipeStore = {
  async enabledSources(limit) {
    const rows = await prisma.$queryRawUnsafe<RawSource[]>(`SELECT ${SOURCE_COLUMNS} FROM wordpress_recipe_sources WHERE enabled = true ORDER BY "lastRunAt" ASC NULLS FIRST, id ASC LIMIT $1`, limit);
    return rows.map(toSource);
  },
  async pages(source, types, limit) {
    const ids = source.allTargets ? null : source.targetIds;
    if (ids && !ids.length) return [];
    return prisma.$queryRaw<Array<{ id: string; name: string }>>`SELECT id, name FROM targets WHERE "workspaceId" = ${source.workspaceId} AND enabled = true AND "canPublish" = true AND type::text = ANY(${[...types]}::text[]) AND (${ids === null} OR id = ANY(${ids ?? []}::text[])) ORDER BY name ASC, id ASC LIMIT ${limit}`;
  },
  async ledgerSince(sourceId, from) {
    const rows = await prisma.$queryRawUnsafe<RawLedger[]>(`SELECT l.*,
      CASE WHEN pt.status::text = 'published' THEN pt."publishedAt" ELSE NULL END AS "publishedAt"
      FROM wordpress_recipe_plans l
      JOIN wordpress_recipe_sources s ON s.id = l."sourceId" AND s."workspaceId" = l."workspaceId"
      LEFT JOIN posts p ON p.id = l."postId" AND p."workspaceId" = l."workspaceId"
      LEFT JOIN post_targets pt ON pt."postId" = p.id AND pt."targetId" = l."targetId"
      WHERE l."sourceId" = $1 AND l."slotAt" >= $2`, sourceId, from);
    return rows.map(toLedger);
  },
  async outsideHits(pageIds, before, minReach, limit) {
    if (!pageIds.length) return [];
    // The owner's own hits from the phone app (« Camembert feuilleté au bacon » 1.24M) are never in the plan ledger, so the
    // evergreen winners never brought them back (2026-11-22). Their caption is the recipe's title.
    return prisma.$queryRaw<Array<{ targetId: string; title: string; reach: number }>>`
      WITH posts AS (SELECT ep."targetId", ep."remoteId", ep.message, ep."createdTime",
          COALESCE((ep.insights->>'post_total_media_view_unique')::numeric, (ep.insights->>'reach')::numeric) AS reach
        FROM external_posts ep WHERE ep."targetId" = ANY(${[...pageIds]}::text[]) AND ep."remoteMissingAt" IS NULL AND ep.message IS NOT NULL
          AND COALESCE(ep.insights->>'post_total_media_view_unique', ep.insights->>'reach') ~ '^[0-9.]+$'),
      usual AS (SELECT "targetId", percentile_cont(0.5) WITHIN GROUP (ORDER BY reach) AS median FROM posts GROUP BY 1)
      SELECT p."targetId", split_part(p.message, E'\n', 1) AS title, p.reach::int AS reach FROM posts p JOIN usual u ON u."targetId" = p."targetId"
      WHERE p."createdTime" < ${before} AND p.reach >= GREATEST(${minReach}, 5 * u.median)
        AND NOT EXISTS (SELECT 1 FROM post_targets pt WHERE pt."targetId" = p."targetId" AND pt."remotePostId" = p."remoteId")
      ORDER BY p.reach DESC LIMIT ${limit}`.catch(() => []);
  },
  async outsideTitles(pageIds, from) {
    if (!pageIds.length) return [];
    // Another tool posting on the same Page (2026-11-21: on Recettes - Faciles its captions are the recipe's title) must
    // not be followed by the autopilot posting the same recipe again.
    return prisma.$queryRaw<Array<{ targetId: string; title: string; at: Date }>>`SELECT ep."targetId", split_part(ep.message, E'\n', 1) AS title, ep."createdTime" AS at FROM external_posts ep
      WHERE ep."targetId" = ANY(${[...pageIds]}::text[]) AND ep."createdTime" > ${from} AND ep.message IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM post_targets pt WHERE pt."targetId" = ep."targetId" AND pt."remotePostId" = ep."remoteId")`.catch(() => []);
  },
  async releaseDrafted(sourceId, now) {
    // The autopilot only ever creates scheduled posts, so a draft behind an upcoming planned slot was withdrawn by a member:
    // the slot is released (cancelled), so the day's count and its free times are right again.
    const drafted = await prisma.$executeRaw`UPDATE wordpress_recipe_plans l SET state = 'failed', reason = 'cancelled', "updatedAt" = NOW() FROM posts p
      WHERE p.id = l."postId" AND l."sourceId" = ${sourceId} AND l.state = 'planned' AND l."slotAt" > ${now} AND p.status::text = 'draft'`;
    // A deleted post leaves its slot pointing at nothing (2026-11-24, 12 posts removed for the owner's 4-a-day test): released too.
    const deleted = await prisma.$executeRaw`UPDATE wordpress_recipe_plans l SET state = 'failed', reason = 'cancelled', "updatedAt" = NOW()
      WHERE l."sourceId" = ${sourceId} AND l.state = 'planned' AND l."slotAt" > ${now} AND l."postId" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.id = l."postId")`;
    return drafted + deleted;
  },
  async expireStale(sourceId, before) {
    return prisma.$executeRaw`UPDATE wordpress_recipe_plans SET state = 'uncertain', reason = 'claim_expired', "updatedAt" = NOW() WHERE "sourceId" = ${sourceId} AND state = 'claimed' AND "claimedAt" < ${before}`;
  },
  /** The unique slot key is the exactly-once claim; a failed slot may be claimed again, any other state may not. */
  async claim(input) {
    const rows = await prisma.$queryRaw<Array<{ id: string }>>`INSERT INTO wordpress_recipe_plans (id, "workspaceId", "sourceId", "targetId", "wpPostId", "slotAt", state, title, permalink, skipped, score, kind, "claimedAt", "createdAt", "updatedAt")
      VALUES (${`wrp_${randomUUID()}`}, ${input.workspaceId}, ${input.sourceId}, ${input.targetId}, ${input.wpPostId}, ${input.slotAt}, 'claimed', ${input.title}, ${input.permalink}, ${JSON.stringify(input.skipped)}::jsonb, ${input.score ?? null}, ${input.kind ?? null}, NOW(), NOW(), NOW())
      ON CONFLICT ("sourceId", "targetId", "slotAt") DO UPDATE SET "wpPostId" = EXCLUDED."wpPostId", state = 'claimed', "postId" = NULL, title = EXCLUDED.title, permalink = EXCLUDED.permalink, reason = NULL, skipped = EXCLUDED.skipped, score = EXCLUDED.score, kind = EXCLUDED.kind, "claimedAt" = NOW(), "updatedAt" = NOW()
      WHERE wordpress_recipe_plans.state = 'failed' RETURNING id`;
    return rows[0]?.id ?? null;
  },
  async settle(workspaceId, id, s) {
    await prisma.$executeRaw`UPDATE wordpress_recipe_plans SET state = ${s.state}, "postId" = ${s.postId ?? null}, reason = ${s.reason ?? null}, skipped = COALESCE(${s.skipped === undefined ? null : JSON.stringify(s.skipped)}::jsonb, skipped), style = COALESCE(${s.style ?? null}, style), "imageSource" = COALESCE(${s.imageSource ?? null}, "imageSource"), "updatedAt" = NOW() WHERE id = ${id} AND "workspaceId" = ${workspaceId}`;
  },
  async unresolved(sourceId, from, limit) {
    const rows = await prisma.$queryRawUnsafe<RawLedger[]>(`SELECT ${LEDGER_COLUMNS} FROM wordpress_recipe_plans WHERE "sourceId" = $1 AND "slotAt" >= $2 AND state IN ('failed', 'uncertain') ORDER BY "slotAt" ASC, id ASC LIMIT $3`, sourceId, from, limit);
    return rows.map(toLedger);
  },
  async plannedUpcoming(sourceId, from, limit) {
    const rows = await prisma.$queryRawUnsafe<RawLedger[]>(`SELECT ${LEDGER_COLUMNS} FROM wordpress_recipe_plans WHERE "sourceId" = $1 AND "slotAt" > $2 AND state = 'planned' AND "postId" IS NOT NULL ORDER BY "updatedAt" ASC, "slotAt" ASC, id ASC LIMIT $3`, sourceId, from, limit);
    return rows.map(toLedger);
  },
  async settleIf(workspaceId, id, expected, s) {
    const changed = await prisma.$executeRaw`UPDATE wordpress_recipe_plans SET state = ${s.state}, "postId" = ${s.postId ?? null}, reason = ${s.reason ?? null}, "updatedAt" = NOW() WHERE id = ${id} AND "workspaceId" = ${workspaceId} AND state = ${expected} AND ("postId" IS NOT DISTINCT FROM ${s.expectedPostId ?? null}::text)`;
    return changed === 1;
  },
  async deferCancellation(workspaceId, id, postId) {
    await prisma.$executeRaw`UPDATE wordpress_recipe_plans SET "updatedAt" = NOW()
      WHERE "workspaceId" = ${workspaceId} AND id = ${id} AND state = 'planned' AND "postId" = ${postId}`;
  },
  async recordRun(workspaceId, sourceId, run) {
    await prisma.$executeRaw`UPDATE wordpress_recipe_sources SET "lastRunAt" = ${run.at}, "lastError" = ${run.error}, "lastSummary" = ${JSON.stringify(run.summary)}::jsonb WHERE id = ${sourceId} AND "workspaceId" = ${workspaceId}`;
  },
};

/* ----- read model for Publishing (origin lookup) and the Feeds status card; every statement is workspace-scoped ----- */

export type PostOriginRow = { postId: string; sourceId: string; sourceName: string; title: string; permalink: string | null };
/** Recipe automation provenance of the given posts; posts the automation did not create are absent. */
export async function selectOriginsByPostIds(workspaceId: string, postIds: readonly string[]): Promise<PostOriginRow[]> {
  if (!postIds.length) return [];
  return prisma.$queryRaw<PostOriginRow[]>`SELECT DISTINCT ON (p."postId") p."postId" AS "postId", p."sourceId" AS "sourceId", s.name AS "sourceName", p.title, p.permalink
    FROM wordpress_recipe_plans p JOIN wordpress_recipe_sources s ON s.id = p."sourceId" AND s."workspaceId" = p."workspaceId"
    WHERE p."workspaceId" = ${workspaceId} AND p."postId" = ANY(${[...postIds]}::text[]) ORDER BY p."postId", p."slotAt" DESC`;
}
/** Ids of the workspace's posts that recipe automation created. */
export async function selectPostIdsWithOrigin(workspaceId: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ postId: string }>>`SELECT DISTINCT p."postId" AS "postId" FROM wordpress_recipe_plans p JOIN wordpress_recipe_sources s ON s.id = p."sourceId" AND s."workspaceId" = p."workspaceId"
    WHERE p."workspaceId" = ${workspaceId} AND p."postId" IS NOT NULL`;
  return rows.map(row => row.postId);
}
/** Whether the workspace has a recipe source at all. */
export async function hasRecipeSource(workspaceId: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ one: number }>>`SELECT 1 AS one FROM wordpress_recipe_sources WHERE "workspaceId" = ${workspaceId} LIMIT 1`;
  return rows.length > 0;
}

/**
 * A failed time that still needs a look (2026-11-17): not left empty or replaced on purpose, and not superseded by a
 * planned post on the same channel within `gapMinutes` (when the autopilot moves a channel's times, an interrupted
 * 15:00 slot is taken over by the new 15:30 one; it is history, not a problem). `alias` is the plan table's alias.
 */
// Slots emptied, replaced or cancelled on purpose (a withdrawn post, a paused source: 2026-11-20) are not failures to check.
export const stillFailedSql = (alias: 'l' | 'p', gapMinutes: number) => Prisma.sql`${Prisma.raw(alias)}.reason IS DISTINCT FROM 'left_empty' AND ${Prisma.raw(alias)}.reason IS DISTINCT FROM 'replaced' AND ${Prisma.raw(alias)}.reason IS DISTINCT FROM 'cancelled'
  AND NOT EXISTS (SELECT 1 FROM wordpress_recipe_plans o WHERE o."sourceId" = ${Prisma.raw(alias)}."sourceId" AND o."targetId" = ${Prisma.raw(alias)}."targetId" AND o.state = 'planned'
    AND o."slotAt" > ${Prisma.raw(alias)}."slotAt" - make_interval(mins => ${gapMinutes}::int) AND o."slotAt" < ${Prisma.raw(alias)}."slotAt" + make_interval(mins => ${gapMinutes}::int))`;

export type StatusSnapshot = {
  upcoming: Array<{ slotAt: Date; targetName: string; title: string }>;
  publishedToday: number;
  /** Failed and unsure slots since `failuresSince`, and the slots planned over the same days, for the full-day rule. */
  unresolved: Array<{ id: string; targetId: string; slotAt: Date; state: string; reason: string | null }>;
  planned: Array<{ id: string; targetId: string; slotAt: Date; state: string; reason: string | null }>;
};
/** Next planned slots, posts published inside [dayStart, dayEnd) and unresolved slots since `failuresSince`. */
export async function selectStatusSnapshot(workspaceId: string, sourceId: string, input: { now: Date; dayStart: Date; dayEnd: Date; failuresSince: Date; upcomingLimit: number; targetIds?: readonly string[]; gapMinutes?: number }): Promise<StatusSnapshot> {
  const unscoped = input.targetIds === undefined;
  const ids = [...(input.targetIds ?? [])];
  const [upcoming, published, unresolved, planned] = await Promise.all([
    prisma.$queryRaw<Array<{ slotAt: Date; targetName: string | null; title: string }>>`SELECT p."slotAt" AS "slotAt", t.name AS "targetName", p.title FROM wordpress_recipe_plans p
      LEFT JOIN targets t ON t.id = p."targetId" AND t."workspaceId" = p."workspaceId"
      WHERE p."workspaceId" = ${workspaceId} AND p."sourceId" = ${sourceId} AND p."slotAt" > ${input.now} AND p.state = 'planned' AND p."postId" IS NOT NULL AND (${unscoped} OR p."targetId" = ANY(${ids}::text[]))
      ORDER BY p."slotAt" ASC, p.id ASC LIMIT ${input.upcomingLimit}`,
    prisma.$queryRaw<Array<{ count: bigint }>>`SELECT COUNT(*)::bigint AS count FROM wordpress_recipe_plans p JOIN posts po ON po.id = p."postId" AND po."workspaceId" = p."workspaceId"
      WHERE p."workspaceId" = ${workspaceId} AND p."sourceId" = ${sourceId} AND po.status = 'published' AND po."publishedAt" >= ${input.dayStart} AND po."publishedAt" < ${input.dayEnd} AND (${unscoped} OR p."targetId" = ANY(${ids}::text[]))`,
    prisma.$queryRaw<StatusSnapshot['unresolved']>(Prisma.sql`SELECT p.id, p."targetId", p."slotAt", p.state, p.reason FROM wordpress_recipe_plans p
      WHERE p."workspaceId" = ${workspaceId} AND p."sourceId" = ${sourceId} AND p."slotAt" >= ${input.failuresSince} AND p.state IN ('failed', 'uncertain') AND (${unscoped} OR p."targetId" = ANY(${ids}::text[]))
        AND (p.state = 'uncertain' OR (${stillFailedSql('p', input.gapMinutes ?? 60)})) ORDER BY p."slotAt" LIMIT 2000`),
    prisma.$queryRaw<StatusSnapshot['planned']>`SELECT p.id, p."targetId", p."slotAt", p.state, p.reason FROM wordpress_recipe_plans p
      WHERE p."workspaceId" = ${workspaceId} AND p."sourceId" = ${sourceId} AND p."slotAt" >= ${input.failuresSince} AND p."slotAt" < ${input.dayEnd} AND p.state = 'planned' AND (${unscoped} OR p."targetId" = ANY(${ids}::text[]))
      LIMIT 5000`,
  ]);
  return { upcoming: upcoming.map(row => ({ slotAt: row.slotAt, targetName: row.targetName ?? '', title: row.title })), publishedToday: Number(published[0]?.count ?? 0), unresolved, planned };
}
