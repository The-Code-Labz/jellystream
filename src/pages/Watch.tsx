import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { ArrowLeft, ListVideo, SkipBack, SkipForward } from 'lucide-react';
import { useAuth } from '@/context/AuthContext';
import { fetchItem, fetchEpisodes, getPlaybackInfo, getStreamUrl, getImageUrl, resolveMediaUrl, selectTrickplayResolution, stopEncoding } from '@/lib/jellyfin';
import { VideoPlayer, type QualityOption, type NextUpInfo, type VideoPlayerHandle } from '@/components/VideoPlayer';
import { SkeletonPlayer } from '@/components/Skeleton';
import type { JellyfinItem, MediaSource } from '@/lib/types';

const QUALITY_OPTIONS: QualityOption[] = [
  { label: 'Auto', maxStreamingBitrate: undefined },
  { label: '1080p', maxStreamingBitrate: 20_000_000 },
  { label: '720p', maxStreamingBitrate: 8_000_000 },
  { label: '480p', maxStreamingBitrate: 4_000_000 },
  { label: '360p', maxStreamingBitrate: 1_500_000 },
];

export function Watch() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const { id } = useParams<{ id: string }>();
  const [item, setItem] = useState<JellyfinItem | null>(null);
  const [source, setSource] = useState<MediaSource | null>(null);
  const [playSessionId, setPlaySessionId] = useState('');
  const [quality, setQuality] = useState<QualityOption>(QUALITY_OPTIONS[0]);
  const [audioIndex, setAudioIndex] = useState<number | undefined>(undefined);
  const [subtitleIndex, setSubtitleIndex] = useState<number | undefined>(undefined);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [episodes, setEpisodes] = useState<JellyfinItem[]>([]);
  // Overrides the server-reported resume position when we tear down/reload the player for a
  // quality/audio/subtitle change — the server's UserData.PlaybackPositionTicks is only as
  // fresh as the last 30s progress report, so relying on it alone visibly rewinds playback.
  const [resumeTicks, setResumeTicks] = useState<number | undefined>(undefined);
  const playerRef = useRef<VideoPlayerHandle>(null);
  const prevSessionRef = useRef<{ token: string; playSessionId: string } | null>(null);
  // How many times VideoPlayer's own in-place HLS recovery has given up and asked us to
  // re-negotiate a whole new session (see VideoPlayer.tsx's FATAL_RETRY_CAP). Capped
  // separately here too, so a server that's genuinely down doesn't loop PlaybackInfo calls
  // forever — it surfaces the error state with a manual retry instead.
  const reconnectAttemptsRef = useRef(0);

  const load = useCallback(async (bitrate?: number, audio?: number, subtitle?: number) => {
    if (!user || !id) return;
    setLoading(true);
    setError('');
    setSource(null);
    try {
      const detail = await fetchItem(user.AccessToken, user.Id, id);
      setItem(detail);
      const info = await getPlaybackInfo(user.AccessToken, user.Id, id, bitrate, audio, subtitle);
      const best = info.MediaSources?.[0];
      if (!best) {
        setError('No playable media source was found for this title.');
        return;
      }
      setSource(best);
      setPlaySessionId(info.PlaySessionId || '');
      // On first load (no explicit selection yet) sync local state to whatever Jellyfin picked as default,
      // so the dropdown reflects reality and subsequent switches send the right "from" index.
      if (audio === undefined) setAudioIndex(best.DefaultAudioStreamIndex);
      if (subtitle === undefined) setSubtitleIndex(best.DefaultSubtitleStreamIndex);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load video.');
    } finally {
      setLoading(false);
    }
  }, [user, id]);

  useEffect(() => {
    // Deliberately does NOT reset audioIndex/subtitleIndex here — the user's track choice should
    // carry over to the next episode (Jellyfin will fall back to its own default if the index is
    // invalid for this item). resumeTicks DOES reset: this is a different item's own saved position.
    setResumeTicks(undefined);
    reconnectAttemptsRef.current = 0;
    load(quality.maxStreamingBitrate, audioIndex, subtitleIndex);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, user]);

  // Load the full episode list for the series once, so we can compute prev/next and offer an episode picker.
  useEffect(() => {
    if (!user || !item || item.Type !== 'Episode' || !item.SeriesId) {
      setEpisodes([]);
      return;
    }
    fetchEpisodes(user.AccessToken, user.Id, item.SeriesId)
      .then((res) => {
        const sorted = [...res.Items].sort((a, b) => {
          const sa = a.ParentIndexNumber ?? 0;
          const sb = b.ParentIndexNumber ?? 0;
          if (sa !== sb) return sa - sb;
          return (a.IndexNumber ?? 0) - (b.IndexNumber ?? 0);
        });
        setEpisodes(sorted);
      })
      .catch(() => setEpisodes([]));
  }, [user, item?.SeriesId, item?.Type]);

  const episodeIndex = item ? episodes.findIndex((e) => e.Id === item.Id) : -1;
  const prevEpisode = episodeIndex > 0 ? episodes[episodeIndex - 1] : null;
  const nextEpisode =
    episodeIndex >= 0 && episodeIndex < episodes.length - 1 ? episodes[episodeIndex + 1] : null;

  const goToEpisode = (episodeId: string) => {
    navigate(`/watch/${episodeId}`);
  };

  const nextUp: NextUpInfo | null = useMemo(() => {
    if (!nextEpisode) return null;
    return {
      id: nextEpisode.Id,
      title: nextEpisode.Name,
      subtitle: nextEpisode.IndexNumber ? `Episode ${nextEpisode.IndexNumber}` : undefined,
      image: getImageUrl(nextEpisode.Id, 'Primary', { maxWidth: 300 }),
    };
  }, [nextEpisode]);

  // Stop the server-side transcode job whenever we leave this session (unmount, item change, quality change).
  useEffect(() => {
    if (user && playSessionId) {
      prevSessionRef.current = { token: user.AccessToken, playSessionId };
    }
    return () => {
      const prev = prevSessionRef.current;
      if (prev) stopEncoding(prev.token, prev.playSessionId);
    };
  }, [user, playSessionId]);

  // Capture the exact live position before tearing down the <video>/HLS instance for a settings
  // change, so the reload resumes from here instead of the last (up to 30s stale) server report.
  const captureResumePoint = () => {
    const t = playerRef.current?.getCurrentTime();
    if (t && t > 0) setResumeTicks(t * 10_000_000);
  };

  const handleQualityChange = (next: QualityOption) => {
    captureResumePoint();
    setQuality(next);
    load(next.maxStreamingBitrate, audioIndex, subtitleIndex);
  };

  // Switching audio/subtitle requires a fresh PlaybackInfo negotiation (new TranscodingUrl) —
  // Jellyfin bakes the selected streams into the transcode job, it isn't a client-side track swap.
  const handleAudioChange = (next: number) => {
    captureResumePoint();
    setAudioIndex(next);
    load(quality.maxStreamingBitrate, next, subtitleIndex);
  };

  const handleSubtitleChange = (next: number | undefined) => {
    captureResumePoint();
    setSubtitleIndex(next);
    load(quality.maxStreamingBitrate, audioIndex, next);
  };

  // VideoPlayer gives up retrying in-place (same src/PlaySessionId) once it's confirmed that
  // session is dead — most commonly Jellyfin's own ffmpeg idle-kill-timer having already torn
  // the transcode job down server-side while we were still retrying its segments. The only way
  // out is a fresh PlaybackInfo call, which mints a brand new PlaySessionId/TranscodingUrl and
  // tells Jellyfin to spin up a new transcode job. Capped at 2 auto-reconnects so a genuinely
  // dead/overloaded server surfaces the real error state instead of looping forever.
  const handleFatalError = () => {
    captureResumePoint();
    reconnectAttemptsRef.current += 1;
    if (reconnectAttemptsRef.current > 2) {
      setError('Playback stalled and could not recover. The transcode job on the Jellyfin server likely died — try again, or pick a lower quality.');
      return;
    }
    load(quality.maxStreamingBitrate, audioIndex, subtitleIndex);
  };

  const title = item ? (item.SeriesName ? `${item.SeriesName}: ${item.Name}` : item.Name) : 'This title';
  const backHref = item ? `/item/${item.SeriesId || item.Id}` : '/';

  const buildSrc = () => {
    if (!source || !id || !user) return '';
    // TranscodingUrl already has the requested bitrate/resolution/codec/AudioStreamIndex/
    // SubtitleStreamIndex baked in by Jellyfin from the negotiated PlaybackInfo POST (full
    // DeviceProfile). SupportsDirectStream only means the container/codec COULD be remuxed —
    // it does NOT mean that's the method Jellyfin actually picked (audio channel downmix, our
    // bitrate cap, or subtitle burn-in can still force a real transcode). Checking that flag
    // first threw the negotiated URL away and fell back to an unnegotiated raw /master.m3u8
    // request with no DeviceProfile, which Jellyfin then guessed wildly on (an unwarranted
    // 416x234 downscale, confirmed in server logs) — always prefer TranscodingUrl when
    // Jellyfin gave us one; only build our own URL if it genuinely didn't.
    if (source.TranscodingUrl) {
      return resolveMediaUrl(source.TranscodingUrl);
    }
    // Defense-in-depth: if we ever land here with Auto quality (no explicit cap), don't send
    // an unbounded transcode request — fall back to the same safe 20Mbps ceiling PlaybackInfo
    // now uses (see jellyfin.ts:getPlaybackInfo for why 100Mbps here reopened the 500 crash).
    return getStreamUrl(id, user.AccessToken, source.Id, playSessionId, quality.maxStreamingBitrate ?? 20_000_000, audioIndex, subtitleIndex);
  };

  return (
    <div className="flex min-h-[100dvh] flex-col bg-[#050607]">
      <div
        className="flex min-h-14 flex-shrink-0 items-center gap-3 border-b border-border/60 bg-[#050607] px-4"
        style={{
          paddingTop: 'env(safe-area-inset-top)',
          paddingLeft: 'max(1rem, env(safe-area-inset-left))',
          paddingRight: 'max(1rem, env(safe-area-inset-right))',
        }}
      >
        <Link
          to={backHref}
          className="flex h-9 items-center gap-2 rounded px-2 text-sm text-ink hover:text-accent"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Back
        </Link>
        <h1 className="truncate text-sm font-semibold text-ink">{title}</h1>

        {item?.Type === 'Episode' && (
          <div className="ml-auto flex items-center gap-1">
            <button
              onClick={() => prevEpisode && goToEpisode(prevEpisode.Id)}
              disabled={!prevEpisode}
              aria-label="Previous episode"
              className="flex h-9 w-9 items-center justify-center rounded text-ink hover:text-accent disabled:opacity-30 disabled:hover:text-ink"
            >
              <SkipBack className="h-4 w-4" />
            </button>
            <button
              onClick={() => playerRef.current?.openEpisodeList()}
              aria-label="Episode list"
              className="flex h-9 w-9 items-center justify-center rounded text-ink hover:text-accent"
            >
              <ListVideo className="h-4 w-4" />
            </button>
            <button
              onClick={() => nextEpisode && goToEpisode(nextEpisode.Id)}
              disabled={!nextEpisode}
              aria-label="Next episode"
              className="flex h-9 w-9 items-center justify-center rounded text-ink hover:text-accent disabled:opacity-30 disabled:hover:text-ink"
            >
              <SkipForward className="h-4 w-4" />
            </button>
          </div>
        )}
      </div>

      <div className="flex flex-1 items-center justify-center overflow-hidden">
        {error ? (
          <div className="flex max-w-md flex-col items-center gap-3 px-6 text-center">
            <p className="text-lg font-semibold text-ink">Couldn&rsquo;t play {title}</p>
            <p className="text-sm text-muted">{error}</p>
            <div className="mt-2 flex gap-3">
              <Link
                to={backHref}
                className="flex h-11 items-center rounded-lg bg-surface px-5 text-sm font-semibold text-ink hover:bg-surfaceHover"
              >
                Back to details
              </Link>
              <button
                onClick={() => load(quality.maxStreamingBitrate)}
                className="flex h-11 items-center rounded-lg bg-accent px-5 text-sm font-semibold text-background hover:bg-accentHover"
              >
                Try again
              </button>
            </div>
          </div>
        ) : loading || !item || !source ? (
          <SkeletonPlayer />
        ) : (
          // calc() needs spaces around the minus operator to parse at all — the previous
          // `calc(100vh-56px)` (no spaces) was invalid CSS and silently never applied, and
          // 100vh itself is the wrong unit on mobile (sized off the LARGEST viewport, i.e.
          // with the browser chrome hidden, so it overshoots when the address bar is visible —
          // most pronounced on iOS Safari). 100dvh tracks the actual visible viewport.
          <div className="aspect-video max-h-[calc(100dvh_-_56px)] w-full">
            <VideoPlayer
              ref={playerRef}
              src={buildSrc()}
              itemId={id!}
              token={user!.AccessToken}
              mediaSourceId={source.Id}
              playSessionId={playSessionId}
              streams={item.MediaStreams || []}
              chapters={item.Chapters || []}
              trickplayInfo={selectTrickplayResolution(item.Trickplay?.[source.Id])}
              startPositionTicks={resumeTicks ?? item.UserData?.PlaybackPositionTicks}
              poster={getImageUrl(item.Id, 'Primary', { maxWidth: 1280 })}
              qualityOptions={QUALITY_OPTIONS}
              selectedQuality={quality}
              onQualityChange={handleQualityChange}
              selectedAudioIndex={audioIndex}
              onAudioChange={handleAudioChange}
              selectedSubtitleIndex={subtitleIndex}
              onSubtitleChange={handleSubtitleChange}
              nextUp={nextUp}
              onPlayNext={() => nextEpisode && goToEpisode(nextEpisode.Id)}
              episodes={episodes}
              currentEpisodeId={id}
              onSelectEpisode={goToEpisode}
              hasPrevEpisode={Boolean(prevEpisode)}
              hasNextEpisode={Boolean(nextEpisode)}
              onPrevEpisode={() => prevEpisode && goToEpisode(prevEpisode.Id)}
              onNextEpisode={() => nextEpisode && goToEpisode(nextEpisode.Id)}
              onFatalError={handleFatalError}
            />
          </div>
        )}
      </div>
    </div>
  );
}
