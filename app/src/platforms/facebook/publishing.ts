import { createHash } from 'node:crypto';
import { FACEBOOK_FEED_FORMAT_LABEL } from './module';
import type { FacebookConfig } from './config';
import { validateFacebookConfig } from './config';
import { PlatformApiError } from '../errors';
import { facebookAppSecretProof, graphObjectUrl, isFacebookDefiniteRejection, isFacebookRetryable } from './protocol';
import { FACEBOOK_RATINGS_FIELDS, mapFacebookReview, ratingsReadVersion } from './reviews';
import type { InboxMetadata, RemoteRescheduleRequest, AdCampaignCreateRequest,AdMutationRequest, AdObjectReadRequest, AdObjectSnapshot, FirstCommentRequest, InboxReview, OAuthExchangeRequest, OAuthStartRequest, PlatformAdapter, PublishRequest, PublishResult, PublishingFormatPreview, PublishingMediaSupport, RemoteStatus } from '../types';
import type { FacebookMediaJournal, FacebookMediaJournalFactory } from './media-journal-port';

export type FacebookFetch = typeof fetch;

export class FacebookApiError extends PlatformApiError {
  constructor(message: string, readonly status: number, readonly code?: number, readonly subcode?: number, readonly transient = false) {
    super(message, isFacebookRetryable(status, code, transient));
    this.name = 'FacebookApiError';
  }
}

/** A multi-photo operation may have created remote media or a post, so its
 * outcome cannot release the publication claim for automatic retry.
 */
export class FacebookMediaRecoveryError extends FacebookApiError {
  constructor() {
    super('Facebook multi-photo publishing needs recovery.', 0);
    this.name = 'FacebookMediaRecoveryError';
  }
}

/** First Graph API version with the Page post AI-generated self-disclosure (Meta changelog v27.0, 4 Nov 2026). */
export const AI_DISCLOSURE_GRAPH_VERSION = 'v27.0';
export interface FacebookPage { id: string; name: string; category: string | null; accessToken: string }
/** `profileUrl` is the profile's own link, only when the connection was granted user_link; Facebook shares no usernames. */
export interface FacebookCurrentUser { id: string; name: string; pictureUrl: string | null; profileUrl: string | null }
export interface FacebookGrantedPermission { permission: string; status: 'granted' | 'declined' | string }
export interface FacebookTokenExchangeInput { accessToken: string; appId: string; appSecret: string }
/** expiresAt is null when Meta omits expires_in (non-expiring Facebook Login for Business tokens). */
export interface FacebookLongLivedToken { accessToken: string; expiresAt: Date | null }
export interface FacebookAdAccount { id: string; name: string; currency: string | null; status: number | null }
export type FacebookMedia = { kind: 'image' | 'video'; url: string; altText?: string; localFile?: { bytes: Uint8Array; mimeType: string; fileName: string } };
export interface FacebookPublishInput {
  targetId: string; accessToken: string; text?: string; link?: string | null; operationId?: string;
  media?: readonly FacebookMedia[];
  /** Whole unix seconds: Facebook holds the post (`published=false` + `scheduled_publish_time`) until then. */
  scheduledUnix?: number;
}
export interface FacebookPublished { remoteId: string; url: string | null }
export interface FacebookPageInsightObservation { metric: string; period: string; endTime: Date; value: unknown; numeric: number | null }
export type FacebookPageInsightObservations = FacebookPageInsightObservation[] & { failedMetrics?: Array<{ metric: string; message: string }> };
export interface FacebookInboxMessage { id: string; text: string | null; createdAt: Date; fromName: string | null; fromId: string | null }
export interface FacebookConversation { id: string; snippet: string | null; updatedAt: Date; unreadCount: number; messageCount: number; messages: FacebookInboxMessage[] }
export interface FacebookComment { id: string; message: string; fromName: string | null; fromId: string | null; createdAt: Date; parentId: string | null; likeCount: number; replyCount: number; isHidden: boolean; metadata?: InboxMetadata }
/** Root-owned read bounds for Inbox discovery; absent values keep the strict single-listing behaviour. */
export interface FacebookInboxBounds { conversationPages?: number; messagePages?: number; replyExpansions?: number }
/** `incomplete` is set when a bound stopped discovery early or an expansion read failed. */
export type FacebookDiscovered<T> = T[] & { incomplete?: boolean };
const COMMENT_FIELDS = 'id,message,from{id,name},created_time,parent{id},like_count,comment_count,is_hidden,attachment,permalink_url';
/** A photo, sticker, GIF or link in a comment, and the comment's own Facebook link; an explicit empty list means no attachment. */
function commentMetadata(item: JsonObject): InboxMetadata {
  const attachment = object(item.attachment); const image = object(object(attachment.media).image);
  const url = typeof image.src === 'string' ? image.src : typeof attachment.url === 'string' ? attachment.url : null;
  const type = typeof attachment.type === 'string' ? attachment.type : null;
  return { attachments: type || url ? [{ type, url }] : [], permalink: typeof item.permalink_url === 'string' ? item.permalink_url : null };
}
function mapComments(raw: readonly JsonObject[]): FacebookComment[] {
  return raw.flatMap(item => {
    const from = object(item.from); const parent = object(item.parent); const createdAt = date(item.created_time);
    if (typeof item.id !== 'string' || typeof item.message !== 'string' || !createdAt) return [];
    return [{ id: item.id, message: item.message, fromName: typeof from.name === 'string' ? from.name : null, fromId: typeof from.id === 'string' ? from.id : null,
      createdAt, parentId: typeof parent.id === 'string' ? parent.id : null, likeCount: typeof item.like_count === 'number' ? item.like_count : 0,
      replyCount: typeof item.comment_count === 'number' ? item.comment_count : 0, isHidden: item.is_hidden === true, metadata: commentMetadata(item) }];
  });
}
export interface FacebookEngine {
  getAuthorizationUrl(input: OAuthStartRequest): string;
  exchangeCode(input: OAuthExchangeRequest): Promise<{ accessToken: string; expiresAt: Date | null }>;
  exchangeForLongLivedToken(input: FacebookTokenExchangeInput): Promise<FacebookLongLivedToken>;
  getCurrentUser(accessToken: string): Promise<FacebookCurrentUser>;
  getGrantedPermissions(accessToken: string): Promise<string[]>;
  discoverPages(accessToken: string): Promise<FacebookPage[]>;
  discoverAdAccounts(accessToken: string): Promise<FacebookAdAccount[]>;
  /** Subscribe this app to a Page's webhooks (needs pages_manage_metadata on the Page's token). */
  subscribePageWebhooks(page: Pick<FacebookPage, 'id' | 'accessToken'>, fields: readonly string[]): Promise<void>;
  publish(input: FacebookPublishInput): Promise<FacebookPublished>;
  getStatus(accessToken: string, remoteId: string, context: { targetId: string; contentKind?: 'text' | 'image' | 'video'; nativeFormat?: 'video' | 'reel' | 'story_photo' | 'story_video' }): Promise<RemoteStatus>;
  deletePost(accessToken: string, remoteId: string): Promise<void>;
  /** Move a post Facebook is holding (`is_published=false`) to a new publish instant. Reads first; never writes a live post. */
  rescheduleScheduledPost(accessToken: string, remoteId: string, scheduledUnix: number): Promise<void>;
  getPhotoCleanupState(accessToken: string, remoteId: string): Promise<{ id: unknown; page_story_id?: unknown; can_delete: unknown }>;
  deletePhoto(accessToken: string, remoteId: string, onDispatch?: () => void, onConfirmed?: () => void): Promise<void>;
  listInbox(accessToken: string, pageId: string, bounds?: FacebookInboxBounds): Promise<FacebookDiscovered<FacebookConversation>>;
  listComments(accessToken: string, postId: string, bounds?: FacebookInboxBounds): Promise<FacebookDiscovered<FacebookComment>>;
  /** Marks a published Page post as AI-generated (« AI info »), through Graph API v27.0's `is_ai_generated`, which Meta accepts only when editing an existing post (2026-11-19). */
  discloseAiGenerated?(accessToken: string, postId: string): Promise<void>;
  /** Empty when Meta no longer serves Page ratings on any version. */
  listReviews(accessToken: string, pageId: string): Promise<InboxReview[]>;
  getPageAnalytics(accessToken: string, pageId: string, since?: Date, until?: Date): Promise<Record<string, number | null>>;
  getPageInsightObservations(accessToken: string, pageId: string, since?: Date, until?: Date): Promise<FacebookPageInsightObservations>;
  getAdInsights(accessToken: string, accountId: string, since: Date, until: Date): Promise<Array<Record<string, unknown>>>;
  readAdObject(input: AdObjectReadRequest): Promise<AdObjectSnapshot>;
  updateAd(input: AdMutationRequest): Promise<void>;
  createCampaign(input: AdCampaignCreateRequest): Promise<{ remoteId: string }>;
  /** Messenger Send API reply from the Page to a visitor (their page-scoped id), inside Meta's 24-hour window. */
  replyToConversation(accessToken: string, pageId: string, recipientId: string, text: string): Promise<string>;
  replyToComment(accessToken: string, commentId: string, text: string): Promise<string>;
  /** Messenger "private reply" to a comment's author (one per comment, within Meta's window). */
  privateReplyToComment(accessToken: string, pageId: string, commentId: string, text: string): Promise<string>;
  moderateComment(accessToken: string, commentId: string, hidden: boolean): Promise<void>;
  deleteComment(accessToken: string, commentId: string): Promise<void>;
}

/** Legacy stored feed identity, isolated at the Facebook compatibility boundary. */
const FACEBOOK_FEED_FORMAT_ID = 'post';
const FACEBOOK_PUBLISHING_MEDIA: PublishingMediaSupport = {
  kinds: ['image', 'video'], maxImages: null, maxVideos: 1,
  mixedKinds: false, linkWithMedia: false, imageAltText: true,
};

type JsonObject = Record<string, unknown>;
function object(value: unknown): JsonObject { return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {}; }
function providerId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  const id = value.trim();
  return id.length > 0 && id.length <= 2048 ? id : null;
}
function date(value: unknown): Date | null { if (typeof value !== 'string') return null; const d = new Date(value); return Number.isNaN(d.getTime()) ? null : d; }
const AD_OBJECT_FIELDS = 'id,name,account_id,configured_status,effective_status';
function normalizeAdAccountId(value: string): string { return value.replace(/^act_/, ''); }
function graphError(payload: unknown, status: number): FacebookApiError {
  const err = object(object(payload).error);
  return new FacebookApiError(typeof err.message === 'string' ? err.message : `Facebook answered ${status}.`, status,
    typeof err.code === 'number' ? err.code : undefined, typeof err.error_subcode === 'number' ? err.error_subcode : undefined,
    err.is_transient === true);
}

/** Create a bounded Graph client. Tokens are sent in form/query parameters and never logged. */
export function createFacebookEngine(rawConfig: FacebookConfig, fetchImpl: FacebookFetch = fetch,
  operationSignalOrJournalFactory?: AbortSignal | FacebookMediaJournalFactory,
  suppliedJournalFactory?: FacebookMediaJournalFactory): FacebookEngine {
  const operationSignal = typeof operationSignalOrJournalFactory === 'function' ? undefined : operationSignalOrJournalFactory;
  const mediaJournalFactory = typeof operationSignalOrJournalFactory === 'function' ? operationSignalOrJournalFactory : suppliedJournalFactory;
  const config = validateFacebookConfig(rawConfig);
  const assertOperationActive = () => {
    if (operationSignal?.aborted) throw new FacebookApiError('Facebook operation was cancelled.', 0);
  };
  const requestSignal = () => AbortSignal.any([
    ...(operationSignal ? [operationSignal] : []),
    AbortSignal.timeout(config.requestTimeoutMs),
  ]);
  const proofFor = (token: string): string | undefined => {
    if (!config.appSecretProofEnabled) return undefined;
    if (!config.appSecret) throw new FacebookApiError('Facebook app secret is required for signed Graph requests.', 0);
    return facebookAppSecretProof(token, config.appSecret);
  };
  async function request<T = unknown>(path: string, options: { method?: string; token: string; params?: Record<string, string | number | undefined>; body?: Record<string, string | undefined>; file?: { bytes: Uint8Array; mimeType: string; fileName: string }; onDispatch?: () => void; onSuccess?: (payload: T) => Promise<void> | void; version?: string } ): Promise<T> {
    assertOperationActive();
    const url = graphObjectUrl(options.version ? { ...config, graphVersion: options.version } : config, path);
    if (options.method !== 'POST') {
      for (const [key, value] of Object.entries(options.params ?? {})) if (value !== undefined) url.searchParams.set(key, String(value));
      url.searchParams.set('access_token', options.token);
      const proof = proofFor(options.token);
      if (proof) url.searchParams.set('appsecret_proof', proof);
      else url.searchParams.delete('appsecret_proof');
    }
    const form = options.method === 'POST' && options.file ? new FormData() : undefined;
    if (form) {
      for (const [key, value] of Object.entries(options.body ?? {})) if (value !== undefined) form.set(key, value);
      form.set('access_token', options.token);
      const proof = proofFor(options.token);
      if (proof) form.set('appsecret_proof', proof);
      else form.delete('appsecret_proof');
      const { bytes, mimeType, fileName } = options.file!;
      form.set('source', new Blob([bytes], { type: mimeType }), fileName);
    }
    const body = options.method === 'POST' ? form ?? new URLSearchParams() : undefined;
    if (body instanceof URLSearchParams) {
      for (const [key, value] of Object.entries(options.body ?? {})) if (value !== undefined) body.set(key, value);
      body.set('access_token', options.token);
      const proof = proofFor(options.token);
      if (proof) body.set('appsecret_proof', proof);
      else body.delete('appsecret_proof');
    }
    const headers = body instanceof URLSearchParams ? { 'content-type': 'application/x-www-form-urlencoded' } : undefined;
    const signal = requestSignal();
    if (signal.aborted) throw new FacebookApiError('Facebook operation was cancelled.', 0);
    let response: Response;
    try {
      options.onDispatch?.();
      response = await fetchImpl(url, { method: options.method ?? 'GET', headers,
        body, redirect: 'error', signal });
    } catch (error) {
      if (operationSignal?.aborted) throw new FacebookApiError('Facebook operation was cancelled.', 0);
      if (signal.aborted) throw new FacebookApiError('Facebook request timed out.', 0);
      throw new FacebookApiError(error instanceof Error ? error.message : 'Facebook request failed.', 0);
    }
    if (!options.onSuccess) assertOperationActive();
    const payload: unknown = await response.json().catch(() => null);
    if (!options.onSuccess) assertOperationActive();
    if (!response.ok || object(payload).error) throw graphError(payload, response.status);
    if (options.onSuccess) await options.onSuccess(payload as T);
    assertOperationActive();
    return payload as T;
  }

  async function pages<T>(first: string, token: string): Promise<T[]> {
    return (await pagesCore<T>(first, token, config.maxPages, true)).items;
  }
  /** Reads at most `limit` Graph pages. `strict` throws when more remain; otherwise it stops and reports `truncated`. */
  async function pagesCore<T>(first: string, token: string, limit: number, strict: boolean, collectionPath?: string): Promise<{ items: T[]; truncated: boolean }> {
    const results: T[] = []; let next: string | undefined = first; const seen = new Set<string>(); let truncated = false;
    const pageLimit = Math.min(limit, config.maxPages);
    for (let page = 0; page < pageLimit && next; page++) {
      assertOperationActive();
      const nextUrl = new URL(next);
      const configuredBase = new URL(config.graphBaseUrl);
      if (nextUrl.origin !== configuredBase.origin || nextUrl.username || nextUrl.password || nextUrl.hash || !nextUrl.pathname.startsWith(`/${config.graphVersion}/`)) {
        throw new FacebookApiError('Facebook returned a pagination URL outside the configured Graph endpoint.', 0);
      }
      if (collectionPath !== undefined && nextUrl.pathname !== collectionPath) {
        throw new FacebookApiError('Facebook pagination changed the requested resource collection.', 0);
      }
      nextUrl.searchParams.delete('access_token');
      nextUrl.searchParams.delete('appsecret_proof');
      nextUrl.searchParams.set('access_token', token);
      const proof = proofFor(token);
      if (proof) nextUrl.searchParams.set('appsecret_proof', proof);
      const signal = requestSignal();
      const response = await fetchImpl(nextUrl, { redirect: 'error', signal }).catch((error: unknown) => {
        if (operationSignal?.aborted) throw new FacebookApiError('Facebook operation was cancelled.', 0);
        if (signal.aborted) throw new FacebookApiError('Facebook request timed out.', 0);
        throw new FacebookApiError(error instanceof Error ? error.message : 'Facebook request failed.', 0);
      });
      assertOperationActive();
      const payload: unknown = await response.json().catch(() => null);
      assertOperationActive();
      if (!response.ok || object(payload).error) throw graphError(payload, response.status);
      const data = object(payload).data;
      if (!Array.isArray(data)) throw new FacebookApiError('Facebook returned an invalid paginated response.', response.status);
      results.push(...data as T[]);
      const paging = object(object(payload).paging);
      const link = typeof paging.next === 'string' ? paging.next : undefined;
      if (!link) { next = undefined; break; }
      if (seen.has(link)) throw new FacebookApiError('Facebook pagination returned a repeated next URL.', 0);
      seen.add(link); next = link;
      if (page === pageLimit - 1) {
        if (strict) throw new FacebookApiError('Facebook pagination exceeded the configured page limit.', 0);
        truncated = true;
      }
    }
    return { items: results, truncated };
  }
  function collectionUrl(path: string, token: string, fields: string): string {
    const url = graphObjectUrl(config, path); url.searchParams.set('access_token', token); url.searchParams.set('fields', fields); url.searchParams.set('limit', String(config.pageSize)); return url.toString();
  }
  async function pageInsightRows(token: string, pageId: string, metricNames: readonly string[], since?: Date, until?: Date): Promise<JsonObject[]> {
    const url = graphObjectUrl(config, `${encodeURIComponent(pageId)}/insights`);
    url.searchParams.set('access_token', token);
    url.searchParams.set('metric', metricNames.join(','));
    url.searchParams.set('limit', String(config.pageSize));
    if (since) url.searchParams.set('since', String(Math.floor(since.getTime() / 1000)));
    if (until) url.searchParams.set('until', String(Math.floor(until.getTime() / 1000)));
    return pages<JsonObject>(url.toString(), token);
  }
  const toPage = (raw: unknown): FacebookPage | null => {
    const p = object(raw); if (typeof p.id !== 'string' || typeof p.access_token !== 'string') return null;
    return { id: p.id, name: typeof p.name === 'string' ? p.name : p.id, category: typeof p.category === 'string' ? p.category : null, accessToken: p.access_token };
  };

  return {
    getAuthorizationUrl(input) {
      const url = new URL(`${config.oauthBaseUrl.replace(/\/+$/, '')}/dialog/oauth`);
      url.searchParams.set('client_id', input.appId); url.searchParams.set('redirect_uri', input.redirectUri);
      url.searchParams.set('state', input.state); url.searchParams.set('response_type', 'code');
      // Facebook Login for Business: a configuration replaces the scope list (Meta recommends not sending both).
      if (input.configId) url.searchParams.set('config_id', input.configId);
      else url.searchParams.set('scope', input.scopes.join(','));
      return url.toString();
    },
    async exchangeCode(input) {
      const url = graphObjectUrl(config, 'oauth/access_token');
      url.searchParams.set('client_id', input.appId); url.searchParams.set('client_secret', input.appSecret);
      url.searchParams.set('redirect_uri', input.redirectUri); url.searchParams.set('code', input.code);
      let response: Response;
      try { response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(config.requestTimeoutMs) }); }
      catch (error) { throw new FacebookApiError(error instanceof Error ? `${error.message}${error.cause instanceof Error ? `: ${error.cause.message}` : ''}` : 'Facebook token exchange failed.', 0); }
      const payload: unknown = await response.json().catch(() => null); const data = object(payload);
      if (!response.ok || data.error) throw graphError(payload, response.status);
      if (typeof data.access_token !== 'string' || !data.access_token) throw new FacebookApiError('Facebook did not return an access token.', response.status);
      const expiresAt = typeof data.expires_in === 'number' ? new Date(Date.now() + data.expires_in * 1000) : null;
      return { accessToken: data.access_token, expiresAt };
    },
    async exchangeForLongLivedToken(input) {
      if (!input.accessToken || !input.appId || !input.appSecret) throw new FacebookApiError('A user token and app credentials are required.', 0);
      const url = graphObjectUrl(config, 'oauth/access_token');
      url.searchParams.set('grant_type', 'fb_exchange_token');
      url.searchParams.set('client_id', input.appId);
      url.searchParams.set('client_secret', input.appSecret);
      url.searchParams.set('fb_exchange_token', input.accessToken);
      let response: Response;
      try { response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(config.requestTimeoutMs) }); }
      catch (error) { throw new FacebookApiError(error instanceof Error ? error.message : 'Facebook token exchange failed.', 0); }
      const payload: unknown = await response.json().catch(() => null); const data = object(payload);
      if (!response.ok || data.error) throw graphError(payload, response.status);
      const expiresIn = data.expires_in;
      const validExpiry = expiresIn === undefined || (typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0);
      if (typeof data.access_token !== 'string' || !data.access_token || !validExpiry) {
        throw new FacebookApiError('Facebook returned an invalid long-lived token or expiry.', response.status);
      }
      if (typeof expiresIn !== 'number') return { accessToken: data.access_token, expiresAt: null };
      const expiresAt = new Date(Date.now() + expiresIn * 1000);
      if (!Number.isFinite(expiresAt.getTime())) throw new FacebookApiError('Facebook returned an invalid token expiry.', response.status);
      return { accessToken: data.access_token, expiresAt };
    },
    async getCurrentUser(token) {
      const raw = object(await request('me', { token, params: { fields: 'id,name,picture.type(large)' } }));
      if (typeof raw.id !== 'string' || typeof raw.name !== 'string') throw new FacebookApiError('Facebook did not return the current user identity.', 200);
      const picture = object(raw.picture);
      const pictureData = object(picture.data);
      // The link needs the user_link permission; asked separately so a connection without it still works.
      const link = await request('me', { token, params: { fields: 'link' } }).then(value => object(value).link, () => null);
      const profileUrl = typeof link === 'string' && /^https:\/\/(www\.)?facebook\.com\//.test(link) ? link : null;
      return { id: raw.id, name: raw.name, pictureUrl: typeof pictureData.url === 'string' ? pictureData.url : null, profileUrl };
    },
    async getGrantedPermissions(token) {
      const rows = await pages<FacebookGrantedPermission>(collectionUrl('me/permissions', token, 'permission,status'), token);
      return [...new Set(rows.filter(row => typeof row.permission === 'string' && row.status === 'granted').map(row => row.permission))];
    },
    async discoverPages(token) {
      const raw = await pages<JsonObject>(collectionUrl('me/accounts', token, 'id,name,category,access_token'), token);
      return raw.map(toPage).filter((p): p is FacebookPage => p !== null);
    },
    async subscribePageWebhooks(page, fields) {
      if (!/^\d{1,40}$/.test(page.id) || !fields.length) throw new FacebookApiError('Facebook received an invalid webhook subscription.', 0);
      await request(`${page.id}/subscribed_apps`, { method: 'POST', token: page.accessToken, body: { subscribed_fields: fields.join(',') } });
    },
    async discoverAdAccounts(token) {
      const raw = await pages<JsonObject>(collectionUrl('me/adaccounts', token, 'id,name,currency,account_status'), token);
      return raw.filter(x => typeof x.id === 'string').map(x => ({ id: x.id as string, name: typeof x.name === 'string' ? x.name : x.id as string,
        currency: typeof x.currency === 'string' ? x.currency : null, status: typeof x.account_status === 'number' ? x.account_status : null }));
    },
    async publish(input) {
      const media = input.media ?? [];
      if (!Array.isArray(media) || media.some(item => !item || (item.kind !== 'image' && item.kind !== 'video') || typeof item.url !== 'string' || !item.url.trim() || (item.kind === 'video' && item.localFile))) {
        throw new FacebookApiError('Facebook received an unsupported media attachment.', 0);
      }
      const images = media.filter(m => m.kind === 'image'); const videos = media.filter(m => m.kind === 'video');
      if (videos.length > 1 || (videos.length && images.length) || (media.length > 0 && input.link?.trim())) {
        throw new FacebookApiError('Facebook posts cannot combine a link with media, combine images and video, or contain multiple videos.', 0);
      }
      if (!input.text?.trim() && !input.link && media.length === 0) throw new FacebookApiError('A Facebook post needs text, a link, or media.', 0);
      for (const image of images) {
        if (!image.localFile) continue;
        const file = image.localFile;
        if (!(file.bytes instanceof Uint8Array) || file.bytes.byteLength < 1 || file.bytes.byteLength > config.maxImageUploadBytes) throw new FacebookApiError('Local image exceeds the configured Facebook upload size limit.', 0);
        if (!config.allowedImageMimeTypes.includes(file.mimeType)) throw new FacebookApiError('Local image MIME type is not allowed by Root configuration.', 0);
        const bytes = file.bytes;
        const signatureMatches = file.mimeType === 'image/jpeg' ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
          : file.mimeType === 'image/png' ? bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => bytes[i] === value)
            : file.mimeType === 'image/gif' ? String.fromCharCode(...bytes.slice(0, 6)) === 'GIF87a' || String.fromCharCode(...bytes.slice(0, 6)) === 'GIF89a'
              // WebP only reaches here when Root allows image/webp (2026-11-19, recipe photos kept as downloaded).
              : file.mimeType === 'image/webp' ? bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP' : false;
        if (!signatureMatches) throw new FacebookApiError('Local image content does not match its allowed MIME type.', 0);
        if (!/^[A-Za-z0-9._-]{1,120}$/.test(file.fileName)) throw new FacebookApiError('Local image filename is invalid.', 0);
      }
      if (input.scheduledUnix !== undefined && (!Number.isSafeInteger(input.scheduledUnix) || input.scheduledUnix <= 0)) throw new FacebookApiError('Facebook received an invalid schedule time.', 0);
      // Provider-held scheduling: Facebook keeps the unpublished object until the instant, so it publishes even if this server is down.
      const hold: Record<string, string> = input.scheduledUnix === undefined ? {} : { published: 'false', scheduled_publish_time: String(input.scheduledUnix) };
      let payload: JsonObject;
      if (videos.length) {
        payload = await request(`${encodeURIComponent(input.targetId)}/videos`, { method: 'POST', token: input.accessToken,
          body: { file_url: videos[0].url, description: input.text?.trim() || undefined, ...hold } });
      } else if (images.length === 1) {
        payload = await request(`${encodeURIComponent(input.targetId)}/photos`, { method: 'POST', token: input.accessToken,
          body: { url: images[0].localFile ? undefined : images[0].url, caption: input.text?.trim() || undefined, alt_text_custom: images[0].altText, ...hold }, file: images[0].localFile });
        if (Object.prototype.hasOwnProperty.call(payload, 'post_id') && (typeof payload.post_id !== 'string' || !payload.post_id.trim())) {
          throw new FacebookApiError('Facebook returned an invalid photo post id.', 200);
        }
        if (typeof payload.post_id === 'string' && payload.post_id.trim()) payload.id = payload.post_id;
      } else if (images.length > 1) {
        if (mediaJournalFactory && !providerId(input.operationId)) {
          throw new FacebookMediaRecoveryError();
        }
        const journal: FacebookMediaJournal | undefined = mediaJournalFactory?.(providerId(input.operationId)!, input.targetId);
        const photoIds: string[] = [];
        try {
          for (let ordinal = 0; ordinal < images.length; ordinal++) {
            const image = images[ordinal];
            const journalOrdinal = ordinal + 1;
            if (journal) await journal.beginPhoto(journalOrdinal);
            let photoId: string | null = null;
            try {
              await request<unknown>(`${encodeURIComponent(input.targetId)}/photos`, { method: 'POST', token: input.accessToken,
                body: { url: image.localFile ? undefined : image.url, published: 'false', temporary: 'true', alt_text_custom: image.altText }, file: image.localFile,
                onSuccess: async photoPayload => {
                  photoId = providerId(object(photoPayload).id);
                  if (!photoId) throw new FacebookMediaRecoveryError();
                  if (journal) await journal.recordPhoto(journalOrdinal, photoId);
                } });
            } catch (error) {
              if (error instanceof FacebookApiError && isFacebookDefiniteRejection(error.status, error.code, error.transient)) {
                if (journal) {
                  try { await journal.rejectPhoto(journalOrdinal); } catch { throw new FacebookMediaRecoveryError(); }
                }
                if (ordinal === 0) throw error;
              }
              throw new FacebookMediaRecoveryError();
            }
            if (!photoId) throw new FacebookMediaRecoveryError();
            photoIds.push(photoId);
          }
          if (journal) await journal.beginFeed(photoIds);
          const body: Record<string, string | undefined> = { message: input.text?.trim() || undefined, link: input.link || undefined, ...hold };
          photoIds.forEach((photoId, i) => { body[`attached_media[${i}]`] = JSON.stringify({ media_fbid: photoId }); });
          let feedId: string | null = null;
          try {
            payload = await request(`${encodeURIComponent(input.targetId)}/feed`, { method: 'POST', token: input.accessToken, body,
              onSuccess: async feedPayload => {
                feedId = providerId(object(feedPayload).id);
                if (!feedId) throw new FacebookMediaRecoveryError();
                if (journal) await journal.recordFeed(feedId);
              } });
          } catch (error) {
            if (journal && error instanceof FacebookApiError && isFacebookDefiniteRejection(error.status, error.code, error.transient)) {
              try { await journal.rejectFeed(); } catch { /* Preserve uncertain publication state. */ }
            }
            throw new FacebookMediaRecoveryError();
          }
          if (!feedId) throw new FacebookMediaRecoveryError();
          payload = { id: feedId };
        } catch (error) {
          if (error instanceof FacebookMediaRecoveryError) throw error;
          // A definitive rejection of the very first photo request, with its
          // rejection receipt committed, proves no earlier photo was created.
          if (error instanceof FacebookApiError && isFacebookDefiniteRejection(error.status, error.code, error.transient) && photoIds.length === 0) throw error;
          throw new FacebookMediaRecoveryError();
        }
      } else {
        payload = await request(`${encodeURIComponent(input.targetId)}/feed`, { method: 'POST', token: input.accessToken,
          body: { message: input.text?.trim() || undefined, link: input.link || undefined, ...hold } });
      }
      const id = payload.id;
      if (typeof id !== 'string' || !id) throw new FacebookApiError('Facebook did not return a post id.', 200);
      // The post's link is offered right away (« View on Facebook »); a failed read never undoes a confirmed post.
      const url = await request(encodeURIComponent(id), { token: input.accessToken, params: { fields: 'permalink_url' } })
        .then(value => { const link = object(value).permalink_url; return typeof link === 'string' && link.startsWith('https://') ? link : null; }, () => null);
      return { remoteId: id, url };
    },
    async getStatus(token, remoteId, context) {
      const targetId = context?.targetId;
      const contentKind = context?.contentKind ?? 'text';
      const unknown = (): { state: 'unknown'; publishedAt: null } => ({ state: 'unknown', publishedAt: null });
      if (typeof remoteId !== 'string' || !/^[A-Za-z0-9_:-]+$/.test(remoteId) ||
          typeof targetId !== 'string' || !/^[A-Za-z0-9_:-]+$/.test(targetId) ||
          !['text', 'image', 'video'].includes(contentKind)) return unknown();
      if (context?.nativeFormat === 'story_photo' || context?.nativeFormat === 'story_video') {
        // A Story is read from the Page's Stories edge by its final post id; not being listed is unknown, never absent.
        const { FACEBOOK_STORY_STATUS_FIELDS, mapFacebookStoryStatus } = await import('./formats/status');
        let listed: unknown;
        try { listed = await request(`${encodeURIComponent(targetId)}/stories`, { token, params: { fields: FACEBOOK_STORY_STATUS_FIELDS.join(',') } }); }
        catch (error) {
          if (error instanceof FacebookApiError && error.code === 100 && error.subcode === 33) return unknown();
          throw error;
        }
        return mapFacebookStoryStatus(remoteId, object(listed)).status === 'published'
          ? { state: 'published', remoteId, targetId, publishedAt: null } : unknown();
      }
      const video = contentKind === 'video';
      // A scheduled single photo is held as a Photo: /photos returns only its photo id, no post_id.
      // A Photo has no is_published; its page_story_id names the feed post, which carries it.
      const photo = contentKind === 'image' && !remoteId.includes('_');
      const fields = video
        ? 'id,from,status,published,created_time,scheduled_publish_time'
        : photo ? 'id,from,created_time,page_story_id'
          : 'id,from,is_published,created_time,scheduled_publish_time';
      let response: unknown;
      try { response = await request(encodeURIComponent(remoteId), { token, params: { fields } }); }
      catch (error) {
        if (error instanceof FacebookApiError && error.code === 100 && error.subcode === 33) return { ...unknown(), gone: true };
        throw error;
      }
      const raw = object(response);
      const source = raw.from;
      if (!Object.hasOwn(raw, 'id') || raw.id !== remoteId || !Object.hasOwn(raw, 'from') ||
          !source || typeof source !== 'object' || Array.isArray(source) || !Object.hasOwn(source, 'id') || object(source).id !== targetId) return unknown();
      const publishedAt = Object.hasOwn(raw, 'created_time') ? date(raw.created_time) : null;
      const scheduleSeconds = (() => {
        if (!Object.hasOwn(raw, 'scheduled_publish_time')) return null;
        const value = raw.scheduled_publish_time;
        if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
        if (typeof value === 'string' && /^\d{1,12}$/.test(value)) {
          const parsed = Number(value);
          return Number.isSafeInteger(parsed) ? parsed : null;
        }
        return null;
      })();
      const scheduledAt = scheduleSeconds !== null && scheduleSeconds * 1000 > Date.now() ? new Date(scheduleSeconds * 1000) : null;
      if (video) {
        const status = raw.status;
        if (!Object.hasOwn(raw, 'status') || !status || typeof status !== 'object' || Array.isArray(status) ||
            !Object.hasOwn(object(status), 'video_status') || !Object.hasOwn(raw, 'published')) return unknown();
        const { mapFacebookVideoStatus } = await import('./formats/status');
        const mapped = mapFacebookVideoStatus(context?.nativeFormat === 'reel' ? 'reel' : 'video', raw);
        // Video created_time is upload time, not verified publication time.
        if (mapped.status === 'published') return { state: 'published', remoteId, targetId, publishedAt: null };
        if (mapped.status === 'scheduled' && scheduledAt) return { state: 'scheduled', remoteId, targetId, publishedAt: scheduledAt };
        return unknown();
      }
      if (photo) {
        const story = raw.page_story_id;
        if (typeof story !== 'string' || !story.startsWith(`${targetId}_`) || !/^[A-Za-z0-9_:-]+$/.test(story)) return unknown();
        // A held photo already has its feed post, with is_published=false until the scheduled time; only that post says it is live.
        let storyResponse: unknown;
        try { storyResponse = await request(encodeURIComponent(story), { token, params: { fields: 'id,is_published,scheduled_publish_time,created_time' } }); }
        catch (error) {
          if (error instanceof FacebookApiError && error.code === 100 && error.subcode === 33) return unknown();
          throw error;
        }
        const post = object(storyResponse);
        if (post.id !== story || typeof post.is_published !== 'boolean') return unknown();
        const storySeconds = typeof post.scheduled_publish_time === 'number' && Number.isSafeInteger(post.scheduled_publish_time) ? post.scheduled_publish_time : null;
        // Report the feed post id once live, which comments and post insights read. The photo's created_time is when it was scheduled, not published.
        // The feed post's created_time is when Facebook actually put it live, which can be a few minutes after the time asked for.
        const live = Object.hasOwn(post, 'created_time') ? date(post.created_time) : null;
        if (post.is_published) return { state: 'published', remoteId: story, targetId, publishedAt: live && live.getTime() <= Date.now() ? live : storySeconds !== null && storySeconds * 1000 <= Date.now() ? new Date(storySeconds * 1000) : null };
        if (storySeconds !== null && storySeconds * 1000 > Date.now()) return { state: 'scheduled', remoteId, targetId, publishedAt: new Date(storySeconds * 1000) };
        return unknown();
      }
      if (!Object.hasOwn(raw, 'is_published') || typeof raw.is_published !== 'boolean') return unknown();
      if (raw.is_published === true) return { state: 'published', remoteId, targetId, publishedAt };
      if (scheduledAt) return { state: 'scheduled', remoteId, targetId, publishedAt: scheduledAt };
      return unknown();
    },
    async deletePost(token, remoteId) {
      const result = object(await request(encodeURIComponent(remoteId), { method: 'DELETE', token }));
      if (result.success !== true) throw new FacebookApiError('Facebook did not confirm post deletion.', 200);
    },
    async getPhotoCleanupState(token, remoteId) {
      return object(await request(encodeURIComponent(remoteId), { token, params: { fields: 'id,page_story_id,can_delete' } })) as { id: unknown; page_story_id?: unknown; can_delete: unknown };
    },
    async rescheduleScheduledPost(token, remoteId, scheduledUnix) {
      if (typeof remoteId !== 'string' || !/^[A-Za-z0-9_:-]{1,128}$/.test(remoteId)) throw new FacebookApiError('A Facebook post id is required to change its schedule.', 0);
      if (!Number.isSafeInteger(scheduledUnix) || scheduledUnix <= 0) throw new FacebookApiError('Facebook received an invalid schedule time.', 0);
      // A held photo is stored by its photo id; its schedule lives on the feed post it carries (page_story_id), 2026-11-16.
      let postId = remoteId;
      if (!remoteId.includes('_')) {
        const photo = object(await request(encodeURIComponent(remoteId), { token, params: { fields: 'id,page_story_id' } }));
        const story = photo.page_story_id;
        if (photo.id !== remoteId || typeof story !== 'string' || !/^[A-Za-z0-9_:-]{1,128}$/.test(story)) throw new FacebookApiError('Facebook no longer holds this post, so its schedule cannot be changed.', 400, 100);
        postId = story;
      }
      // Read first: only an object Facebook still reports as unpublished may be moved. An already-live post is never rewritten.
      const held = object(await request(encodeURIComponent(postId), { token, params: { fields: 'id,is_published,scheduled_publish_time' } }));
      if (held.id !== postId || held.is_published !== false) throw new FacebookApiError('Facebook no longer holds this post, so its schedule cannot be changed.', 400, 100);
      const result = object(await request(encodeURIComponent(postId), { method: 'POST', token, body: { scheduled_publish_time: String(scheduledUnix) } }));
      if (result.success !== true) throw new FacebookApiError('Facebook did not confirm the new schedule.', 200);
    },
    async deletePhoto(token, remoteId, onDispatch, onConfirmed) {
      await request<unknown>(encodeURIComponent(remoteId), { method: 'DELETE', token, onDispatch,
        onSuccess: result => {
          if (object(result).success !== true) throw new FacebookApiError('Facebook did not confirm photo deletion.', 200);
          onConfirmed?.();
        } });
    },
    async replyToConversation(token, pageId, recipientId, text) {
      // A conversation's own /messages edge refuses sends; Pages answer through the Send API.
      if (!/^\d{1,40}$/.test(pageId) || !/^\d{1,40}$/.test(recipientId)) throw new FacebookApiError('Facebook received an invalid Messenger recipient.', 0);
      const result = object(await request(`${pageId}/messages`, { method: 'POST', token, body: {
        recipient: JSON.stringify({ id: recipientId }), messaging_type: 'RESPONSE', message: JSON.stringify({ text }),
      } }));
      if (typeof result.message_id !== 'string') throw new FacebookApiError('Facebook did not return a reply id.', 200);
      return result.message_id;
    },
    async replyToComment(token, commentId, text) {
      const result = object(await request(`${encodeURIComponent(commentId)}/comments`, { method: 'POST', token, body: { message: text } }));
      if (typeof result.id !== 'string') throw new FacebookApiError('Facebook did not return a reply id.', 200);
      return result.id;
    },
    async privateReplyToComment(token, pageId, commentId, text) {
      const result = object(await request(`${encodeURIComponent(pageId)}/messages`, { method: 'POST', token, body: { recipient: JSON.stringify({ comment_id: commentId }), message: JSON.stringify({ text }) } }));
      if (typeof result.message_id !== 'string') throw new FacebookApiError('Facebook did not confirm the private reply.', 200);
      return result.message_id;
    },
    async moderateComment(token, commentId, hidden) {
      await request(encodeURIComponent(commentId), { method: 'POST', token, body: { is_hidden: String(hidden) } });
    },
    async deleteComment(token, commentId) {
      const result = object(await request(encodeURIComponent(commentId), { method: 'DELETE', token }));
      if (result.success !== true) throw new FacebookApiError('Facebook did not confirm comment deletion.', 200);
    },
    async listInbox(token, pageId, bounds) {
      const url = collectionUrl(`${encodeURIComponent(pageId)}/conversations`, token, 'id,snippet,updated_time,unread_count,message_count,messages.limit(20){id,message,created_time,from{id,name}}');
      let incomplete = false;
      let raw: JsonObject[];
      if (bounds?.conversationPages) { const read = await pagesCore<JsonObject>(url, token, bounds.conversationPages, false); raw = read.items; incomplete = read.truncated; }
      else raw = await pages<JsonObject>(url, token);
      const mapMessage = (m: unknown) => { const x = object(m); const createdAt = date(x.created_time); const from = object(x.from); return typeof x.id === 'string' && createdAt ? [{ id: x.id, text: typeof x.message === 'string' ? x.message : null, createdAt, fromName: typeof from.name === 'string' ? from.name : null, fromId: typeof from.id === 'string' ? from.id : null }] : []; };
      const conversations: FacebookConversation[] = [];
      for (const c of raw) {
        if (typeof c.id !== 'string') continue;
        const inline = object(c.messages);
        const data: unknown[] = Array.isArray(inline.data) ? [...inline.data] : [];
        // A conversation busier than one response page keeps its other messages behind paging.next; follow it within the Root bound.
        const next = object(inline.paging).next;
        if (bounds?.messagePages && typeof next === 'string') {
          const more = await pagesCore<unknown>(next, token, bounds.messagePages, false);
          data.push(...more.items);
          if (more.truncated) incomplete = true;
        }
        const messages = [...new Map(data.flatMap(mapMessage).map(message => [message.id, message])).values()];
        conversations.push({ id: c.id, snippet: typeof c.snippet === 'string' ? c.snippet : null, updatedAt: date(c.updated_time) ?? new Date(0),
          unreadCount: typeof c.unread_count === 'number' ? c.unread_count : 0, messageCount: typeof c.message_count === 'number' ? c.message_count : messages.length, messages });
      }
      return Object.assign(conversations, incomplete ? { incomplete } : {});
    },
    async listReviews(token, pageId) {
      const version = ratingsReadVersion(config.graphVersion);
      if (!version) return [];
      // The edge only exists on an older version, so it is read through an engine pinned to it (pagination links must stay on that version).
      if (version !== config.graphVersion) return createFacebookEngine({ ...rawConfig, graphVersion: version }, fetchImpl, operationSignalOrJournalFactory, suppliedJournalFactory).listReviews(token, pageId);
      const raw = await pages<JsonObject>(collectionUrl(`${encodeURIComponent(pageId)}/ratings`, token, FACEBOOK_RATINGS_FIELDS), token);
      return raw.flatMap(item => { const review = mapFacebookReview(item); return review ? [review] : []; });
    },
    async discloseAiGenerated(token, postId) {
      // The setting exists from v27.0 only; the rest of the app stays on its configured version.
      await request(encodeURIComponent(postId), { method: 'POST', token, body: { is_ai_generated: 'true' }, version: AI_DISCLOSURE_GRAPH_VERSION });
    },
    async listComments(token, postId, bounds) {
      // filter=stream returns replies flattened beside top-level comments (each carries parent{id}), so stored threads can nest them.
      const commentsUrl = new URL(collectionUrl(`${encodeURIComponent(postId)}/comments`, token, COMMENT_FIELDS));
      commentsUrl.searchParams.set('filter', 'stream');
      const comments = mapComments(await pages<JsonObject>(commentsUrl.toString(), token));
      const budget = bounds?.replyExpansions ?? 0;
      if (budget < 1) return comments;
      // The stream can omit replies to a reply (including a visitor answering the Page's own reply). A comment reporting more replies than were
      // listed is read through its own edge, newest first, within the Root budget; replies found there may be expanded in turn.
      const byId = new Map(comments.map(comment => [comment.id, comment]));
      let incomplete = false; let used = 0;
      const deficit = (comment: FacebookComment) => comment.replyCount - [...byId.values()].filter(other => other.parentId === comment.id).length;
      const attempted = new Set<string>();
      for (;;) {
        const candidate = [...byId.values()].filter(comment => !attempted.has(comment.id) && deficit(comment) > 0)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id))[0];
        if (!candidate) break;
        if (used >= budget) { incomplete = true; break; }
        attempted.add(candidate.id); used++;
        try {
          const edge = new URL(collectionUrl(`${encodeURIComponent(candidate.id)}/comments`, token, COMMENT_FIELDS));
          edge.searchParams.set('filter', 'stream');
          for (const reply of mapComments(await pages<JsonObject>(edge.toString(), token))) {
            if (!byId.has(reply.id)) byId.set(reply.id, { ...reply, parentId: reply.parentId ?? candidate.id });
          }
        } catch (error) {
          // Cancellation ends the whole read; any other failure leaves this thread partly discovered, never silently complete.
          if (operationSignal?.aborted) throw error;
          incomplete = true;
        }
      }
      return Object.assign([...byId.values()], incomplete ? { incomplete } : {});
    },
    async getPageAnalytics(token, pageId, since, until) {
      if (!config.pageInsightMetrics.length) return {};
      const data: JsonObject[] = []; let firstError: unknown;
      for (const metric of config.pageInsightMetrics) {
        try { data.push(...await pageInsightRows(token, pageId, [metric], since, until)); }
        catch (error) { firstError ??= error; }
      }
      if (!data.length && firstError) throw firstError;
      const metrics: Record<string, number | null> = {};
      const latest = new Map<string, number>();
      for (const item of data) {
        const x = object(item); if (typeof x.name !== 'string') continue;
        const values = Array.isArray(x.values) ? x.values : [];
        for (const entry of values) {
          const point = object(entry); const timestamp = date(point.end_time)?.getTime() ?? 0;
          if (latest.has(x.name) && timestamp <= latest.get(x.name)!) continue;
          const value = point.value;
          metrics[x.name] = typeof value === 'number' ? value : typeof value === 'string' && Number.isFinite(Number(value)) ? Number(value) : null;
          latest.set(x.name, timestamp);
        }
      }
      return metrics;
    },
    async getPageInsightObservations(token, pageId, since, until) {
      if (!config.pageInsightMetrics.length) return [];
      const data: JsonObject[] = []; const failedMetrics: Array<{ metric: string; message: string }> = [];
      for (const metric of config.pageInsightMetrics) {
        try { data.push(...await pageInsightRows(token, pageId, [metric], since, until)); }
        catch (error) { failedMetrics.push({ metric, message: error instanceof Error ? error.message : 'Facebook insight request failed.' }); }
      }
      if (!data.length && failedMetrics.length) throw new FacebookApiError(failedMetrics[0].message, 0);
      const observations: FacebookPageInsightObservations = [];
      if (failedMetrics.length) Object.defineProperty(observations, 'failedMetrics', { value: failedMetrics, enumerable: false });
      for (const item of data) {
        const metric = object(item);
        if (typeof metric.name !== 'string' || !metric.name.trim()) continue;
        const period = typeof metric.period === 'string' && metric.period.trim() ? metric.period : 'day';
        const values = Array.isArray(metric.values) ? metric.values : [];
        for (const entry of values) {
          const point = object(entry); const endTime = date(point.end_time);
          if (!endTime || !Object.hasOwn(point, 'value')) continue;
          const value = point.value;
          const numeric = typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && value.trim() && Number.isFinite(Number(value)) ? Number(value) : null;
          observations.push({ metric: metric.name, period, endTime, value, numeric });
        }
      }
      return observations;
    },
    async getAdInsights(token, accountId, since, until) {
      const params = new URLSearchParams({ access_token: token, fields: config.adInsightFields.join(','), level: 'account', time_increment: '1',
        time_range: JSON.stringify({ since: since.toISOString().slice(0, 10), until: until.toISOString().slice(0, 10) }), limit: String(config.pageSize) });
      const raw = await pages<JsonObject>(`${graphObjectUrl(config, `${encodeURIComponent(accountId)}/insights`)}?${params}`, token);
      return raw;
    },
    async readAdObject(input) {
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(input.objectId) || !/^(act_)?[A-Za-z0-9_-]{1,100}$/.test(input.accountId)) {
        throw new FacebookApiError('Invalid Facebook ad object or account id.', 0);
      }
      const raw = object(await request(encodeURIComponent(input.objectId), { token: input.credential.accessToken, params: { fields: AD_OBJECT_FIELDS } }));
      if (typeof raw.id !== 'string' || raw.id !== input.objectId || typeof raw.account_id !== 'string' ||
          normalizeAdAccountId(raw.account_id) !== normalizeAdAccountId(input.accountId)) {
        throw new FacebookApiError('Facebook returned an ad object outside the selected account.', 200);
      }
      return {
        id: raw.id,
        name: typeof raw.name === 'string' ? raw.name : null,
        accountId: raw.account_id,
        configuredStatus: typeof raw.configured_status === 'string' ? raw.configured_status : null,
        effectiveStatus: typeof raw.effective_status === 'string' ? raw.effective_status : null,
      };
    },
    async updateAd(input) {
      if (!input.status && input.dailyBudgetMinor === undefined && input.lifetimeBudgetMinor === undefined) throw new FacebookApiError('An ad update needs a status or budget change.', 0);
      if (input.dailyBudgetMinor !== undefined && input.lifetimeBudgetMinor !== undefined) throw new FacebookApiError('Choose daily or lifetime budget for one update.', 0);
      for (const budget of [input.dailyBudgetMinor, input.lifetimeBudgetMinor]) if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 1)) throw new FacebookApiError('Ad budgets must be positive whole minor currency units.', 0);
      const body: Record<string, string> = {};
      if (input.status) body.status = input.status.toUpperCase();
      if (input.dailyBudgetMinor !== undefined) body.daily_budget = String(input.dailyBudgetMinor);
      if (input.lifetimeBudgetMinor !== undefined) body.lifetime_budget = String(input.lifetimeBudgetMinor);
      await request(encodeURIComponent(input.objectId), { method: 'POST', token: input.credential.accessToken, body });
    },
    async createCampaign(input) {
      const name = input.name.trim();
      if (!name || name.length > 100) throw new FacebookApiError('Campaign name must contain 1 to 100 characters.', 0);
      const objectives = new Set(['OUTCOME_AWARENESS', 'OUTCOME_ENGAGEMENT', 'OUTCOME_LEADS', 'OUTCOME_SALES', 'OUTCOME_TRAFFIC', 'OUTCOME_APP_PROMOTION']);
      if (!objectives.has(input.objective)) throw new FacebookApiError('Choose a supported campaign objective.', 0);
      const payload = object(await request(`${encodeURIComponent(input.accountId)}/campaigns`, { method: 'POST', token: input.credential.accessToken,
        body: { name, objective: input.objective, status: 'PAUSED', special_ad_categories: '[]', is_adset_budget_sharing_enabled: 'false' } }));
      if (typeof payload.id !== 'string' || !payload.id) throw new FacebookApiError('Facebook did not return a campaign id.', 200);
      return { remoteId: payload.id };
    },
  };
}

/** Provider-owned receipt translation for the neutral publishing contract. */
/** Root-managed window in which Facebook accepts a held post. Absent means provider-held scheduling is not offered. */
export interface FacebookFeedSchedulePolicy { minLeadSeconds: number; maxLeadSeconds: number }

/** Whole unix seconds for a held post, or a definite rejection (nothing was sent) when the instant is outside the window. */
export function facebookHeldScheduleUnix(scheduledAt: Date, policy: FacebookFeedSchedulePolicy | undefined, now: Date): number {
  if (!policy) throw new FacebookApiError('Facebook-held scheduling is not available.', 400, 100);
  const time = scheduledAt instanceof Date ? scheduledAt.getTime() : NaN;
  if (!Number.isFinite(time) || !Number.isFinite(now.getTime())) throw new FacebookApiError('Choose a valid publishing date.', 400, 100);
  const lead = Math.floor((time - now.getTime()) / 1000);
  if (lead < policy.minLeadSeconds) throw new FacebookApiError('Facebook requires scheduled posts to be further ahead.', 400, 100);
  if (lead > policy.maxLeadSeconds) throw new FacebookApiError('Facebook cannot hold a post that far ahead.', 400, 100);
  return Math.floor(time / 1000);
}

export function createFacebookPublisher(config: FacebookConfig, fetchImpl: FacebookFetch = fetch, mediaJournalFactory?: FacebookMediaJournalFactory, schedule?: { policy?: FacebookFeedSchedulePolicy; now?: () => Date }) {
  return async (request: PublishRequest): Promise<PublishResult> => {
    if (request.formatId !== undefined && request.formatId !== FACEBOOK_FEED_FORMAT_ID) throw new FacebookApiError('The selected publishing format is unavailable.', 400, 100);
    if (request.target.kind !== 'page') throw new FacebookApiError('Facebook publishing currently supports Page targets only.', 0);
    // Validate the window before any I/O so a refusal can never leave a half-created remote object.
    const scheduledUnix = request.scheduledAt ? facebookHeldScheduleUnix(request.scheduledAt, schedule?.policy, (schedule?.now ?? (() => new Date()))()) : undefined;
    const engine = createFacebookEngine(config, fetchImpl, request.signal, mediaJournalFactory);
    const result = await engine.publish({ targetId: request.target.id, accessToken: request.credential.accessToken, text: request.text, link: request.link,
      operationId: request.operationId, media: request.media, ...(scheduledUnix !== undefined ? { scheduledUnix } : {}) });
    // A held post is not live: Facebook now holds it, and a later readback (scheduled → published) is the only proof of delivery.
    if (scheduledUnix !== undefined) return { ...result, state: 'scheduled', heldUntil: new Date(scheduledUnix * 1000) };
    // The private engine can return an upload ID before a video is live.
    // Customer native formats remain unavailable; this receipt never implies readback.
    return { ...result, state: request.media?.some(media => media.kind === 'video') ? 'submitted' : 'published' };
  };
}

function createFacebookFirstCommentPublisher(config: FacebookConfig, fetchImpl: FacebookFetch) {
  return async (request: FirstCommentRequest): Promise<{ remoteId: string }> => {
    if (request.signal?.aborted) throw new FacebookApiError('Facebook operation was cancelled.', 0);
    const text = request.text.trim();
    if (!/^[A-Za-z0-9_:-]+$/.test(request.remotePostId) || !text) throw new FacebookApiError('A Facebook first comment needs a post id and text.', 0);
    const remoteId = await createFacebookEngine(config, fetchImpl, request.signal)
      .replyToComment(request.credential.accessToken, request.remotePostId, text);
    if (typeof remoteId !== 'string' || !remoteId.trim()) throw new FacebookApiError('Facebook did not return a first-comment id.', 200);
    return { remoteId };
  };
}

/** Private native-format switch state. Absent or disabled means only the feed format exists. */
export interface FacebookNativePublishingPolicy {
  publish(request: PublishRequest): Promise<PublishResult>;
  videoLabel: string;
  reelLabel: string;
  storyPhotoLabel: string;
  storyVideoLabel: string;
}
const FACEBOOK_NATIVE_VIDEO_MEDIA: PublishingMediaSupport = { kinds: ['video'], maxImages: 0, maxVideos: 1, mixedKinds: false, linkWithMedia: true, imageAltText: false };
/** A Story is its media alone: no caption link, alt text or mixed media. */
const FACEBOOK_STORY_PHOTO_MEDIA: PublishingMediaSupport = { kinds: ['image'], maxImages: 1, maxVideos: 0, mixedKinds: false, linkWithMedia: false, imageAltText: false };
const FACEBOOK_STORY_VIDEO_MEDIA: PublishingMediaSupport = { kinds: ['video'], maxImages: 0, maxVideos: 1, mixedKinds: false, linkWithMedia: false, imageAltText: false };
type FacebookNativeFormatId = NonNullable<NonNullable<Parameters<FacebookEngine['getStatus']>[2]>['nativeFormat']>;

export function createFacebookAdapter(config: FacebookConfig, fetchImpl: FacebookFetch = fetch, policy?: { feedFormatLabel?: string; postReadScopes?: readonly string[]; postPublishScopes?: readonly string[]; postDeleteScopes?: readonly string[]; firstCommentScopes?: readonly string[]; mediaJournalFactory?: FacebookMediaJournalFactory; native?: FacebookNativePublishingPolicy; feedSchedule?: FacebookFeedSchedulePolicy; now?: () => Date }): PlatformAdapter {
  const native = policy?.native;
  const nativeFormat = (id: unknown): FacebookNativeFormatId | null =>
    native && (id === 'video' || id === 'reel' || id === 'story_photo' || id === 'story_video') ? id : null;
  /**
   * A video/Reel is commented on and deleted through the same Graph edges as a feed post, so the format only gates what
   * is refused: Stories have no such operation and an unknown id never falls back to feed. A native comment needs the
   * private switch; deletion of a video/Reel stays possible with it off so existing content can still be removed.
   */
  const assertFormatSupportsOperation = (formatId: unknown, operation: 'first comment' | 'deletion'): void => {
    if (formatId === undefined || formatId === FACEBOOK_FEED_FORMAT_ID) return;
    if (formatId === 'story_photo' || formatId === 'story_video') throw new FacebookApiError(`This publishing format does not support ${operation}.`, 0);
    if ((formatId === 'video' || formatId === 'reel') && (operation === 'deletion' || nativeFormat(formatId))) return;
    throw new FacebookApiError('The selected publishing format is unavailable.', 0);
  };
  const engine = createFacebookEngine(config, fetchImpl);
  const requiredPostReadScopes = policy?.postReadScopes?.map(scope => scope.trim()).filter(Boolean) ?? [];
  const requiredPostPublishScopes = policy?.postPublishScopes?.map(scope => scope.trim()).filter(Boolean) ?? [];
  const requiredPostDeleteScopes = policy?.postDeleteScopes?.map(scope => scope.trim()).filter(Boolean) ?? [];
  const requiredFirstCommentScopes = policy?.firstCommentScopes?.map(scope => scope.trim()).filter(Boolean) ?? [];
  const statusPolicyFingerprint = createHash('sha256').update(JSON.stringify({ config, postReadScopes: [...requiredPostReadScopes].sort() })).digest('hex');
  const canUseCredential: NonNullable<PlatformAdapter['canUseCredential']> = (credential, capability) => {
      if (config.appSecretProofEnabled && !config.appSecret && ['publishing', 'remoteStatus', 'remoteDelete', 'firstComment'].includes(capability)) return false;
      if (capability === 'remoteStatus') {
        if (!requiredPostReadScopes.length || !credential.grantedScopes) return false;
        const granted = new Set(credential.grantedScopes.map(scope => scope.trim()));
        return requiredPostReadScopes.every(scope => granted.has(scope));
      }
      if (capability === 'publishing' || capability === 'remoteDelete') {
        const required = capability === 'publishing' ? requiredPostPublishScopes : requiredPostDeleteScopes;
        if (!required.length || !credential.grantedScopes) return false;
        const granted = new Set(credential.grantedScopes.map(scope => scope.trim()));
        return required.every(scope => granted.has(scope));
      }
      if (capability === 'firstComment') {
        if (!requiredFirstCommentScopes.length || !credential.grantedScopes) return false;
        const granted = new Set(credential.grantedScopes.map(scope => scope.trim()));
        return requiredFirstCommentScopes.every(scope => granted.has(scope));
      }
      return true;
    };
  return {
    id: 'facebook',
    statusPolicyFingerprint,
    localImageUpload: { maxBytes: config.maxImageUploadBytes, mimeTypes: config.allowedImageMimeTypes },
    publishingMedia: FACEBOOK_PUBLISHING_MEDIA,
    defaultPublishingFormatId: FACEBOOK_FEED_FORMAT_ID,
    publishingFormats: [{ id: FACEBOOK_FEED_FORMAT_ID, label: policy?.feedFormatLabel ?? FACEBOOK_FEED_FORMAT_LABEL, media: FACEBOOK_PUBLISHING_MEDIA, firstComment: true, remoteStatus: true, remoteDelete: true, preview: { textFoldChars: 480 } satisfies PublishingFormatPreview, scheduling: { application: true, ...(policy?.feedSchedule ? { native: true, nativeLeadSeconds: { min: policy.feedSchedule.minLeadSeconds, max: policy.feedSchedule.maxLeadSeconds } } : { native: false }) } },
      ...(native ? [
        { id: 'video', label: native.videoLabel, media: FACEBOOK_NATIVE_VIDEO_MEDIA, firstComment: true, remoteStatus: true, remoteDelete: true, preview: { textFoldChars: 480, mediaAspect: 'landscape' } satisfies PublishingFormatPreview, scheduling: { application: true, native: true } },
        { id: 'reel', label: native.reelLabel, media: FACEBOOK_NATIVE_VIDEO_MEDIA, firstComment: true, remoteStatus: true, remoteDelete: true, preview: { textFoldChars: 480, mediaAspect: 'story' } satisfies PublishingFormatPreview, scheduling: { application: true, native: false } },
        // Stories expose no comment or delete operation here; status comes from the Page's Stories edge.
        { id: 'story_photo', label: native.storyPhotoLabel, media: FACEBOOK_STORY_PHOTO_MEDIA, firstComment: false, remoteStatus: true, remoteDelete: false, preview: { mediaAspect: 'story', caption: false } satisfies PublishingFormatPreview, scheduling: { application: true, native: false } },
        { id: 'story_video', label: native.storyVideoLabel, media: FACEBOOK_STORY_VIDEO_MEDIA, firstComment: false, remoteStatus: true, remoteDelete: false, preview: { mediaAspect: 'story', caption: false } satisfies PublishingFormatPreview, scheduling: { application: true, native: false } },
      ] : [])],
    capabilities: { connection: 'supported', discovery: 'supported', publishing: 'supported', remoteStatus: 'supported', remoteDelete: 'supported', inbox: 'supported', analytics: 'supported', ads: 'supported' },
    canUseCredential,
    classifyPublishingFailure(error) {
      if (error instanceof FacebookMediaRecoveryError) return 'uncertain';
      if (!(error instanceof FacebookApiError)) return 'uncertain';
      return isFacebookDefiniteRejection(error.status, error.code, error.transient) ? 'rejected' : 'uncertain';
    },
    supportsTargetKind: (kind, capability) => kind === 'page' && ['publishing', 'inbox', 'analytics'].includes(capability),
    getAuthorizationUrl: input => engine.getAuthorizationUrl(input),
    async exchangeCode(input) { return engine.exchangeCode(input); },
    async discover(request) {
      const [pages, accounts] = await Promise.all([engine.discoverPages(request.credential.accessToken), engine.discoverAdAccounts(request.credential.accessToken)]);
      return { targets: pages.map(p => ({ id: p.id, name: p.name, kind: 'page' })), adAccounts: accounts.map(a => ({ id: a.id, name: a.name, currency: a.currency, status: a.status === null ? null : String(a.status) })) };
    },
    async publish(request) {
      const nativeId = nativeFormat(request.formatId);
      if (request.formatId !== undefined && request.formatId !== FACEBOOK_FEED_FORMAT_ID && !nativeId) throw new FacebookApiError('The selected publishing format is unavailable.', 400, 100);
      if (!canUseCredential(request.credential, 'publishing')) throw new FacebookApiError('Facebook Page publishing permission is missing or unavailable.', 0);
      if (nativeId) return native!.publish(request);
      if (request.scheduledAt && !policy?.feedSchedule) throw new FacebookApiError('Facebook-held scheduling is not available.', 400, 100);
      return createFacebookPublisher(config, fetchImpl, policy?.mediaJournalFactory, { policy: policy?.feedSchedule, now: policy?.now })(request);
    },
    async publishFirstComment(request) {
      assertFormatSupportsOperation(request.formatId, 'first comment');
      if (!canUseCredential(request.credential, 'firstComment')) throw new FacebookApiError('Facebook Page first-comment permission is missing or unavailable.', 0);
      return createFacebookFirstCommentPublisher(config, fetchImpl)(request);
    },
    async getRemoteStatus(request) {
      if (!request.target || request.target.kind !== 'page' || typeof request.target.id !== 'string' || !request.target.id.trim()) {
        throw new FacebookApiError('Facebook status reads require a Page target.', 0);
      }
      const nativeId = nativeFormat(request.formatId);
      if (request.formatId !== undefined && request.formatId !== FACEBOOK_FEED_FORMAT_ID && !nativeId) {
        throw new FacebookApiError('The selected publishing format has no status reader.', 0);
      }
      if (!canUseCredential(request.credential, 'remoteStatus')) throw new FacebookApiError('Facebook Page status-read permission is missing or unavailable.', 0);
      return createFacebookEngine(config, fetchImpl, request.signal).getStatus(request.credential.accessToken, request.remoteId, { targetId: request.target.id, contentKind: nativeId ? (nativeId === 'story_photo' ? 'image' : 'video') : request.contentKind, ...(nativeId ? { nativeFormat: nativeId } : {}) });
    },
    async deleteRemote(request) {
      assertFormatSupportsOperation(request.formatId, 'deletion');
      if (typeof request.remoteId !== 'string' || !/^[A-Za-z0-9_:-]{1,128}$/.test(request.remoteId)) throw new FacebookApiError('A Facebook post id is required for deletion.', 0);
      if (!canUseCredential(request.credential, 'remoteDelete')) throw new FacebookApiError('Facebook Page post deletion permission is missing or unavailable.', 0);
      await createFacebookEngine(config, fetchImpl, request.signal).deletePost(request.credential.accessToken, request.remoteId);
    },
    ...(policy?.feedSchedule ? {
      async rescheduleRemote(request: RemoteRescheduleRequest) {
        // The native Video schedule change has its own durable journal; only feed-format holds are moved here.
        if (request.formatId !== undefined && request.formatId !== FACEBOOK_FEED_FORMAT_ID) throw new FacebookApiError('The selected publishing format cannot change a held schedule.', 400, 100);
        if (!canUseCredential(request.credential, 'publishing')) throw new FacebookApiError('Facebook Page publishing permission is missing or unavailable.', 0);
        const unix = facebookHeldScheduleUnix(request.scheduledAt, policy.feedSchedule, (policy.now ?? (() => new Date()))());
        await createFacebookEngine(config, fetchImpl, request.signal).rescheduleScheduledPost(request.credential.accessToken, request.remoteId, unix);
      },
    } : {}),
    async listInbox(request) {
      const conversations = await engine.listInbox(request.credential.accessToken, request.targetId);
      return conversations.flatMap(conversation => conversation.messages.map(message => ({
        id: message.id, text: message.text ?? '', createdAt: message.createdAt,
        targetId: request.targetId, conversationId: conversation.id,
        authorId: message.fromId, authorName: message.fromName, kind: 'message' as const,
      })));
    },
    async listReviews(request) { return engine.listReviews(request.credential.accessToken, request.targetId); },
    async listComments(request) {
      const comments = await engine.listComments(request.credential.accessToken, request.remotePostId);
      return comments.map(comment => ({
        id: comment.id, text: comment.message, createdAt: comment.createdAt,
        targetId: request.targetId, parentId: comment.parentId,
        authorId: comment.fromId, authorName: comment.fromName, kind: 'comment' as const,
      }));
    },
    async replyToInbox(request) {
      if (!request.text?.trim()) throw new FacebookApiError('A reply needs text.', 0);
      // Like hide and delete below, the generic inbox action targets a comment; Messenger replies go through the Facebook inbox host.
      const remoteId = await engine.replyToComment(request.credential.accessToken, request.remoteId, request.text.trim());
      return { remoteId };
    },
    async hideInboxItem(request) { await engine.moderateComment(request.credential.accessToken, request.remoteId, request.hidden); },
    async deleteInboxItem(request) { await engine.deleteComment(request.credential.accessToken, request.remoteId); },
    async getAnalytics(request) { return { metrics: await engine.getPageAnalytics(request.credential.accessToken, request.targetId, request.since, request.until) }; },
    async listAds(request) {
      if (!request.since || !request.until) throw new FacebookApiError('Facebook Ads Insights requires an explicit start and end date.', 0);
      return { items: await engine.getAdInsights(request.credential.accessToken, request.accountId, request.since, request.until) };
    },
    async readAdObject(request) { return engine.readAdObject(request); },
    async updateAd(request) { await engine.updateAd(request); },
    async createCampaign(request) { return engine.createCampaign(request); },
  };
}
