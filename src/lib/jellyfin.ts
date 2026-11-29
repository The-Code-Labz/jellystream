import type { JellyfinUser, JellyfinItem, JellyfinItemsResponse, PlaybackInfo, TrickplayInfo } from './types';

const JELLYFIN_URL = import.meta.env.VITE_JELLYFIN_URL || 'http://localhost:8096';
const APP_NAME = import.meta.env.VITE_JELLYFIN_APP_NAME || 'JellyStream';
const APP_VERSION = import.meta.env.VITE_JELLYFIN_APP_VERSION || '1.0.0';
const USE_PROXY = import.meta.env.VITE_USE_PROXY === 'true';

function getBaseUrl(): string {
  if (USE_PROXY) return '/jellyfin';
  return JELLYFIN_URL.replace(/\/$/, '');
}

/**
 * Jellyfin's server keys an entire "session" — NowPlayingItem, PlayState/position, and
 * `UserData.LastPlayedDate` reporting — by (Client, DeviceId, UserId) alone (confirmed against
 * server source: SessionManager.GetSessionKey / GetSessionInfo). It is NOT per browser tab and
 * NOT per PlaySessionId. `DeviceId` used to be a single value persisted in `localStorage`, which
 * is shared by every tab of the same browser/profile — so two tabs open at once collapse into
 * the exact same server-side session, and each tab's progress/now-playing report silently
 * clobbers the other's (whichever tab's heartbeat lands last "wins", corrupting position/resume
 * state for both). The actual HLS transcode processes stay independent (keyed by the per-call
 * `PlaySessionId`, which Jellyfin issues fresh from `PlaybackInfo` regardless), so this isn't
 * what breaks segment delivery — but the session collision is real and worth eliminating.
 *
 * Fix: keep a stable per-browser base id in `localStorage` (so Jellyfin's Dashboard > Devices
 * still recognizes "this browser" as one family across visits), but suffix it with a per-tab id
 * held in `sessionStorage` (NOT shared across tabs, but survives reloads/back-nav within the same
 * tab). Two tabs now register as two distinct devices/sessions to Jellyfin, exactly as two
 * separate browsers or a browser + native app already do.
 */
export function getDeviceId(): string {
  let baseId = localStorage.getItem('jellyfin-device-id');
  if (!baseId) {
    baseId = crypto.randomUUID();
    localStorage.setItem('jellyfin-device-id', baseId);
  }
  let tabId = sessionStorage.getItem('jellyfin-tab-id');
  if (!tabId) {
    tabId = crypto.randomUUID().slice(0, 8);
    sessionStorage.setItem('jellyfin-tab-id', tabId);
  }
  return `${baseId}-${tabId}`;
}

const DEVICE_PROFILE = {
  MaxStaticBitrate: 100000000,
  MusicStreamingTranscodingBitrate: 384000,
  // NOTE: 'hevc' is deliberately EXCLUDED from VideoCodec here. Chromium/Brave/Firefox have no
  // HEVC decode support in <video>/MSE (only Safari does). Claiming hevc direct-play support
  // made Jellyfin's PlaybackInfo believe 10-bit HEVC bluray sources were directly playable,
  // so it returned NO TranscodingUrl at all — the player then fell back to a raw, unnegotiated
  // master.m3u8 request with no bitrate/DeviceProfile context, producing severe macroblocking
  // (same failure family as the earlier 416x234 downscale bug, different trigger).
  DirectPlayProfiles: [
    { Container: 'mp4,m4v', Type: 'Video', VideoCodec: 'h264,vp9,av1', AudioCodec: 'aac,mp3,ac3,eac3,opus,flac,vorbis' },
    { Container: 'mkv', Type: 'Video', VideoCodec: 'h264,vp9,av1', AudioCodec: 'aac,mp3,ac3,eac3,opus,flac,vorbis' },
    { Container: 'webm', Type: 'Video', VideoCodec: 'vp8,vp9,av1', AudioCodec: 'vorbis,opus' },
  ],
  TranscodingProfiles: [
    {
      Container: 'ts',
      Type: 'Video',
      AudioCodec: 'aac,mp3',
      VideoCodec: 'h264',
      Context: 'Streaming',
      Protocol: 'hls',
      MaxAudioChannels: '6',
      MinSegments: 1,
      BreakOnNonKeyFrames: true,
    },
    {
      Container: 'aac',
      Type: 'Audio',
      AudioCodec: 'aac',
      Context: 'Streaming',
      Protocol: 'hls',
      MaxAudioChannels: '2',
    },
  ],
  CodecProfiles: [
    {
      Type: 'Video',
      Codec: 'h264',
      Conditions: [
        { Condition: 'NotEquals', Property: 'IsAnamorphic', Value: 'true', IsRequired: false },
        { Condition: 'EqualsAny', Property: 'VideoProfile', Value: 'high|main|baseline|constrained baseline', IsRequired: false },
        { Condition: 'LessThanEqual', Property: 'VideoLevel', Value: '51', IsRequired: false },
      ],
    },
  ],
  // Deliberately empty: claiming 'External' support for vtt/srt here (as before) tells Jellyfin
  // to hand back a sidecar subtitle URL instead of burning it into the video — but this player has
  // no <track>/WebVTT rendering at all, so those subtitles silently never appeared. Leaving this
  // empty means Jellyfin finds no matching profile for ANY subtitle format and falls back to
  // server-side burn-in (Encode), the same proven path already used for .ass sources.
  SubtitleProfiles: [],
};

// Jellyfin 12.2 shipped a migration (DisableLegacyAuthorization) that defaults
// `EnableLegacyAuthorization` to false on upgrade. Its AuthorizationContext only reads the old
// `X-Emby-Authorization` header when that legacy flag is on; otherwise it reads ONLY the
// standard `Authorization` header. Sending just `X-Emby-Authorization` (as before) means the
// server resolves Client/Device/DeviceId/Version/Token as all-null and AuthenticateNewSession
// throws before even checking the password — surfacing as a generic 400 "Error processing
// request." for every login attempt, server-side, regardless of credentials. Verified live:
// identical bad-credentials request returns 400 (crash) via X-Emby-Authorization and a clean
// 401 (bad password) via Authorization. Fix: send one standard `Authorization` header with
// Client/Device/DeviceId/Version and, once logged in, Token — same as current Jellyfin-web.
function authHeaders(token?: string): Record<string, string> {
  let auth = `MediaBrowser Client="${APP_NAME}", Device="Browser", DeviceId="${getDeviceId()}", Version="${APP_VERSION}"`;
  if (token) {
    auth += `, Token="${token}"`;
  }
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: auth,
  };
}

async function request(path: string, options: RequestInit & { token?: string } = {}): Promise<unknown> {
  const url = `${getBaseUrl()}${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      ...authHeaders(options.token),
      ...options.headers,
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Jellyfin ${res.status}: ${text || res.statusText}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

export async function authenticate(username: string, password: string): Promise<JellyfinUser> {
  const data = (await request('/Users/AuthenticateByName', {
    method: 'POST',
    body: JSON.stringify({ Username: username, Pw: password }),
  })) as { User: JellyfinUser; AccessToken: string };
  return { ...data.User, AccessToken: data.AccessToken };
}

export async function fetchItems(
  token: string,
  userId: string,
  params: Record<string, string | number | boolean | undefined> = {}
): Promise<JellyfinItemsResponse> {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined) query.set(key, String(value));
  });
  return request(`/Users/${userId}/Items?${query.toString()}`, { token }) as Promise<JellyfinItemsResponse>;
}

export async function fetchItem(token: string, userId: string, itemId: string): Promise<JellyfinItem> {
  return request(
    `/Users/${userId}/Items/${itemId}?Fields=Chapters,Trickplay,MediaStreams,BackdropImageTags,ParentBackdropImageTags,ParentBackdropItemId`,
    { token }
  ) as Promise<JellyfinItem>;
}

/** Returns the libraries (Views) the user has access to — used to build the library switcher. */
export async function fetchLibraries(token: string, userId: string): Promise<JellyfinItem[]> {
  const data = (await request(`/Users/${userId}/Views`, { token })) as JellyfinItemsResponse;
  return data.Items;
}

export async function fetchNextUp(token: string, userId: string, limit = 20, libraryId?: string, seriesId?: string): Promise<JellyfinItemsResponse> {
  const query = new URLSearchParams({ UserId: userId, Limit: String(limit) });
  if (libraryId) query.set('ParentId', libraryId);
  if (seriesId) query.set('SeriesId', seriesId);
  return request(`/Shows/NextUp?${query.toString()}`, { token }) as Promise<JellyfinItemsResponse>;
}

export async function fetchContinueWatching(token: string, userId: string, limit = 20, libraryId?: string): Promise<JellyfinItemsResponse> {
  // IMPORTANT: do NOT send `Limit: limit` to the server here. The server's own
  // `SortBy=DatePlayed` ordering on a mixed Movie+Episode + `Filters=IsResumable` query is
  // unreliable (observed oldest-first). Previously we capped the *server-side* result at
  // `limit` (20) BEFORE re-sorting client-side — so if the server's wrong ordering put stale
  // items first, the truly-recent items got truncated out of the response entirely and no
  // amount of client-side re-sorting could recover them (you can only reorder what you got).
  // Fix: pull a large, effectively-uncapped pool from the server, sort it correctly
  // client-side by `UserData.LastPlayedDate`, THEN slice to `limit`.
  const res = await fetchItems(token, userId, {
    Recursive: true,
    IncludeItemTypes: 'Movie,Episode',
    Filters: 'IsResumable',
    Limit: 300,
    SortBy: 'DatePlayed',
    SortOrder: 'Descending',
    // Episodes rarely carry their own Backdrop image — these extra fields let the hero banner
    // fall back to the parent series' backdrop instead of requesting a non-existent image.
    Fields: 'BackdropImageTags,ParentBackdropImageTags,ParentBackdropItemId',
    ...(libraryId && { ParentId: libraryId }),
  });
  const items = [...res.Items]
    .sort((a, b) => {
      const at = a.UserData?.LastPlayedDate ? Date.parse(a.UserData.LastPlayedDate) : 0;
      const bt = b.UserData?.LastPlayedDate ? Date.parse(b.UserData.LastPlayedDate) : 0;
      return bt - at;
    })
    .slice(0, limit);
  return { ...res, Items: items, TotalRecordCount: items.length };
}

export async function fetchRecentlyAdded(token: string, userId: string, limit = 20, libraryId?: string): Promise<JellyfinItemsResponse> {
  return fetchItems(token, userId, {
    Recursive: true,
    IncludeItemTypes: 'Movie,Series',
    SortBy: 'DateCreated',
    SortOrder: 'Descending',
    Limit: limit,
    Fields: 'BackdropImageTags,ParentBackdropImageTags,ParentBackdropItemId',
    ...(libraryId && { ParentId: libraryId }),
  });
}

interface CatalogOptions {
  genre?: string;
  year?: number;
  sortBy?: string;
  sortOrder?: string;
  startIndex?: number;
  limit?: number;
  libraryId?: string;
  nameStartsWith?: string;
}

export async function fetchMovies(token: string, userId: string, options: CatalogOptions = {}): Promise<JellyfinItemsResponse> {
  return fetchItems(token, userId, {
    Recursive: true,
    IncludeItemTypes: 'Movie',
    ...(options.genre && { Genres: options.genre }),
    ...(options.year && { Years: options.year }),
    ...(options.libraryId && { ParentId: options.libraryId }),
    ...(options.nameStartsWith && { NameStartsWith: options.nameStartsWith }),
    SortBy: options.sortBy || 'SortName',
    SortOrder: options.sortOrder || 'Ascending',
    StartIndex: options.startIndex || 0,
    Limit: options.limit || 50,
  });
}

export async function fetchSeries(token: string, userId: string, options: CatalogOptions = {}): Promise<JellyfinItemsResponse> {
  return fetchItems(token, userId, {
    Recursive: true,
    IncludeItemTypes: 'Series',
    ...(options.genre && { Genres: options.genre }),
    ...(options.year && { Years: options.year }),
    ...(options.libraryId && { ParentId: options.libraryId }),
    ...(options.nameStartsWith && { NameStartsWith: options.nameStartsWith }),
    SortBy: options.sortBy || 'SortName',
    SortOrder: options.sortOrder || 'Ascending',
    StartIndex: options.startIndex || 0,
    Limit: options.limit || 50,
  });
}

export async function fetchEpisodes(
  token: string,
  userId: string,
  seriesId: string,
  seasonId?: string
): Promise<JellyfinItemsResponse> {
  const params: Record<string, string | number | undefined> = {
    UserId: userId,
    SeriesId: seriesId,
    Fields: 'Overview,MediaStreams',
  };
  if (seasonId) params.SeasonId = seasonId;
  const query = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => v !== undefined && query.set(k, String(v)));
  return request(`/Shows/${seriesId}/Episodes?${query.toString()}`, { token }) as Promise<JellyfinItemsResponse>;
}

export async function fetchSeasons(token: string, userId: string, seriesId: string): Promise<JellyfinItemsResponse> {
  return request(`/Shows/${seriesId}/Seasons?UserId=${userId}`, { token }) as Promise<JellyfinItemsResponse>;
}

export async function fetchSimilar(token: string, userId: string, itemId: string, limit = 12): Promise<JellyfinItemsResponse> {
  return request(`/Items/${itemId}/Similar?UserId=${userId}&Limit=${limit}`, { token }) as Promise<JellyfinItemsResponse>;
}

// Anime metadata scrapers (AniDB/Anime plugin) routinely stuff source-material notes —
// "Adapted from a manga", "Based on a light novel", "Adapted from a visual novel", etc. — into
// Jellyfin's Genres field itself rather than Tags. These aren't genres, aren't consistently
// applied across a library, and produce nonsense rows/filters ("Adapted from a manga" sitting
// next to "Action"/"Comedy"). Filtered out everywhere genres are surfaced; every other genre
// Jellyfin actually reports is left untouched and used as-is to categorize.
const NOT_A_GENRE = /^(adapted|based)\s+(from|on)\b/i;
export function isRealGenre(name: string): boolean {
  return !NOT_A_GENRE.test(name.trim());
}
export function filterGenres(names: string[]): string[] {
  return names.filter(isRealGenre);
}

export async function fetchGenres(token: string, libraryId?: string): Promise<{ Items: { Name: string; Id: string }[] }> {
  const query = new URLSearchParams({ SortBy: 'SortName' });
  if (libraryId) query.set('ParentId', libraryId);
  const res = (await request(`/Genres?${query.toString()}`, { token })) as { Items: { Name: string; Id: string }[] };
  return { Items: res.Items.filter((g) => isRealGenre(g.Name)) };
}

export async function searchItems(token: string, userId: string, query: string, limit = 50, libraryId?: string): Promise<JellyfinItemsResponse> {
  return fetchItems(token, userId, {
    Recursive: true,
    SearchTerm: query,
    IncludeItemTypes: 'Movie,Series,Episode',
    Limit: limit,
    ...(libraryId && { ParentId: libraryId }),
  });
}

export async function getPlaybackInfo(
  token: string,
  userId: string,
  itemId: string,
  maxStreamingBitrate?: number,
  audioStreamIndex?: number,
  subtitleStreamIndex?: number
): Promise<PlaybackInfo> {
  return request(`/Items/${itemId}/PlaybackInfo?UserId=${userId}`, {
    method: 'POST',
    token,
    body: JSON.stringify({
      UserId: userId,
      StartTimeTicks: 0,
      IsPlayback: true,
      AutoOpenLiveStream: true,
      MediaSourceId: itemId,
      MaxStreamingBitrate: maxStreamingBitrate,
      AudioStreamIndex: audioStreamIndex,
      SubtitleStreamIndex: subtitleStreamIndex,
      // Note: MaxStaticBitrate (100Mbps, above) gates direct-play eligibility only — a
      // high-bitrate remux can still direct-play/remux untouched, no encoder involved, no ceiling
      // risk. This field is the *transcode encode target* instead: whenever a transcode is
      // forced for ANY reason (subtitle burn-in, audio codec mismatch, HDR tonemap, etc.),
      // Jellyfin aims VideoBitrate at roughly (this value - audio bitrate) and actually has to
      // hit it in real time. We previously hard-floored Auto at 20Mbps here, then raised it to
      // MaxStaticBitrate (100Mbps) to stop starving quality on high-bitrate forced transcodes —
      // but that reopened the exact original 500 crash: a 10-bit source needing BOTH subtitle
      // burn-in (alpha overlay_cuda filter) AND audio transcode at a ~99Mbps target overloads the
      // encoder/filter chain the same way the earlier 120Mbps case did (confirmed via the
      // VideoBitrate=99360000 + SubtitleMethod=Encode + TranscodeReasons=...SubtitleCodecNotSupported
      // 500 in the user's HAR). 20Mbps H264 is already excellent 1080p quality (verified — this is
      // the same ceiling the dedicated "1080p" preset already uses without complaint) and is the
      // only value proven stable under the heaviest filter chain (subtitle burn + audio recode).
      // Explicit quality presets (1080p/720p/etc.) still pass their own lower ceiling as before.
      DeviceProfile: { ...DEVICE_PROFILE, MaxStreamingBitrate: maxStreamingBitrate ?? 20_000_000 },
    }),
  }) as Promise<PlaybackInfo>;
}

export async function stopEncoding(token: string, playSessionId: string): Promise<void> {
  await request(`/Videos/ActiveEncodings?DeviceId=${encodeURIComponent(getDeviceId())}&PlaySessionId=${encodeURIComponent(playSessionId)}`, {
    method: 'DELETE',
    token,
  }).catch(() => null);
}

export async function markPlayed(token: string, userId: string, itemId: string, played: boolean): Promise<void> {
  await request(`/Users/${userId}/PlayedItems/${itemId}`, {
    method: played ? 'POST' : 'DELETE',
    token,
  });
}

export async function toggleFavorite(token: string, userId: string, itemId: string, favorite: boolean): Promise<void> {
  await request(`/Users/${userId}/FavoriteItems/${itemId}`, {
    method: favorite ? 'POST' : 'DELETE',
    token,
  });
}

/**
 * Reports that playback has started for a session — POST /Sessions/Playing.
 *
 * IMPORTANT — this is the ONLY endpoint that sets `UserData.LastPlayedDate`. Verified directly
 * against the Jellyfin server source (Emby.Server.Implementations/Session/SessionManager.cs):
 * `OnPlaybackStart` sets `data.LastPlayedDate = DateTime.UtcNow`, while `OnPlaybackProgress`
 * (the `/Sessions/Playing/Progress` endpoint `reportProgress` below calls) only ever touches
 * `PositionTicks`/`Played` — it never writes `LastPlayedDate`, no matter how often or how
 * promptly it's flushed. We were calling Progress only, so `LastPlayedDate` was never set for
 * ANY title played through this app — that's the real "Continue Watching" ordering bug (not the
 * client-side sort, and not the flush timing fixed previously — both of those were correct, but
 * operating on a field the server was never asked to populate). Must be called once when
 * playback actually begins, before the first progress report.
 */
export async function reportPlaybackStart(
  token: string,
  itemId: string,
  positionTicks: number,
  playSessionId?: string,
  mediaSourceId?: string
): Promise<void> {
  await request('/Sessions/Playing', {
    method: 'POST',
    token,
    body: JSON.stringify({
      ItemId: itemId,
      MediaSourceId: mediaSourceId || itemId,
      PositionTicks: Math.round(positionTicks),
      CanSeek: true,
      IsPaused: false,
      PlaySessionId: playSessionId || '',
    }),
  }).catch(() => null);
}

export async function reportProgress(
  token: string,
  itemId: string,
  positionTicks: number,
  played: boolean,
  playSessionId?: string,
  mediaSourceId?: string,
  keepalive?: boolean
): Promise<void> {
  await request('/Sessions/Playing/Progress', {
    method: 'POST',
    token,
    // keepalive lets this survive a tab-close/navigate-away flush — a normal fetch gets
    // aborted mid-flight once the page starts unloading, which is exactly the moment this
    // "final" progress report matters most.
    ...(keepalive ? { keepalive: true } : {}),
    body: JSON.stringify({
      ItemId: itemId,
      MediaSourceId: mediaSourceId || itemId,
      PositionTicks: Math.round(positionTicks),
      IsPaused: false,
      PlaySessionId: playSessionId || '',
      Played: played,
    }),
  });
}

export function resolveMediaUrl(path: string): string {
  return `${getBaseUrl()}${path}`;
}

export function getImageUrl(itemId: string, type: 'Primary' | 'Backdrop' | 'Logo' = 'Primary', options: { maxWidth?: number; tag?: string } = {}): string {
  const base = getBaseUrl();
  const query = new URLSearchParams();
  if (options.maxWidth) query.set('maxWidth', String(options.maxWidth));
  if (options.tag) query.set('tag', options.tag);
  const qs = query.toString();
  return `${base}/Items/${itemId}/Images/${type}${qs ? `?${qs}` : ''}`;
}

/**
 * Resolves a hero/backdrop image URL for an item, falling back to the parent series' backdrop
 * (or Primary image) when the item itself has none — episodes almost never carry their own
 * Backdrop image, so requesting `/Items/{episodeId}/Images/Backdrop` directly 404s and renders
 * as a blank/black box. Requires the item to have been fetched with
 * `Fields=BackdropImageTags,ParentBackdropImageTags,ParentBackdropItemId`.
 */
export function getHeroBackdropUrl(item: JellyfinItem, maxWidth = 1920): string {
  if (item.BackdropImageTags && item.BackdropImageTags.length > 0) {
    return getImageUrl(item.Id, 'Backdrop', { maxWidth, tag: item.BackdropImageTags[0] });
  }
  if (item.ParentBackdropItemId) {
    return getImageUrl(item.ParentBackdropItemId, 'Backdrop', {
      maxWidth,
      tag: item.ParentBackdropImageTags?.[0],
    });
  }
  if (item.SeriesId) {
    return getImageUrl(item.SeriesId, 'Backdrop', { maxWidth });
  }
  return getImageUrl(item.Id, 'Primary', { maxWidth });
}

export function getStreamUrl(
  itemId: string,
  token: string,
  mediaSourceId?: string,
  playSessionId?: string,
  maxStreamingBitrate?: number,
  audioStreamIndex?: number,
  subtitleStreamIndex?: number
): string {
  const base = getBaseUrl();
  // NOTE: must be 'ApiKey' (capital A/K), not the legacy lowercase 'api_key'. Jellyfin 12.0+
  // renamed the accepted query-string auth param and stopped reading the old lowercase alias
  // by default (confirmed against Jellyfin's own StreamInfo.ToUrl(), which emits "&ApiKey=" —
  // our own getTrickplayTileUrl() already used the correct casing, this fallback path didn't).
  // Server-generated TranscodingUrl already uses the correct casing and is unaffected.
  const query = new URLSearchParams({
    ApiKey: token,
    DeviceId: getDeviceId(),
    VideoCodec: 'h264',
    AudioCodec: 'aac,mp3',
    TranscodingMaxAudioChannels: '6',
    SegmentContainer: 'ts',
  });
  if (mediaSourceId) query.set('MediaSourceId', mediaSourceId);
  if (playSessionId) query.set('PlaySessionId', playSessionId);
  if (maxStreamingBitrate) query.set('MaxStreamingBitrate', String(maxStreamingBitrate));
  if (audioStreamIndex !== undefined) query.set('AudioStreamIndex', String(audioStreamIndex));
  if (subtitleStreamIndex !== undefined) query.set('SubtitleStreamIndex', String(subtitleStreamIndex));
  return `${base}/Videos/${itemId}/master.m3u8?${query.toString()}`;
}

export function getDirectStreamUrl(itemId: string, token: string, mediaSourceId: string): string {
  const base = getBaseUrl();
  return `${base}/Videos/${itemId}/stream?Static=true&ApiKey=${encodeURIComponent(token)}&MediaSourceId=${encodeURIComponent(mediaSourceId)}`;
}

/**
 * Picks the trickplay tile resolution to use for scrub previews: the highest resolution
 * that's still <= ~20% of the screen width, ported from Jellyfin's own web client logic.
 */
export function selectTrickplayResolution(
  resolutions: Record<string, TrickplayInfo> | undefined
): TrickplayInfo | null {
  if (!resolutions) return null;
  const maxWidth = window.screen.width * (window.devicePixelRatio || 1) * 0.2;
  let best: TrickplayInfo | null = null;
  for (const info of Object.values(resolutions)) {
    if (!best || (info.Width < best.Width && best.Width > maxWidth) || (info.Width > best.Width && info.Width <= maxWidth)) {
      best = info;
    }
  }
  return best;
}

/** Builds the URL for a trickplay tile image (a grid of TileWidth x TileHeight thumbnails). */
export function getTrickplayTileUrl(
  itemId: string,
  token: string,
  mediaSourceId: string,
  width: number,
  tileIndex: number
): string {
  const base = getBaseUrl();
  const query = new URLSearchParams({ ApiKey: token, MediaSourceId: mediaSourceId });
  return `${base}/Videos/${itemId}/Trickplay/${width}/${tileIndex}.jpg?${query.toString()}`;
}

/** Percent watched (0-100) for an item with a saved resume position, or undefined if N/A. */
export function progressPercent(item: JellyfinItem): number | undefined {
  const ticks = item.UserData?.PlaybackPositionTicks;
  const runtime = item.RuntimeTicks;
  if (!ticks || !runtime) return undefined;
  return Math.min(100, Math.round((ticks / runtime) * 100));
}

export function ticksToMinutes(ticks?: number): number {
  if (!ticks) return 0;
  return Math.round(ticks / 10_000_000 / 60);
}

export function formatRuntime(ticks?: number): string {
  const minutes = ticksToMinutes(ticks);
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}h ${m}m`;
}
