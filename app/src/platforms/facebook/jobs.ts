import { configuredDiscoverFacebookAdObjects } from './ads-discovery';
import { saveAdObject } from '@/modules/ads/server/object-store';
import { storeInboxMetadata } from '@/modules/inbox/server/metadata';
import { CONFIG_BY_KEY } from '@/lib/config/registry';
import { redact } from '@/modules/root/server/admin/authz';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/server/data';
import { decryptSecret } from '@/server/secret-crypto';
import { configuredFacebookEngine } from '@/platforms/facebook/runtime';
import { runtimeConfig } from '@/server/config/store';
import { recordError } from '@/server/errors/recorder';
import { Prisma } from '../../../generated/client';
import { withRetries } from '@/server/jobs/retry';
import type { RetryBackoff } from '@/server/jobs/retry';
import { withWorkspaceOperation } from '@/server/data-control/guard';
import { lockInboxChannel, inboxCommentSuppressed, orderInboxCommentBatch } from '@/modules/inbox/server/comment-guard';
import { inboxSyncBounds } from '@/modules/inbox/server/sync-bounds';
import { lockPublishingTargets } from '@/modules/publishing/server/guard';
import { assertNoPostDeletionForRemoteIdentity } from '@/modules/publishing/server/post-deletion-guard';
import type { JobSummary } from '@/server/jobs/types';
import { OperationError } from '@/lib/operation-error';
import { assertWorkspaceJobAccess } from '@/server/jobs/access';
import { withSelectedResourceOperation } from '@/server/platforms/resource-lock';
import type { FeatureId } from '@/lib/product';
import { jobAbortSignal, jobStopRequested } from '@/server/jobs/job-context';
import { FACEBOOK_ANALYTICS_LOOKBACK_DAYS_SCHEMA } from './module';
import { purgeExpiredWebhookDeliveries } from './webhooks';
import { isMissingPostError, markPostMissing, postPart, reachAtAge } from './remote-missing';

const jobFeatures = {
  publishing: ['publishing/posts'],
  analytics: ['analytics/overview'],
  ads: ['analytics/overview', 'ads/overview'],
  inbox: ['inbox/conversations'],
} satisfies Record<string, FeatureId[]>;

function isAccessDenied(error: unknown): boolean { return error instanceof OperationError && ['forbidden', 'not_found', 'conflict'].includes(error.code); }
function granted(scopes: string | null | undefined, required: string[]): boolean {
  const actual = new Set((scopes ?? '').split(',').map(scope => scope.trim()).filter(Boolean));
  return required.length > 0 && required.every(scope => actual.has(scope));
}
function usable(account: { workspaceId: string; invalidatedAt: Date | null; tokenExpiresAt: Date | null; accessToken: string | null }, workspaceId: string, now: Date): boolean {
  return account.workspaceId === workspaceId && !account.invalidatedAt && (!account.tokenExpiresAt || account.tokenExpiresAt > now) && !!account.accessToken;
}
function currentTime(jobTime: Date): Date { return new Date(Math.max(jobTime.getTime(), Date.now())); }
async function readLookbackDays(key: 'meta.pageAnalyticsLookbackDays' | 'meta.adsAnalyticsLookbackDays'): Promise<number> {
  const value = FACEBOOK_ANALYTICS_LOOKBACK_DAYS_SCHEMA.safeParse(await runtimeConfig(key));
  if (!value.success) throw new OperationError('unavailable', 'Facebook analytics sync settings are unavailable.');
  return value.data;
}
async function assertFacebookJobAccess(workspaceId: string, anyFeatureOf: FeatureId[]): Promise<void> {
  if (await runtimeConfig('platforms.facebook.enabled') !== true) throw new OperationError('forbidden', 'Facebook jobs are disabled.');
  await assertWorkspaceJobAccess(workspaceId, { provider: 'facebook', anyFeatureOf });
}

const DAY_MS = 86_400_000;
type FairRow = { id: string };
type FacebookComments = Awaited<ReturnType<Awaited<ReturnType<typeof configuredFacebookEngine>>['listComments']>>;
async function fairBatch<Row extends FairRow>(key: string, limit: number, find: (cursor: string | null, direction: 'after' | 'before', take: number) => Promise<Row[]>): Promise<Row[]> {
  const settingKey = `sync.cursor.${key}`;
  const saved = await prisma.appSetting.findUnique({ where: { key: settingKey }, select: { value: true } });
  const cursor = typeof saved?.value === 'string' ? saved.value : null;
  let rows = await find(cursor, 'after', limit);
  if (cursor && rows.length < limit) rows = rows.concat(await find(cursor, 'before', limit - rows.length));
  if (rows.length) await prisma.appSetting.upsert({ where: { key: settingKey }, create: { key: settingKey, value: rows[rows.length - 1].id, encrypted: false, updatedAt: new Date() }, update: { value: rows[rows.length - 1].id, encrypted: false, updatedAt: new Date() } });
  return rows;
}
const finite = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
};
function validDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? date : null;
}

/**
 * Provider reads run here: no transaction and no selected-resource lock is open, so a slow
 * Graph call never pins a database connection. Bounded by the resource timeout and job shutdown.
 */
async function withProviderWindow<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), await runtimeConfig('sync.resourceOperationTimeoutMs') as number);
  const jobSignal = jobAbortSignal();
  const onJobAbort = () => controller.abort();
  jobSignal?.addEventListener('abort', onJobAbort, { once: true });
  if (jobSignal?.aborted) controller.abort();
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    jobSignal?.removeEventListener('abort', onJobAbort);
  }
}

/** Short admission check so a suspended or purging workspace triggers no provider traffic. */
function admitWorkspace(workspaceId: string): Promise<void> { return withWorkspaceOperation(workspaceId, async () => undefined); }

async function configuredScopes(key: 'meta.postReadScopes' | 'meta.pageInsightReadScopes' | 'meta.adsReadScopes'): Promise<string[]> {
  return ((await runtimeConfig(key)) as string[]).map(scope => scope.trim()).filter(Boolean);
}

/** Refresh provider-side scheduled posts that already have remote IDs. */
export async function syncScheduledPostStatus(now = new Date(), retryLimit = 0, retryBackoff?: RetryBackoff): Promise<JobSummary> {
  if (await runtimeConfig('platforms.facebook.enabled') !== true) return { examined: 0, updated: 0, skipped: 0, failed: 0 };
  const limit = await runtimeConfig('sync.maxItemsPerJob') as number;
  const rows = await prisma.postTarget.findMany({
    where: { status: 'scheduled_remote', remotePostId: { not: null }, target: { enabled: true, type: 'page', socialAccount: { is: { provider: 'facebook', invalidatedAt: null } } } },
    orderBy: [{ publishedAt: 'asc' }, { id: 'asc' }], take: limit,
    select: { id: true, postId: true, remotePostId: true, post: { select: { workspaceId: true, media: true } }, target: { select: { id: true, workspaceId: true, providerId: true } } },
  });
  const result: JobSummary = { examined: rows.length, updated: 0, skipped: 0, failed: 0 };
  if (!rows.length) return result;
  for (const row of rows) {
    if (!row.remotePostId || row.post.workspaceId !== row.target.workspaceId) { result.skipped++; continue; }
    try {
      await admitWorkspace(row.target.workspaceId);
      // Provider read first, with no transaction or lock held.
      const status = await withProviderWindow(signal => withRetries(async () => {
        await assertFacebookJobAccess(row.target.workspaceId, jobFeatures.publishing);
        const fresh = await prisma.postTarget.findFirst({ where: { id: row.id, postId: row.postId, status: 'scheduled_remote', remotePostId: row.remotePostId, post: { workspaceId: row.target.workspaceId }, target: { workspaceId: row.target.workspaceId, id: row.target.id, type: 'page', enabled: true, providerId: row.target.providerId, socialAccount: { is: { provider: 'facebook', invalidatedAt: null } } } }, select: { remotePostId: true, target: { select: { workspaceId: true, enabled: true, providerId: true, accessToken: true, socialAccount: { select: { workspaceId: true, accessToken: true, scopes: true, tokenExpiresAt: true, invalidatedAt: true } } } } } });
        const freshAccount = fresh?.target.socialAccount;
        const scopes = await configuredScopes('meta.postReadScopes');
        if (!fresh || fresh.remotePostId !== row.remotePostId || fresh.target.workspaceId !== row.target.workspaceId || !fresh.target.enabled || fresh.target.providerId !== row.target.providerId || !freshAccount || !usable(freshAccount, row.target.workspaceId, currentTime(now)) || !granted(freshAccount.scopes, scopes) || !fresh.target.accessToken && !freshAccount.accessToken) throw new OperationError('forbidden', 'Facebook job access is no longer available.');
        signal.throwIfAborted();
        const engine = await configuredFacebookEngine({ signal });
        const media = row.post.media;
        const contentKind = Array.isArray(media) && media.some(item => item && typeof item === 'object' && (item as { kind?: unknown }).kind === 'video') ? 'video' : Array.isArray(media) && media.some(item => item && typeof item === 'object' && (item as { kind?: unknown }).kind === 'image') ? 'image' : 'text';
        return engine.getStatus(decryptSecret(fresh.target.accessToken ?? freshAccount.accessToken), fresh.remotePostId!, { targetId: row.target.providerId, contentKind });
      }, retryLimit, retryBackoff));
      if (status.state !== 'published') { result.skipped++; continue; }
      const publishedId = status.remoteId || row.remotePostId;
      await withWorkspaceOperation(row.target.workspaceId, async () => {
        const outcome = await withSelectedResourceOperation(row.target.workspaceId, { kind: 'target', id: row.target.id }, async (tx, signal) => {
          signal.throwIfAborted();
          const postKey = JSON.stringify(['publishing-post', row.target.workspaceId, row.postId]);
          const postLock = await tx.$queryRaw<Array<{ acquired: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtextextended(${postKey}, 0)) AS acquired`;
          if (postLock[0]?.acquired !== true) return { updated: 0, skipped: 1 };
          await lockPublishingTargets(tx, row.target.workspaceId, [row.target.id]);
          await assertNoPostDeletionForRemoteIdentity(tx, row.target.workspaceId, row.target.id, row.remotePostId!);
          await assertFacebookJobAccess(row.target.workspaceId, jobFeatures.publishing);
          const stillBound = await prisma.postTarget.findFirst({ where: { id: row.id, postId: row.postId, status: 'scheduled_remote', remotePostId: row.remotePostId, post: { workspaceId: row.target.workspaceId }, target: { workspaceId: row.target.workspaceId, enabled: true, providerId: row.target.providerId, socialAccount: { is: { provider: 'facebook', invalidatedAt: null } } } }, select: { id: true, remotePostId: true, target: { select: { accessToken: true, socialAccount: { select: { workspaceId: true, accessToken: true, scopes: true, tokenExpiresAt: true, invalidatedAt: true } } } } } });
          const currentScopes = await configuredScopes('meta.postReadScopes');
          if (!stillBound || stillBound.remotePostId !== row.remotePostId || !stillBound.target.socialAccount || !usable(stillBound.target.socialAccount, row.target.workspaceId, currentTime(now)) || !granted(stillBound.target.socialAccount.scopes, currentScopes) || !stillBound.target.accessToken && !stillBound.target.socialAccount.accessToken) return { updated: 0, skipped: 1 };
          const changed = await tx.postTarget.updateMany({
            where: { id: row.id, postId: row.postId, targetId: row.target.id, status: 'scheduled_remote', remotePostId: row.remotePostId, post: { workspaceId: row.target.workspaceId } },
            // A scheduled photo is stored by its photo id; once live, keep the feed post id Facebook reports.
            data: { status: 'published', remotePostId: publishedId, ...(status.publishedAt ? { publishedAt: status.publishedAt } : { publishedAt: now }) },
          });
          if (!changed.count) return { updated: 0, skipped: 0 };
          const counts = await tx.postTarget.groupBy({ by: ['status'], where: { postId: row.postId, post: { workspaceId: row.target.workspaceId } }, _count: true });
          const total = counts.reduce((sum, item) => sum + item._count, 0);
          const published = counts.find(item => item.status === 'published')?._count ?? 0;
          const remote = counts.find(item => item.status === 'scheduled_remote')?._count ?? 0;
          const failed = counts.find(item => item.status === 'failed')?._count ?? 0;
          const processing = counts.find(item => item.status === 'processing')?._count ?? 0;
          const nextStatus = processing ? (published + remote > 0 ? 'partially_failed' : 'publishing') : (published + remote === total ? (remote ? 'scheduled' : 'published') : published ? 'partially_failed' : failed ? 'failed' : undefined);
          if (nextStatus) await tx.post.updateMany({ where: { id: row.postId, workspaceId: row.target.workspaceId }, data: { status: nextStatus, ...(published && !remote ? { publishedAt: now } : {}), updatedAt: now } });
          signal.throwIfAborted();
          await assertFacebookJobAccess(row.target.workspaceId, jobFeatures.publishing);
          const finalBinding = await tx.postTarget.findFirst({ where: { id: row.id, postId: row.postId, status: 'published', remotePostId: publishedId, post: { workspaceId: row.target.workspaceId }, target: { workspaceId: row.target.workspaceId, enabled: true, providerId: row.target.providerId, socialAccount: { is: { provider: 'facebook', invalidatedAt: null } } } }, select: { id: true, target: { select: { accessToken: true, socialAccount: { select: { workspaceId: true, accessToken: true, scopes: true, tokenExpiresAt: true, invalidatedAt: true } } } } } });
          const finalScopes = await configuredScopes('meta.postReadScopes');
          if (!finalBinding?.target.socialAccount || !usable(finalBinding.target.socialAccount, row.target.workspaceId, currentTime(now)) || !granted(finalBinding.target.socialAccount.scopes, finalScopes) || !finalBinding.target.accessToken && !finalBinding.target.socialAccount.accessToken) throw new OperationError('forbidden', 'Facebook job access changed before status persistence completed.');
          return { updated: 1, skipped: 0 };
        });
        result.updated += outcome.updated;
        result.skipped += outcome.skipped;
      });
    } catch (error) {
      if (isAccessDenied(error) || (error instanceof OperationError && error.code === 'conflict')) result.skipped++;
      else {
        result.failed++;
        await logItemFailure('scheduledPostStatus', row.target.id, error);
      }
    }
  }
  return result;
}

type PageTarget = { id: string; workspaceId: string; providerId: string };
type HistoryProgress = import('./post-history').HistoryProgress;
type PostHistory = Awaited<ReturnType<Awaited<ReturnType<typeof configuredFacebookEngine>>['getPostHistory']>>;
type PageFetch = {
  observations: Awaited<ReturnType<Awaited<ReturnType<typeof configuredFacebookEngine>>['getPageInsightObservations']>>;
  history: PostHistory | null;
  /** Cursor the history read resumed from; the write phase only commits if it is unchanged. */
  startCursor: HistoryProgress | undefined;
  failedMetrics: number;
  /** One-time history read (2026-11-14): the next cursor to save once the block's figures are stored. */
  backfill?: PageBackfill;
};
/** How far back the one-time Page history read has reached; `complete` once the configured depth is covered. */
type PageBackfill = { oldest: string; complete: boolean };
/** Facebook answers Page insights for at most about 93 days per request; blocks stay under that. */
const BACKFILL_BLOCK_DAYS = 60;

/** Current Page binding, or null when selection, connection, grant or token no longer allows the read. */
async function currentPageBinding(target: PageTarget, now: Date): Promise<{ token: string } | null> {
  const fresh = await prisma.target.findFirst({ where: { id: target.id, workspaceId: target.workspaceId, providerId: target.providerId, type: 'page', enabled: true, socialAccount: { is: { provider: 'facebook', invalidatedAt: null } } }, select: { providerId: true, accessToken: true, socialAccount: { select: { workspaceId: true, accessToken: true, scopes: true, tokenExpiresAt: true, invalidatedAt: true } } } });
  const scopes = await configuredScopes('meta.pageInsightReadScopes');
  if (!fresh?.socialAccount || !usable(fresh.socialAccount, target.workspaceId, currentTime(now)) || !granted(fresh.socialAccount.scopes, scopes) || !fresh.accessToken && !fresh.socialAccount.accessToken) return null;
  return { token: decryptSecret(fresh.accessToken ?? fresh.socialAccount.accessToken) };
}
async function readPageBackfill(db: Pick<typeof prisma, '$queryRaw'>, target: PageTarget): Promise<PageBackfill | undefined> {
  const rows = await db.$queryRaw<Array<{ cursor: PageBackfill }>>`SELECT cursor FROM facebook_sync_cursors WHERE "workspaceId" = ${target.workspaceId} AND "targetId" = ${target.id} AND kind = 'page_backfill' AND "providerId" = ${target.providerId}`;
  return rows[0]?.cursor;
}
async function readHistoryCursor(db: Pick<typeof prisma, '$queryRaw'>, target: PageTarget): Promise<HistoryProgress | undefined> {
  const rows = await db.$queryRaw<Array<{ cursor: HistoryProgress }>>`SELECT cursor FROM facebook_sync_cursors WHERE "workspaceId" = ${target.workspaceId} AND "targetId" = ${target.id} AND kind = 'post_history' AND "providerId" = ${target.providerId}`;
  return rows[0]?.cursor;
}

/** Read Page insights and post history from Facebook with no transaction or lock held. */
async function fetchPageAnalytics(target: PageTarget, now: Date, today: Date, retryLimit: number, retryBackoff?: RetryBackoff): Promise<PageFetch> {
  const fetched = await fetchRecentPageAnalytics(target, now, today, retryLimit, retryBackoff);
  // The one-time history block gets its own provider window (2026-11-14): sharing the Page's window either starved
  // post history or left the block cut short every time, so it never advanced. A block cut short is simply tried
  // again next sync and is not logged as an error.
  const older = await withProviderWindow(signal => readPageBackfillBlock(target, now, today, signal)).catch(async error => {
    if (jobAbortSignal()?.aborted) throw error;
    if (!(error instanceof Error && error.name === 'AbortError')) await logItemFailure('pageBackfill', target.id, error);
    return null;
  });
  if (older?.observations.length) fetched.observations.push(...older.observations);
  return { ...fetched, ...(older?.backfill ? { backfill: older.backfill } : {}) };
}

async function fetchRecentPageAnalytics(target: PageTarget, now: Date, today: Date, retryLimit: number, retryBackoff?: RetryBackoff): Promise<PageFetch> {
  // Page figures and post history each get their own provider window (2026-11-15): sharing one, a slow history read
  // left the figures without time (or the reverse), and the whole Page failed for that run.
  const observations = await withProviderWindow(signal => withRetries(async () => {
    await assertFacebookJobAccess(target.workspaceId, jobFeatures.analytics);
    const binding = await currentPageBinding(target, now);
    if (!binding) throw new OperationError('forbidden', 'Facebook job access is no longer available.');
    signal.throwIfAborted();
    const engine = await configuredFacebookEngine({ signal });
    const lookbackDays = await readLookbackDays('meta.pageAnalyticsLookbackDays');
    const since = new Date(today.getTime() - (lookbackDays - 1) * DAY_MS);
    return engine.getPageInsightObservations(binding.token, target.providerId, since, now);
  }, retryLimit, retryBackoff));
  let failedMetrics = observations.failedMetrics?.length ? 1 : 0;
  if (observations.failedMetrics?.length) await logItemFailure('pageInsights', target.id, observations.failedMetrics.map(item => `${item.metric}: ${item.message}`).join('; '));
  const historyBinding = await currentPageBinding(target, now);
  if (!historyBinding) throw new OperationError('forbidden', 'History access unavailable.');
  const startCursor = await readHistoryCursor(prisma, target);
  // Post history is best-effort: a provider refusal is counted and logged, Page insights still persist.
  let history: PostHistory | null = null;
  try {
    history = await withProviderWindow(async signal => {
      const historyEngine = await configuredFacebookEngine({ signal });
      return historyEngine.getPostHistory(historyBinding.token, target.providerId, now, startCursor);
    });
  } catch (historyError) {
    // Worker shutdown still aborts the target; a spent provider window only forfeits history.
    // Observations already fetched persist below instead of being discarded with the abort.
    if (jobAbortSignal()?.aborted) throw historyError;
    failedMetrics++;
    await logItemFailure('postHistory', target.id, historyError);
  }
  if (history?.failures.length) {
    failedMetrics++;
    await logItemFailure('postHistory', target.id, history.failures.join('; '));
  }
  // A read cut short by the provider window keeps the posts it finished; only one that kept nothing is a failure.
  if (history?.cutShort && history.posts.length === 0) {
    failedMetrics++;
    await logItemFailure('postHistory', target.id, 'Post history ran out of time before any post was read.');
  }
  return { observations, history, startCursor, failedMetrics };
}


/** One older block of a Page's daily figures, from where the last block stopped back to `meta.pageBackfillDays`. */
async function readPageBackfillBlock(target: PageTarget, now: Date, today: Date, signal: AbortSignal): Promise<{ observations: PageFetch['observations']; backfill?: PageBackfill } | null> {
  let backfill: PageBackfill | undefined;
  const observations = [] as unknown as PageFetch['observations'];
  // A newly linked Page used to show only its last 7 days and fill in day by day. Each sync reads one older block
  // (BACKFILL_BLOCK_DAYS) until `meta.pageBackfillDays` is covered or Facebook has no older figures. Only daily-style
  // series are kept; range totals stay with the normal window.
      const depthDays = Number(await runtimeConfig('meta.pageBackfillDays'));
      const saved = await readPageBackfill(prisma, target);
      if (depthDays > 0 && !saved?.complete) {
        const windowDays = await readLookbackDays('meta.pageAnalyticsLookbackDays');
        const limit = new Date(today.getTime() - (depthDays - 1) * DAY_MS);
        const blockEnd = saved ? new Date(saved.oldest) : new Date(today.getTime() - (windowDays - 1) * DAY_MS);
        const blockStart = new Date(Math.max(limit.getTime(), blockEnd.getTime() - BACKFILL_BLOCK_DAYS * DAY_MS));
        if (blockStart.getTime() >= blockEnd.getTime()) backfill = { oldest: blockEnd.toISOString(), complete: true };
        else {
          const binding = await currentPageBinding(target, now);
          if (binding) {
            signal.throwIfAborted();
            const engine = await configuredFacebookEngine({ signal });
            const older = await engine.getPageInsightObservations(binding.token, target.providerId, blockStart, blockEnd);
            const kept = older.filter(item => item.endTime && !item.period.startsWith('total_over_range') && item.period !== 'lifetime');
            observations.push(...kept);
            // Nothing numeric that far back means the Page (or Facebook's retention) ends here.
            const reachedEnd = blockStart.getTime() <= limit.getTime() || !kept.some(item => item.numeric !== null && item.numeric !== 0);
            backfill = { oldest: blockStart.toISOString(), complete: reachedEnd };
          }
        }
      }
  return { observations, ...(backfill ? { backfill } : {}) };
}

/** Refresh current daily Page snapshots for enabled connections in their own workspace. */
/** `scope` reads one workspace now (its « Sync now »), without moving the shared fair-batch cursor. */
/**
 * « Sync now » reads one workspace while someone waits: its Pages and ad accounts are read a few at a time instead of
 * one after another (ten Pages took about seven minutes). Each item still takes its own locks and writes its own rows,
 * so items never share a transaction. The scheduled job keeps reading one item at a time across all workspaces.
 */
const SCOPED_CONCURRENCY = 4;
async function eachInTurn<T>(items: readonly T[], concurrency: number, work: (item: T) => Promise<void>) {
  let next = 0;
  const lane = async () => { while (next < items.length && !jobStopRequested()) { const item = items[next++]!; await work(item); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, lane));
}

export async function syncPageAnalytics(now = new Date(), retryLimit = 0, retryBackoff?: RetryBackoff, scope?: { workspaceId: string }): Promise<JobSummary> {
  if (await runtimeConfig('platforms.facebook.enabled') !== true) return { examined: 0, updated: 0, skipped: 0, failed: 0 };
  const limit = await runtimeConfig('sync.maxItemsPerJob') as number;
  const targetWhere = { type: 'page' as const, enabled: true, socialAccount: { is: { provider: 'facebook', invalidatedAt: null } } };
  const targetSelect = { id: true, workspaceId: true, providerId: true } as const;
  const targets = scope
    ? await prisma.target.findMany({ where: { ...targetWhere, workspaceId: scope.workspaceId }, orderBy: { id: 'asc' }, take: limit, select: targetSelect })
    : await fairBatch('page-analytics', limit, (cursor, direction, take) => prisma.target.findMany({
    where: { AND: [targetWhere, ...(cursor ? [{ id: { [direction === 'after' ? 'gt' : 'lte']: cursor } }] : [])] },
    orderBy: { id: 'asc' }, take,
    select: { id: true, workspaceId: true, providerId: true },
  }));
  const result: JobSummary = { examined: targets.length, updated: 0, skipped: 0, failed: 0 };
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const one = async (target: (typeof targets)[number]) => {
    try {
      await admitWorkspace(target.workspaceId);
      const fetched = await fetchPageAnalytics(target, now, today, retryLimit, retryBackoff);
      await withWorkspaceOperation(target.workspaceId, async () => {
        const outcome = await withSelectedResourceOperation(target.workspaceId, { kind: 'target', id: target.id }, async (tx, signal) => {
          let persistedCount = 0;
          await assertFacebookJobAccess(target.workspaceId, jobFeatures.analytics);
          if (!await currentPageBinding(target, now)) return { updated: 0, skipped: 1, failed: 0 };
          // History and cursor commit atomically under the selected-resource lock; a cursor that moved
          // while Facebook was being read means another run already advanced it, so keep that one.
          const history = fetched.history;
          if (history && JSON.stringify(await readHistoryCursor(tx, target) ?? null) === JSON.stringify(fetched.startCursor ?? null)) {
            // One post, two ids (2026-11-22): a Page with a new-style profile lists its posts as « profileId_postId » while
            // publishing returned « pageId_postId ». The app's id is kept, so the feed copy joins its post everywhere.
            const own = history.posts.length ? new Map((await tx.$queryRaw<Array<{ remotePostId: string }>>`SELECT "remotePostId" FROM post_targets WHERE "targetId" = ${target.id} AND "remotePostId" IS NOT NULL`)
              .map(row => [postPart(row.remotePostId), row.remotePostId])) : new Map<string, string>();
            for (const post of history.posts) post.remoteId = own.get(postPart(post.remoteId)) ?? post.remoteId;
            // Facebook's comment total includes the comment this app posted under its own post (the recipe); it is not audience engagement.
            const ownFirstComment = new Set((history.posts.length ? await tx.$queryRaw<Array<{ remotePostId: string }>>`SELECT "remotePostId" FROM post_targets WHERE "targetId" = ${target.id} AND "firstCommentId" IS NOT NULL AND "remotePostId" = ANY(${history.posts.map(post => post.remoteId)}::text[])` : []).map(row => row.remotePostId));
            for (const post of history.posts) {
              signal.throwIfAborted();
              if (ownFirstComment.has(post.remoteId) && typeof post.insights.comments === 'number' && post.insights.comments > 0) post.insights = { ...post.insights, comments: post.insights.comments - 1 };
              // Insights are merged, not replaced (2026-11-22): a metric Facebook refused on this read (« HTTP 500, please
              // retry » on post_total_media_view_unique, 9 times since 17 Nov) keeps its last value instead of vanishing.
              // Reach at fixed ages (2026-11-22): read once between 2 and 5 hours and once between 22 and 30 hours, never
              // overwritten, so posts of different ages compare fairly (tests, manual vs app). This sync runs hourly.
              const at = reachAtAge(post.insights, post.createdTime, now);
              await tx.$executeRaw`INSERT INTO external_posts (id, "targetId", "remoteId", message, permalink, "statusType", "pictureUrl", "createdTime", insights, "insightsSyncedAt", "fetchedAt", "reach3h", "reach24h")
                VALUES (${`fb_${randomUUID()}`}, ${target.id}, ${post.remoteId}, ${post.message}, ${post.permalink}, ${post.statusType}, ${post.pictureUrl}, ${post.createdTime}, ${JSON.stringify(post.insights)}::jsonb, ${now}, ${now}, ${at.reach3h}, ${at.reach24h})
                ON CONFLICT ("targetId", "remoteId") DO UPDATE SET "remoteMissingAt" = NULL, "reach3h" = COALESCE(external_posts."reach3h", EXCLUDED."reach3h"), "reach24h" = COALESCE(external_posts."reach24h", EXCLUDED."reach24h"), message = EXCLUDED.message, permalink = EXCLUDED.permalink, "statusType" = EXCLUDED."statusType", "pictureUrl" = EXCLUDED."pictureUrl", "createdTime" = EXCLUDED."createdTime", insights = COALESCE(external_posts.insights, '{}'::jsonb) || EXCLUDED.insights, "insightsSyncedAt" = EXCLUDED."insightsSyncedAt", "fetchedAt" = EXCLUDED."fetchedAt"`;
              persistedCount++;
            }
            // A held photo is the app's under its bare photo id (2026-12-01): when it went live, the feed webhook stored it
            // under « pageId_photoId » as another tool's post (it only matched two-part ids), and the sync then stored the
            // app's copy beside it; the stray read as an outside post (outside counts, outside hits, reach totals). Two on
            // the morning of 1 Dec at 100 posts a day. Strays of the app's posts read here go; the app's copy keeps readings.
            const appIds = new Set(own.values());
            const ownIds = history.posts.map(post => post.remoteId).filter(id => appIds.has(id));
            if (ownIds.length) {
              await tx.$executeRaw`UPDATE external_posts keep SET "reach3h" = COALESCE(keep."reach3h", twin."reach3h"), "reach24h" = COALESCE(keep."reach24h", twin."reach24h")
                FROM external_posts twin WHERE keep."targetId" = ${target.id} AND twin."targetId" = ${target.id} AND keep."remoteId" = ANY(${ownIds}::text[])
                  AND twin."remoteId" <> keep."remoteId" AND (CASE WHEN strpos(twin."remoteId", '_') > 0 THEN split_part(twin."remoteId", '_', 2) ELSE twin."remoteId" END) = (CASE WHEN strpos(keep."remoteId", '_') > 0 THEN split_part(keep."remoteId", '_', 2) ELSE keep."remoteId" END)`;
              await tx.$executeRaw`DELETE FROM external_posts twin USING external_posts keep WHERE keep."targetId" = ${target.id} AND twin."targetId" = ${target.id} AND keep."remoteId" = ANY(${ownIds}::text[])
                AND twin."remoteId" <> keep."remoteId" AND (CASE WHEN strpos(twin."remoteId", '_') > 0 THEN split_part(twin."remoteId", '_', 2) ELSE twin."remoteId" END) = (CASE WHEN strpos(keep."remoteId", '_') > 0 THEN split_part(keep."remoteId", '_', 2) ELSE keep."remoteId" END)`;
            }
            // Facebook's own time wins: a held post goes live on Facebook's schedule (on a 5-minute mark), not always the minute asked for.
            if (history.posts.length) await tx.$executeRaw`UPDATE post_targets pt SET "publishedAt" = ep."createdTime"
              FROM external_posts ep WHERE pt."targetId" = ${target.id} AND pt.status = 'published' AND ep."targetId" = pt."targetId" AND ep."remoteId" = pt."remotePostId"
                AND ep."remoteId" = ANY(${history.posts.map(post => post.remoteId)}::text[]) AND ep."createdTime" IS NOT NULL
                AND pt."publishedAt" IS DISTINCT FROM ep."createdTime" AND abs(extract(epoch FROM ep."createdTime" - COALESCE(pt."publishedAt", ep."createdTime"))) < 86400`;
            await tx.$executeRaw`INSERT INTO facebook_sync_cursors ("workspaceId", "targetId", "providerId", kind, cursor, "updatedAt") VALUES (${target.workspaceId}, ${target.id}, ${target.providerId}, 'post_history', ${JSON.stringify(history.progress)}::jsonb, ${now}) ON CONFLICT ("workspaceId", "targetId", kind) DO UPDATE SET "providerId" = EXCLUDED."providerId", cursor = EXCLUDED.cursor, "updatedAt" = EXCLUDED."updatedAt"`;
          }
          for (const { metric, period, endTime, value, numeric } of fetched.observations) {
            signal.throwIfAborted();
            await tx.pageInsight.upsert({
              where: { targetId_metric_period_endTime: { targetId: target.id, metric, period, endTime } },
              create: { id: `fb_${randomUUID()}`, targetId: target.id, metric, period, endTime, value: value === null ? Prisma.JsonNull : value as Prisma.InputJsonValue, numeric, fetchedAt: now },
              update: { value: value === null ? Prisma.JsonNull : value as Prisma.InputJsonValue, numeric, fetchedAt: now },
            });
            persistedCount++;
          }
          if (fetched.backfill) {
            // Older days just arrived: drop this Page's precomputed roll-ups and the runs that vouched for them, so
            // reads fall back to the stored days and the next roll-up run rebuilds them including the history.
            await tx.$executeRaw`DELETE FROM analytics_rollup_daily WHERE "targetId" = ${target.id}`;
            await tx.$executeRaw`DELETE FROM analytics_rollup_weekly WHERE "targetId" = ${target.id}`;
            await tx.$executeRaw`DELETE FROM analytics_rollup_runs WHERE "workspaceId" = ${target.workspaceId} AND "targetIds" @> ${JSON.stringify([target.id])}::jsonb`;
          }
          if (fetched.backfill) await tx.$executeRaw`INSERT INTO facebook_sync_cursors ("workspaceId", "targetId", "providerId", kind, cursor, "updatedAt") VALUES (${target.workspaceId}, ${target.id}, ${target.providerId}, 'page_backfill', ${JSON.stringify(fetched.backfill)}::jsonb, ${now}) ON CONFLICT ("workspaceId", "targetId", kind) DO UPDATE SET cursor = EXCLUDED.cursor, "providerId" = EXCLUDED."providerId", "updatedAt" = EXCLUDED."updatedAt"`;
          signal.throwIfAborted();
          await assertFacebookJobAccess(target.workspaceId, jobFeatures.analytics);
          if (!await currentPageBinding(target, now)) throw new OperationError('forbidden', 'Facebook job access changed before analytics persistence completed.');
          return { updated: persistedCount, skipped: 0, failed: fetched.failedMetrics };
        });
        result.updated += outcome.updated;
        result.skipped += outcome.skipped;
        result.failed += outcome.failed;
      });
    } catch (error) { if (isAccessDenied(error)) result.skipped++; else { result.failed++; await logItemFailure('pageAnalytics', target.id, error); } }
  };
  await eachInTurn(targets, scope ? SCOPED_CONCURRENCY : 1, one);
  return result;
}

type AdsAccount = { id: string; workspaceId: string; actId: string; name: string | null };

/** Current ad-account binding, or null when selection, connection or grant no longer allows the read. */
async function currentAdsBinding(account: AdsAccount, now: Date): Promise<{ token: string } | null> {
  const fresh = await prisma.adAccount.findFirst({ where: { id: account.id, workspaceId: account.workspaceId, actId: account.actId, enabled: true, socialAccount: { is: { provider: 'facebook', invalidatedAt: null } } }, select: { actId: true, socialAccount: { select: { workspaceId: true, accessToken: true, scopes: true, tokenExpiresAt: true, invalidatedAt: true } } } });
  const scopes = await configuredScopes('meta.adsReadScopes');
  if (!fresh?.socialAccount || !usable(fresh.socialAccount, account.workspaceId, currentTime(now)) || !granted(fresh.socialAccount.scopes, scopes)) return null;
  return { token: decryptSecret(fresh.socialAccount.accessToken) };
}

/** Refresh account-level Ads Insights for each enabled account in its own workspace. */
/** `scope` reads one workspace now (its « Sync now »), without moving the shared fair-batch cursor. */
export async function syncAdsAnalytics(now = new Date(), retryLimit = 0, retryBackoff?: RetryBackoff, scope?: { workspaceId: string }): Promise<JobSummary> {
  if (await runtimeConfig('platforms.facebook.enabled') !== true) return { examined: 0, updated: 0, skipped: 0, failed: 0 };
  const limit = await runtimeConfig('sync.maxItemsPerJob') as number;
  const accountWhere = { enabled: true, socialAccount: { is: { provider: 'facebook', invalidatedAt: null } } };
  const accounts = scope
    ? await prisma.adAccount.findMany({ where: { ...accountWhere, workspaceId: scope.workspaceId }, orderBy: { id: 'asc' }, take: limit, select: { id: true, workspaceId: true, actId: true, name: true } })
    : await fairBatch('ads-analytics', limit, (cursor, direction, take) => prisma.adAccount.findMany({
    where: { AND: [accountWhere, ...(cursor ? [{ id: { [direction === 'after' ? 'gt' : 'lte']: cursor } }] : [])] },
    orderBy: { id: 'asc' }, take,
    select: { id: true, workspaceId: true, actId: true, name: true },
  }));
  const result: JobSummary = { examined: accounts.length, updated: 0, skipped: 0, failed: 0 };
  const until = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const one = async (account: (typeof accounts)[number]) => {
    try {
      await admitWorkspace(account.workspaceId);
      // Provider read first, with no transaction or lock held.
      const rows = await withProviderWindow(async signal => {
        const main = await withRetries(async () => {
          await assertFacebookJobAccess(account.workspaceId, jobFeatures.ads);
          const binding = await currentAdsBinding(account, now);
          if (!binding) throw new OperationError('forbidden', 'Facebook job access is no longer available.');
          signal.throwIfAborted();
          const engine = await configuredFacebookEngine({ signal });
          const lookbackDays = await readLookbackDays('meta.adsAnalyticsLookbackDays');
          const since = new Date(until.getTime() - (lookbackDays - 1) * DAY_MS);
          const [insights, objects] = await Promise.all([
            engine.getAdInsights(binding.token, account.actId, since, until),
            configuredDiscoverFacebookAdObjects(binding.token, account.actId, account.id, now, signal),
          ]);
          return { insights, objects };
        }, retryLimit, retryBackoff);
        return main;
      });

      // One-time history (2026-11-14) in its own provider window, after the regular read: each sync reads one older
      // block until `meta.adsBackfillDays` is covered or the account has no older rows. A block cut short is retried.
      const olderAds = await withProviderWindow(async signal => {
        let backfill: PageBackfill | undefined;
        const extra: typeof rows.insights = [];
        const depthDays = Number(await runtimeConfig('meta.adsBackfillDays'));
        const saved = (await prisma.$queryRaw<Array<{ cursor: PageBackfill }>>`SELECT cursor FROM facebook_ads_backfill WHERE "adAccountId" = ${account.id} AND "workspaceId" = ${account.workspaceId}`)[0]?.cursor;
        if (depthDays > 0 && !saved?.complete) {
          const windowDays = await readLookbackDays('meta.adsAnalyticsLookbackDays');
          const limit = new Date(until.getTime() - (depthDays - 1) * DAY_MS);
          const blockEnd = saved ? new Date(saved.oldest) : new Date(until.getTime() - (windowDays - 1) * DAY_MS);
          const blockStart = new Date(Math.max(limit.getTime(), blockEnd.getTime() - BACKFILL_BLOCK_DAYS * DAY_MS));
          if (blockStart.getTime() >= blockEnd.getTime()) backfill = { oldest: blockEnd.toISOString(), complete: true };
          else {
            const binding = await currentAdsBinding(account, now);
            if (binding) {
              signal.throwIfAborted();
              const engine = await configuredFacebookEngine({ signal });
              // The block ends the day before the newer window starts, so no day is read twice.
              const older = await engine.getAdInsights(binding.token, account.actId, blockStart, new Date(blockEnd.getTime() - DAY_MS));
              extra.push(...older);
              backfill = { oldest: blockStart.toISOString(), complete: blockStart.getTime() <= limit.getTime() || older.length === 0 };
            }
          }
        }
        return { extra, backfill };
      }).catch(async error => {
        if (jobAbortSignal()?.aborted) throw error;
        if (!(error instanceof Error && error.name === 'AbortError')) await logItemFailure('adsBackfill', account.id, error);
        return null;
      });
      if (olderAds?.extra.length) rows.insights.push(...olderAds.extra);
      const adsBackfill = olderAds?.backfill;
      await withWorkspaceOperation(account.workspaceId, async () => {
        const outcome = await withSelectedResourceOperation(account.workspaceId, { kind: 'adAccount', id: account.id }, async (tx, signal) => {
          let persistedCount = 0;
          await assertFacebookJobAccess(account.workspaceId, jobFeatures.ads);
          if (!await currentAdsBinding(account, now)) return { updated: 0, skipped: 1 };
          for (const item of rows.objects) {
            signal.throwIfAborted();
            await saveAdObject(tx, item);
            persistedCount++;
          }
          for (const row of rows.insights) {
            signal.throwIfAborted();
            const date = validDate(row.date_start);
            if (!date) continue;
            const level = row.report_level === 'campaign' || row.report_level === 'adset' || row.report_level === 'ad' ? row.report_level : 'account';
            // Account rows always key on the stored act_ id: Graph's account_id has no prefix, and keying on it
            // stored the same day twice when the requested fields changed.
            const objectId = level === 'account' ? account.actId : typeof row[`${level}_id`] === 'string' ? row[`${level}_id`] as string : account.actId;
            if (level !== 'account' && objectId === account.actId) throw new Error('Ads hierarchy identity missing.');
            const objectName = typeof row[`${level}_name`] === 'string' ? row[`${level}_name`] as string : account.name;
            const spend = finite(row.spend) ?? 0;
            const impressions = Math.max(0, Math.trunc(finite(row.impressions) ?? 0));
            const clicks = Math.max(0, Math.trunc(finite(row.clicks) ?? 0));
            const reach = Math.max(0, Math.trunc(finite(row.reach) ?? 0));
            const cpc = finite(row.cpc); const cpm = finite(row.cpm); const cpp = finite(row.cpp); const ctr = finite(row.ctr); const frequency = finite(row.frequency);
            await tx.adInsight.upsert({
              where: { adAccountId_level_objectId_date: { adAccountId: account.id, level, objectId, date } },
              create: { id: `fb_${randomUUID()}`, adAccountId: account.id, level, objectId, objectName, date, spend, impressions, clicks, reach, cpc, cpm, cpp, ctr, frequency, actions: row.actions === undefined ? undefined : row.actions as Prisma.InputJsonValue, fields: row as unknown as Prisma.InputJsonValue, fetchedAt: now },
              update: { objectName, spend, impressions, clicks, reach, cpc, cpm, cpp, ctr, frequency, actions: row.actions === undefined ? undefined : row.actions as Prisma.InputJsonValue, fields: row as unknown as Prisma.InputJsonValue, fetchedAt: now },
            });
            persistedCount++;
          }
          signal.throwIfAborted();
          await tx.adAccount.updateMany({ where: { id: account.id, workspaceId: account.workspaceId, actId: account.actId, enabled: true }, data: { lastSyncedAt: now } });
          if (adsBackfill) await tx.$executeRaw`INSERT INTO facebook_ads_backfill ("adAccountId", "workspaceId", cursor, "updatedAt") VALUES (${account.id}, ${account.workspaceId}, ${JSON.stringify(adsBackfill)}::jsonb, ${now}) ON CONFLICT ("adAccountId") DO UPDATE SET cursor = EXCLUDED.cursor, "updatedAt" = EXCLUDED."updatedAt"`;
          signal.throwIfAborted();
          await assertFacebookJobAccess(account.workspaceId, jobFeatures.ads);
          if (!await currentAdsBinding(account, now)) throw new OperationError('forbidden', 'Facebook job access changed before Ads persistence completed.');
          return { updated: persistedCount, skipped: 0 };
        });
        result.updated += outcome.updated;
        result.skipped += outcome.skipped;
      });
    } catch (error) { if (isAccessDenied(error)) result.skipped++; else { result.failed++; await logItemFailure('adsAnalytics', account.id, error); } }
  };
  await eachInTurn(accounts, scope ? SCOPED_CONCURRENCY : 1, one);
  return result;
}

/**
 * How old the posts are that this inbox run reads comments for: 3 days on every run, 14 days on the runs starting in the
 * first two minutes of each ten, 60 days on the run starting in the first two minutes of each hour (the sync runs every 2
 * minutes), so recent posts are fresh and late comments on older ones still arrive.
 */
export function inboxPostDays(now: Date): number {
  const minute = now.getUTCMinutes();
  return minute < 2 ? 60 : minute % 10 < 2 ? 14 : 3;
}

/** Operator log line for a failed sync item: target id and redacted reason, never credentials. */
async function logItemFailure(job: string, targetId: string, error: unknown) {
  const max = await runtimeConfig('logging.errorDetailMaxCharacters').catch(() => null) as number | null;
  const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const detail = redact(reason, max ?? Number(CONFIG_BY_KEY.get('logging.errorDetailMaxCharacters')?.defaultValue));
  console.warn(`[${job}] target=${targetId} failed: ${detail}`);
  // Also visible in Root › Errors, grouped by job and message, so a failed=N summary has a cause.
  // The target id makes a per-Page problem (one expired or under-permissioned Page) findable.
  // A Page or ad account name reads better than an internal id; the id stays so the row can be found.
  const name = await prisma.target.findUnique({ where: { id: targetId }, select: { name: true } }).then(row => row?.name ?? null)
    .then(found => found ?? prisma.adAccount.findUnique({ where: { id: targetId }, select: { name: true } }).then(row => row?.name ?? null)).catch(() => null);
  await recordError({ source: 'worker', error: new Error(`${detail ?? reason} [${name ? `${name} · ` : ''}${targetId}]`), location: `facebook.${job}` });
}

type InboxFetch = {
  conversations: Awaited<ReturnType<Awaited<ReturnType<typeof configuredFacebookEngine>>['listInbox']>>;
  commentBatches: Array<{ postTargetId: string; comments: FacebookComments }>;
  postRemoteIds: Map<string, string | null>;
  /** Re-reads binding, scopes and access; call inside the write transaction. */
  recheck: (signal: AbortSignal) => Promise<unknown>;
};

/** Read one Page's inbox from Facebook with no transaction or lock held. */
async function fetchInboxTarget(target: { id: string; workspaceId: string; providerId: string }, now: Date, limit: number, bounds: Awaited<ReturnType<typeof inboxSyncBounds>>, retryLimit: number, retryBackoff?: RetryBackoff): Promise<InboxFetch> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), await runtimeConfig('sync.resourceOperationTimeoutMs') as number);
  const jobSignal = jobAbortSignal();
  const onJobAbort = () => controller.abort();
  jobSignal?.addEventListener('abort', onJobAbort, { once: true });
  if (jobSignal?.aborted) controller.abort();
  const signal = controller.signal;
  const freshTarget = async (guard: AbortSignal = signal) => {
    guard.throwIfAborted();
    await assertFacebookJobAccess(target.workspaceId, jobFeatures.inbox);
    const fresh = await prisma.target.findFirst({ where: { id: target.id, workspaceId: target.workspaceId, providerId: target.providerId, type: 'page', enabled: true, socialAccount: { is: { provider: 'facebook', invalidatedAt: null } } }, select: { providerId: true, accessToken: true, socialAccount: { select: { workspaceId: true, accessToken: true, scopes: true, tokenExpiresAt: true, invalidatedAt: true } } } });
    const scopes = ((await runtimeConfig('meta.inboxReadScopes')) as string[]).map(scope => scope.trim()).filter(Boolean);
    if (!fresh?.socialAccount || !usable(fresh.socialAccount, target.workspaceId, currentTime(now)) || !granted(fresh.socialAccount.scopes, scopes) || !fresh.accessToken && !fresh.socialAccount.accessToken) throw new OperationError('forbidden', 'Facebook job access is no longer available.');
    return { providerId: fresh.providerId, token: decryptSecret(fresh.accessToken ?? fresh.socialAccount.accessToken) };
  };
  try {
    const conversations = await withRetries(async () => { const binding = await freshTarget(); const engine = await configuredFacebookEngine({ signal }); return engine.listInbox(binding.token, binding.providerId, bounds); }, retryLimit, retryBackoff);
    // How far back depends on the run (2026-11-22 audit, inboxPostDays): every published post was read every 2 minutes and a
    // run took 7.5 minutes for 12 Pages, so the job was never fresh; most comments come in a post's first days.
    const posts = await prisma.postTarget.findMany({ where: { targetId: target.id, status: 'published', remotePostId: { not: null }, remoteMissingAt: null, publishedAt: { gte: new Date(now.getTime() - inboxPostDays(now) * DAY_MS) }, post: { workspaceId: target.workspaceId } }, orderBy: [{ publishedAt: 'desc' }, { id: 'asc' }], take: limit, select: { id: true, remotePostId: true } });
    const commentBatches: InboxFetch['commentBatches'] = [];
    for (const post of posts) {
      if (jobStopRequested()) break;
      if (!post.remotePostId) continue;
      try {
        commentBatches.push({ postTargetId: post.id, comments: await withRetries(async () => { const binding = await freshTarget(); const engine = await configuredFacebookEngine({ signal }); return engine.listComments(binding.token, post.remotePostId!, bounds); }, retryLimit, retryBackoff) });
      } catch (error) {
        // A post deleted on Facebook (code 100/33) is skipped, its stored comments untouched, so the Page's other posts
        // still sync (2026-11-19: one deleted post had failed a Page's whole inbox every two minutes since 17 Nov).
        // It is recorded as missing (2026-11-21, ./remote-missing.ts), so it is not asked for again.
        if (isMissingPostError(error)) { await markPostMissing(target.id, post.remotePostId).catch(() => 0); continue; }
        throw error;
      }
    }
    return { conversations, commentBatches, postRemoteIds: new Map(posts.map(post => [post.id, post.remotePostId])), recheck: freshTarget };
  } finally {
    clearTimeout(timer);
    jobSignal?.removeEventListener('abort', onJobAbort);
  }
}

/** Sync conversations/messages and post comments through the Facebook platform engine. */
export async function syncInbox(now = new Date(), retryLimit = 0, retryBackoff?: RetryBackoff): Promise<JobSummary> {
  if (await runtimeConfig('platforms.facebook.enabled') !== true) return { examined: 0, updated: 0, skipped: 0, failed: 0 };
  const limit = await runtimeConfig('sync.maxItemsPerJob') as number;
  const bounds = await inboxSyncBounds();
  const targetWhere = { type: 'page' as const, enabled: true, socialAccount: { is: { provider: 'facebook', invalidatedAt: null } } };
  const targets = await fairBatch('inbox', limit, (cursor, direction, take) => prisma.target.findMany({
    where: { AND: [targetWhere, ...(cursor ? [{ id: { [direction === 'after' ? 'gt' : 'lte']: cursor } }] : [])] },
    orderBy: { id: 'asc' }, take,
    select: { id: true, workspaceId: true, providerId: true },
  }));
  const result: JobSummary = { examined: targets.length, updated: 0, skipped: 0, failed: 0 };
  for (const target of targets) {
    if (jobStopRequested()) break;
    try {
      let targetUpdated = 0;
      // Provider reads run with no transaction or lock open; only the short
      // write phase below holds the workspace guard and selected-resource lock.
      // Short admission check so a suspended or purging workspace triggers no provider traffic.
      await withWorkspaceOperation(target.workspaceId, async () => undefined);
      const fetched = await fetchInboxTarget(target, now, limit, bounds, retryLimit, retryBackoff);
      await withWorkspaceOperation(target.workspaceId, async () => {
        await withSelectedResourceOperation(target.workspaceId, { kind: 'target', id: target.id }, async (tx, signal) => {
          await lockInboxChannel(tx, target.workspaceId, target.id);
          await fetched.recheck(signal);
          const latestPosts = await prisma.postTarget.findMany({ where: { id: { in: fetched.commentBatches.map(batch => batch.postTargetId) }, targetId: target.id, status: 'published', remotePostId: { not: null }, post: { workspaceId: target.workspaceId } }, select: { id: true, remotePostId: true } });
          const latestById = new Map(latestPosts.map(post => [post.id, post.remotePostId]));
          const currentCommentBatches = fetched.commentBatches.filter(batch => latestById.get(batch.postTargetId) === fetched.postRemoteIds.get(batch.postTargetId));
          for (const conversation of fetched.conversations) {
            signal.throwIfAborted();
            const stored = await tx.conversation.upsert({
              where: { targetId_remoteId: { targetId: target.id, remoteId: conversation.id } },
              create: { id: `fb_${randomUUID()}`, targetId: target.id, remoteId: conversation.id, snippet: conversation.snippet, unreadCount: conversation.unreadCount, messageCount: conversation.messageCount, updatedTime: conversation.updatedAt, fetchedAt: now },
              update: { snippet: conversation.snippet, unreadCount: conversation.unreadCount, messageCount: conversation.messageCount, updatedTime: conversation.updatedAt, fetchedAt: now },
              select: { id: true },
            });
            if ('metadata' in conversation) await storeInboxMetadata(tx, { workspaceId: target.workspaceId, targetId: target.id }, 'conversation', stored.id, (conversation as { metadata?: unknown }).metadata);
            for (const message of conversation.messages) {
              const storedMessage = await tx.conversationMessage.upsert({
                where: { conversationId_remoteId: { conversationId: stored.id, remoteId: message.id } },
                create: { id: `fb_${randomUUID()}`, conversationId: stored.id, remoteId: message.id, fromName: message.fromName, fromId: message.fromId, message: message.text, createdTime: message.createdAt },
                update: { fromName: message.fromName, fromId: message.fromId, message: message.text, createdTime: message.createdAt },
              });
              if ('metadata' in message) await storeInboxMetadata(tx, { workspaceId: target.workspaceId, targetId: target.id }, 'message', storedMessage.id, (message as { metadata?: unknown }).metadata);
              targetUpdated++;
            }
            targetUpdated++;
          }
          for (const batch of currentCommentBatches) for (const comment of orderInboxCommentBatch(batch.comments)) {
            signal.throwIfAborted();
            if (await inboxCommentSuppressed(tx, target.workspaceId, target.id, comment.id, comment.parentId)) continue;
            const storedComment = await tx.postComment.upsert({
              where: { postTargetId_remoteId: { postTargetId: batch.postTargetId, remoteId: comment.id } },
              create: { id: `fb_${randomUUID()}`, postTargetId: batch.postTargetId, remoteId: comment.id, parentRemoteId: comment.parentId, message: comment.message, fromName: comment.fromName, fromId: comment.fromId, likeCount: comment.likeCount, replyCount: comment.replyCount, isHidden: comment.isHidden, createdTime: comment.createdAt, fetchedAt: now },
              update: { parentRemoteId: comment.parentId, message: comment.message, fromName: comment.fromName, fromId: comment.fromId, likeCount: comment.likeCount, replyCount: comment.replyCount, isHidden: comment.isHidden, fetchedAt: now },
            });
            if ('metadata' in comment) await storeInboxMetadata(tx, { workspaceId: target.workspaceId, targetId: target.id }, 'comment', storedComment.id, (comment as { metadata?: unknown }).metadata);
            targetUpdated++;
          }
          await fetched.recheck(signal);
          signal.throwIfAborted();
        });
      });
      result.updated += targetUpdated;
    } catch (error) {
      if (isAccessDenied(error)) result.skipped++;
      else { result.failed++; await logItemFailure('inbox', target.id, error); }
    }
  }
  // Bounded retention sweep for the webhook delivery log; never fails the sync.
  try { await purgeExpiredWebhookDeliveries(now); } catch (error) { await logItemFailure('webhookDeliveries', 'retention', error); }
  return result;
}
