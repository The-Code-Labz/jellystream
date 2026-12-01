import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import Hls from 'hls.js';
import { Check, ListVideo, Maximize, Minimize, Pause, Play, SkipBack, SkipForward, Volume2, VolumeX, X } from 'lucide-react';
import { getImageUrl, getTrickplayTileUrl, reportPlaybackStart, reportProgress } from '@/lib/jellyfin';
import { handleImageError } from '@/lib/imageRetry';
import type { ChapterInfo, JellyfinItem, MediaStream, TrickplayInfo } from '@/lib/types';

export interface QualityOption {
  label: string;
  maxStreamingBitrate?: number;
}

export interface NextUpInfo {
  id: string;
  title: string;
  subtitle?: string;
  image?: string;
}

const NEXT_UP_THRESHOLD_SECONDS = 30;
const NEXT_UP_COUNTDOWN_SECONDS = 15;
const CONTROLS_HIDE_DELAY_MS = 3000;

// Volume/mute are user preferences, not per-episode playback state — persisted so they stay
// put across episode navigation, quality/audio/subtitle-triggered reloads (which tear down and
// recreate the Hls instance against the same <video>), and even full page reloads. Previously
// these were plain useState(1)/useState(false) with nothing restoring them onto the <video>
// element after each reload, so every settings change or episode switch silently fell back to
// 100% unmuted regardless of what the viewer had actually set.
const VOLUME_STORAGE_KEY = 'jellystream:volume';
const MUTED_STORAGE_KEY = 'jellystream:muted';

function loadStoredVolume(): number {
  if (typeof window === 'undefined') return 1;
  const parsed = parseFloat(window.localStorage.getItem(VOLUME_STORAGE_KEY) ?? '');
  return Number.isFinite(parsed) ? Math.min(Math.max(parsed, 0), 1) : 1;
}

function loadStoredMuted(): boolean {
  if (typeof window === 'undefined') return false;
  return window.localStorage.getItem(MUTED_STORAGE_KEY) === 'true';
}

interface VideoPlayerProps {
  src: string;
  itemId: string;
  token: string;
  mediaSourceId?: string;
  playSessionId?: string;
  streams?: MediaStream[];
  chapters?: ChapterInfo[];
  trickplayInfo?: TrickplayInfo | null;
  startPositionTicks?: number;
  poster?: string;
  qualityOptions?: QualityOption[];
  selectedQuality?: QualityOption;
  onQualityChange?: (option: QualityOption) => void;
  selectedAudioIndex?: number;
  onAudioChange?: (index: number) => void;
  selectedSubtitleIndex?: number;
  onSubtitleChange?: (index: number | undefined) => void;
  nextUp?: NextUpInfo | null;
  onPlayNext?: () => void;
  // Episode navigation — rendered INSIDE this component's own container (and therefore inside
  // both real and pseudo fullscreen) so prev/next/episode-list stay reachable on mobile fullscreen,
  // where anything living outside the fullscreen element is unreachable/invisible by design.
  episodes?: JellyfinItem[];
  currentEpisodeId?: string;
  onSelectEpisode?: (id: string) => void;
  hasPrevEpisode?: boolean;
  hasNextEpisode?: boolean;
  onPrevEpisode?: () => void;
  onNextEpisode?: () => void;
  // Fires once in-player HLS recovery has been retried past a sane cap against the SAME
  // transcode session. See the comment at the ERROR handler below for why this exists.
  onFatalError?: () => void;
}

export interface VideoPlayerHandle {
  getCurrentTime: () => number;
  openEpisodeList: () => void;
}

export const VideoPlayer = forwardRef<VideoPlayerHandle, VideoPlayerProps>(function VideoPlayer({
  src,
  itemId,
  token,
  mediaSourceId,
  playSessionId,
  streams = [],
  chapters = [],
  trickplayInfo,
  startPositionTicks,
  poster,
  qualityOptions = [],
  selectedQuality,
  onQualityChange,
  selectedAudioIndex,
  onAudioChange,
  selectedSubtitleIndex,
  onSubtitleChange,
  nextUp,
  onPlayNext,
  episodes = [],
  currentEpisodeId,
  onSelectEpisode,
  hasPrevEpisode,
  hasNextEpisode,
  onPrevEpisode,
  onNextEpisode,
  onFatalError,
}, ref) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const seekBarRef = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(loadStoredMuted);
  const [progress, setProgress] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(loadStoredVolume);
  // Mirrors volume/muted without retriggering the [src] HLS-setup effect below — that effect
  // must re-apply the persisted volume to the freshly (re)created <video>/Hls pairing on every
  // episode switch or settings-triggered reload, but it should NOT rerun just because the
  // viewer nudged the volume slider mid-playback.
  const volumeRef = useRef(volume);
  const mutedRef = useRef(muted);
  volumeRef.current = volume;
  mutedRef.current = muted;
  const [fullscreen, setFullscreen] = useState(false);
  // CSS-based fullscreen fallback for browsers with no Fullscreen API on arbitrary elements
  // (iOS Safari). Using this instead of video.webkitEnterFullscreen() keeps our entire custom
  // control layer (seek bar, episode nav, drawer, trickplay) usable — native iOS fullscreen
  // hands off to Apple's own player chrome and makes all of that completely inaccessible.
  const [pseudoFullscreen, setPseudoFullscreen] = useState(false);
  const [showEpisodeList, setShowEpisodeList] = useState(false);
  // For long-running series the episode list can be hundreds of entries — it previously always
  // opened scrolled to the top (season 1, episode 1), forcing a manual scroll to find whatever
  // episode is actually playing. Scrolled into view on open instead.
  const currentEpisodeItemRef = useRef<HTMLLIElement>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const [previewTime, setPreviewTime] = useState<number | null>(null);
  const [previewRatio, setPreviewRatio] = useState(0);
  const [showNextUp, setShowNextUp] = useState(false);
  const [nextUpCountdown, setNextUpCountdown] = useState(NEXT_UP_COUNTDOWN_SECONDS);
  const [controlsVisible, setControlsVisible] = useState(true);
  const hlsRef = useRef<Hls | null>(null);
  const dismissedNextUpRef = useRef(false);
  const nextUpFiredRef = useRef(false);
  const hideTimerRef = useRef<number | null>(null);
  const hoveringControlsRef = useRef(false);
  const scrubbingRef = useRef(false);
  const playingRef = useRef(false);
  // How many times we've recovered a fatal HLS error against the CURRENT transcode session
  // (same src/PlaySessionId), reset to 0 on every real fragment that actually buffers. Without
  // a cap, PR #10's startLoad()/recoverMediaError() retry loop runs forever against a session
  // Jellyfin's own ffmpeg kill-timer may have already torn down server-side (confirmed in past
  // server logs: "Transcoding kill timer... Killing transcoding") — no amount of re-requesting
  // a dead session's segments ever succeeds, so playback just hangs indefinitely with no visible
  // error, which is exactly the "stuck, transcoding never starts" symptom. Once the cap is hit we
  // stop retrying in-place and hand off to onFatalError so Watch.tsx can re-run PlaybackInfo and
  // get a genuinely new session instead of hammering the old one.
  const fatalRetryCountRef = useRef(0);

  const audioStreams = streams.filter((s) => s.Type === 'Audio');
  const subtitleStreams = streams.filter((s) => s.Type === 'Subtitle');

  // Exposes the live playback position to the parent so it can be preserved across a
  // quality/audio/subtitle change, which requires tearing down and reloading this <video>.
  useImperativeHandle(ref, () => ({
    getCurrentTime: () => videoRef.current?.currentTime ?? 0,
    openEpisodeList: () => setShowEpisodeList(true),
  }));

  // Jump the drawer's scroll position to the episode actually playing as soon as it opens,
  // instead of always landing on the top of the list (season 1, episode 1). Deferred a tick
  // since the drawer (and therefore the <li> ref) only mounts once showEpisodeList flips true.
  useEffect(() => {
    if (!showEpisodeList) return;
    const raf = requestAnimationFrame(() => {
      currentEpisodeItemRef.current?.scrollIntoView({ block: 'center', behavior: 'auto' });
    });
    return () => cancelAnimationFrame(raf);
  }, [showEpisodeList, currentEpisodeId]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !src) return;

    // Re-apply the persisted volume/mute to this (re)created <video>/Hls pairing — this effect
    // reruns on every episode switch and every quality/audio/subtitle change, each of which
    // tears down and rebuilds the Hls instance against the same element. Without this, those
    // reloads were the moment volume/mute silently fell back to whatever the bare `<video>`
    // element defaults to.
    video.volume = volumeRef.current;
    video.muted = mutedRef.current;

    if (Hls.isSupported()) {
      const hls = new Hls({
        // capLevelToPlayerSize caps ABR level selection to the <video> element's CSS pixel
        // size (times devicePixelRatio) rather than actual bandwidth — in a non-fullscreen/
        // small player it silently locks onto a lower-resolution rendition, which the browser
        // then upscales, producing exactly the "jagged/aliased, worse than the bitrate should
        // look" artifacts reported. Disabled so level selection is bandwidth-driven only,
        // matching how native Jellyfin clients behave.
        capLevelToPlayerSize: false,
        maxBufferLength: 60,
        // Jellyfin's HLS segments are generated on-demand by the transcoder, not served from a
        // pre-made file — ffmpeg can genuinely take longer than hls.js's 20s default on a cold
        // start, after a seek far ahead, or under momentary server load. Give it more runway and
        // more retries before giving up, instead of calling a transient stall "fatal".
        fragLoadingTimeOut: 40_000,
        fragLoadingMaxRetry: 8,
        manifestLoadingTimeOut: 40_000,
        manifestLoadingMaxRetry: 6,
        levelLoadingTimeOut: 40_000,
      });
      hls.loadSource(src);
      hls.attachMedia(video);
      fatalRetryCountRef.current = 0;
      const FATAL_RETRY_CAP = 3;
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (startPositionTicks) {
          video.currentTime = startPositionTicks / 10_000_000;
        }
      });
      // A fragment that actually buffered proves this session is alive again — stop counting
      // older failures against it.
      hls.on(Hls.Events.FRAG_BUFFERED, () => {
        fatalRetryCountRef.current = 0;
      });
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (!data.fatal) return;
        // eslint-disable-next-line no-console
        console.error('HLS fatal error', data.type, data.details);
        // This handler previously only logged fatal errors — it never actually recovered from
        // them, contrary to hls.js's own documented contract (API.md "Error handling"). Any
        // transient network blip (a slow transcode segment, a dropped request) that exhausted
        // hls.js's internal retries was treated as fatal and just killed playback dead with a
        // frozen frame/black screen — no further loads were ever attempted. That silent-death
        // behavior is what reports as "sometimes it just stops playing for no reason".
        //
        // But retrying unconditionally forever (as introduced then) is its own bug: if Jellyfin
        // already killed this transcode job server-side, every retry just re-requests a dead
        // session and times out again — the player looks "stuck" forever instead of either
        // recovering or failing visibly. Cap it, then hand off to onFatalError.
        fatalRetryCountRef.current += 1;
        if (fatalRetryCountRef.current > FATAL_RETRY_CAP) {
          hls.destroy();
          onFatalError?.();
          return;
        }
        switch (data.type) {
          case Hls.ErrorTypes.NETWORK_ERROR:
            hls.startLoad();
            break;
          case Hls.ErrorTypes.MEDIA_ERROR:
            hls.recoverMediaError();
            break;
          default:
            // Unrecoverable within hls.js itself (e.g. a genuine mux/key-system failure) —
            // tear down and build a fresh Hls instance against the same source/video rather
            // than leaving a dead player on screen with no further attempts.
            hls.destroy();
            const fresh = new Hls({ capLevelToPlayerSize: false, maxBufferLength: 60 });
            fresh.loadSource(src);
            fresh.attachMedia(video);
            hlsRef.current = fresh;
            break;
        }
      });
      hlsRef.current = hls;
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = src;
      if (startPositionTicks) video.currentTime = startPositionTicks / 10_000_000;
    }

    return () => {
      hlsRef.current?.destroy();
      hlsRef.current = null;
    };
  }, [src, startPositionTicks]);

  // Progress (and therefore UserData.LastPlayedDate, which "Continue Watching" is sorted by)
  // previously only updated on a 30s interval while actively playing, and NEVER flushed on
  // pause/navigate-away/unmount. Stopping before the first 30s tick — or just pausing and
  // leaving — meant the server's LastPlayedDate stayed stale from whatever session last
  // happened to land on a tick, independent of actual recency. That's what produced
  // "Continue Watching" ordering that looked randomly out of sync. Now flushed immediately
  // on play/pause/seek and on unmount/tab-hide, not just every 30s.
  //
  // Also: `LastPlayedDate` is ONLY ever written by Jellyfin's `/Sessions/Playing` (playback
  // START) endpoint — `/Sessions/Playing/Progress` never touches it, verified against the
  // server source. We previously only called Progress, so no matter how promptly it flushed,
  // LastPlayedDate was never set at all for anything played through this app. `reportStart`
  // below fires once per session (guarded by `startReported`) alongside the first flush.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !playSessionId) return;

    let startReported = false;
    const reportStart = () => {
      if (startReported || video.currentTime <= 0) return;
      startReported = true;
      reportPlaybackStart(token, itemId, video.currentTime * 10_000_000, playSessionId, mediaSourceId);
    };

    const flush = (played = false, keepalive = false) => {
      if (video.currentTime <= 0) return;
      reportStart();
      reportProgress(
        token,
        itemId,
        video.currentTime * 10_000_000,
        played || video.currentTime >= video.duration - 5,
        playSessionId,
        mediaSourceId,
        keepalive
      ).catch(() => null);
    };

    const onPlay = () => flush();
    const onPause = () => flush();
    const onSeeked = () => flush();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush(false, true);
    };

    video.addEventListener('play', onPlay);
    video.addEventListener('pause', onPause);
    video.addEventListener('seeked', onSeeked);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onVisibility);

    // Initial flush so LastPlayedDate updates the moment this session starts, not 30s later.
    flush();

    const interval = setInterval(() => {
      if (video.currentTime > 0 && !video.paused) flush();
    }, 30_000);

    return () => {
      clearInterval(interval);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('seeked', onSeeked);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onVisibility);
      // Final flush on unmount (episode switch, navigate away, quality/track reload) so the
      // exact stop position and a fresh LastPlayedDate are recorded, not just the last tick.
      flush(false, true);
    };
  }, [itemId, token, playSessionId, mediaSourceId]);

  // Reset "up next" state whenever we load a new source (i.e. a different episode).
  useEffect(() => {
    setShowNextUp(false);
    setNextUpCountdown(NEXT_UP_COUNTDOWN_SECONDS);
    dismissedNextUpRef.current = false;
    nextUpFiredRef.current = false;
  }, [src]);

  const playNextNow = () => {
    if (nextUpFiredRef.current) return;
    nextUpFiredRef.current = true;
    onPlayNext?.();
  };

  const dismissNextUp = () => {
    dismissedNextUpRef.current = true;
    setShowNextUp(false);
  };

  // Reveal the up-next card once we're within the last NEXT_UP_THRESHOLD_SECONDS of playback.
  useEffect(() => {
    if (!nextUp || dismissedNextUpRef.current || nextUpFiredRef.current || showNextUp) return;
    if (duration > 0 && duration - progress <= NEXT_UP_THRESHOLD_SECONDS) {
      setShowNextUp(true);
    }
  }, [progress, duration, nextUp, showNextUp]);

  // Auto-advance countdown once the up-next card is showing.
  useEffect(() => {
    if (!showNextUp) return;
    const interval = setInterval(() => {
      setNextUpCountdown((c) => {
        if (c <= 1) {
          playNextNow();
          return 0;
        }
        return c - 1;
      });
    }, 1000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showNextUp]);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      // play() returns a promise that rejects with AbortError if a pause()/new load() interrupts
      // it before it resolves — expected browser behavior (e.g. rapid click, or a quality/track
      // switch's reload landing mid-request), not a real failure. Swallow it so it doesn't spam
      // the console as an uncaught rejection; a genuine playback failure still surfaces via the
      // HLS error handler or the <video> element's own `error` event.
      video.play().catch(() => null);
      setPlaying(true);
    } else {
      video.pause();
      setPlaying(false);
    }
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
    window.localStorage.setItem(MUTED_STORAGE_KEY, String(video.muted));
  };

  const fullscreenActive = fullscreen || pseudoFullscreen;

  // Best-effort landscape lock — supported on some Android browsers while fullscreen, silently
  // ignored (not supported at all on iOS Safari for web content, and requires fullscreen/PWA
  // context on Android) so this is pure enhancement, never load-bearing.
  const lockLandscape = () => {
    try {
      const orientation = (screen as unknown as { orientation?: { lock?: (o: string) => Promise<void> } }).orientation;
      orientation?.lock?.('landscape')?.catch(() => null);
    } catch {
      /* no-op: Screen Orientation API unsupported */
    }
  };
  const unlockOrientation = () => {
    try {
      (screen as unknown as { orientation?: { unlock?: () => void } }).orientation?.unlock?.();
    } catch {
      /* no-op */
    }
  };

  const toggleFullscreen = () => {
    const container = containerRef.current;
    if (!container) return;

    if (fullscreenActive) {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => null);
      setPseudoFullscreen(false);
      unlockOrientation();
      return;
    }

    if (typeof container.requestFullscreen === 'function') {
      container
        .requestFullscreen()
        .then(() => {
          setFullscreen(true);
          lockLandscape();
        })
        .catch(() => {
          // Real Fullscreen API exists but was rejected (permissions policy, etc.) — fall back
          // to the CSS pseudo-fullscreen so the user still gets a usable fullscreen experience.
          setPseudoFullscreen(true);
          lockLandscape();
        });
    } else {
      // iOS Safari (and any UA without Fullscreen API on arbitrary elements): CSS pseudo-fullscreen.
      setPseudoFullscreen(true);
      lockLandscape();
    }
  };

  useEffect(() => {
    const onFsChange = () => {
      const active = !!document.fullscreenElement;
      setFullscreen(active);
      if (!active) unlockOrientation();
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Lock body scroll while CSS pseudo-fullscreen is active (position:fixed alone doesn't stop
  // the page behind it from scrolling on touch devices).
  useEffect(() => {
    if (!pseudoFullscreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [pseudoFullscreen]);

  // Netflix-style auto-hide: keep refs in sync so the hide timer always reads current state.
  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);
  useEffect(() => {
    scrubbingRef.current = scrubbing;
  }, [scrubbing]);

  const showControls = () => {
    setControlsVisible(true);
    if (hideTimerRef.current) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    if (playingRef.current && !scrubbingRef.current && !hoveringControlsRef.current) {
      hideTimerRef.current = window.setTimeout(() => {
        setControlsVisible(false);
      }, CONTROLS_HIDE_DELAY_MS);
    }
  };

  // Show controls (and restart/cancel the hide timer) whenever play state changes:
  // pausing reveals them and keeps them visible; resuming kicks off the auto-hide countdown.
  useEffect(() => {
    showControls();
    return () => {
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing]);

  // Reveal controls on any mouse movement, tap, or click over the player; re-arms the hide timer.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const handleActivity = () => showControls();
    container.addEventListener('mousemove', handleActivity);
    container.addEventListener('touchstart', handleActivity);
    container.addEventListener('click', handleActivity);
    return () => {
      container.removeEventListener('mousemove', handleActivity);
      container.removeEventListener('touchstart', handleActivity);
      container.removeEventListener('click', handleActivity);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleControlsMouseEnter = () => {
    hoveringControlsRef.current = true;
    if (hideTimerRef.current) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    setControlsVisible(true);
  };

  const handleControlsMouseLeave = () => {
    hoveringControlsRef.current = false;
    showControls();
  };

  const seekTo = (time: number) => {
    const video = videoRef.current;
    if (!video || !isFinite(video.duration)) return;
    const clamped = Math.min(Math.max(time, 0), video.duration);
    video.currentTime = clamped;
    setProgress(clamped);
  };

  const seekBy = (delta: number) => {
    const video = videoRef.current;
    if (!video) return;
    seekTo(video.currentTime + delta);
  };

  const changeVolume = (delta: number) => {
    const video = videoRef.current;
    if (!video) return;
    const next = Math.min(Math.max(video.volume + delta, 0), 1);
    video.volume = next;
    setVolume(next);
    window.localStorage.setItem(VOLUME_STORAGE_KEY, String(next));
    if (next > 0 && video.muted) {
      video.muted = false;
      setMuted(false);
      window.localStorage.setItem(MUTED_STORAGE_KEY, 'false');
    }
  };

  const ratioFromClientX = (clientX: number) => {
    const bar = seekBarRef.current;
    if (!bar) return 0;
    const rect = bar.getBoundingClientRect();
    return Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
  };

  const timeFromClientX = (clientX: number) => {
    const video = videoRef.current;
    if (!video || !isFinite(video.duration)) return 0;
    return ratioFromClientX(clientX) * video.duration;
  };

  const updatePreview = (clientX: number) => {
    const video = videoRef.current;
    if (!video || !isFinite(video.duration) || !video.duration) return;
    setPreviewRatio(ratioFromClientX(clientX));
    setPreviewTime(ratioFromClientX(clientX) * video.duration);
  };

  const handleSeekPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    // Capture the pointer so drag tracking survives layout/compositing changes (e.g. the
    // fullscreen transition) instead of relying solely on event bubbling.
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setScrubbing(true);
    seekTo(timeFromClientX(e.clientX));
    updatePreview(e.clientX);
  };

  const handleSeekPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    updatePreview(e.clientX);
  };

  const handleSeekPointerLeave = () => {
    if (!scrubbing) setPreviewTime(null);
  };

  useEffect(() => {
    if (!scrubbing) return;
    const onMove = (e: PointerEvent) => {
      seekTo(timeFromClientX(e.clientX));
      updatePreview(e.clientX);
    };
    const onUp = () => {
      setScrubbing(false);
      setPreviewTime(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrubbing]);

  // Trickplay preview thumbnail for the hovered/scrubbed position, using Jellyfin's tile-grid layout.
  const trickplayPreview = (() => {
    if (previewTime === null || !trickplayInfo || !mediaSourceId) return null;
    const currentTimeMs = previewTime * 1000;
    const currentTile = Math.floor(currentTimeMs / trickplayInfo.Interval);
    const tileSize = trickplayInfo.TileWidth * trickplayInfo.TileHeight;
    const tileIndex = Math.floor(currentTile / tileSize);
    const tileOffset = currentTile % tileSize;
    const offsetX = -(tileOffset % trickplayInfo.TileWidth) * trickplayInfo.Width;
    const offsetY = -Math.floor(tileOffset / trickplayInfo.TileWidth) * trickplayInfo.Height;
    return {
      url: getTrickplayTileUrl(itemId, token, mediaSourceId, trickplayInfo.Width, tileIndex),
      offsetX,
      offsetY,
      width: trickplayInfo.Width,
      height: trickplayInfo.Height,
    };
  })();

  const previewChapterName = (() => {
    if (previewTime === null || chapters.length === 0) return '';
    const positionTicks = previewTime * 10_000_000;
    let name = '';
    for (const chapter of chapters) {
      if (positionTicks < chapter.StartPositionTicks) break;
      name = chapter.Name || '';
    }
    return name;
  })();

  // Keyboard hotkeys: space/k play-pause, arrows/j/l seek, up/down volume, m mute, f fullscreen.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (!containerRef.current) return;

      showControls();

      switch (e.key) {
        case ' ':
        case 'k':
          e.preventDefault();
          togglePlay();
          break;
        case 'ArrowRight':
          e.preventDefault();
          seekBy(5);
          break;
        case 'ArrowLeft':
          e.preventDefault();
          seekBy(-5);
          break;
        case 'l':
          e.preventDefault();
          seekBy(10);
          break;
        case 'j':
          e.preventDefault();
          seekBy(-10);
          break;
        case 'ArrowUp':
          e.preventDefault();
          changeVolume(0.05);
          break;
        case 'ArrowDown':
          e.preventDefault();
          changeVolume(-0.05);
          break;
        case 'm':
          e.preventDefault();
          toggleMute();
          break;
        case 'f':
          e.preventDefault();
          toggleFullscreen();
          break;
        default:
          break;
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onTimeUpdate = () => {
    const video = videoRef.current;
    if (!video || scrubbing) return;
    setProgress(video.currentTime);
    setDuration(video.duration || 0);
  };

  const formatTime = (sec: number) => {
    if (!isFinite(sec) || sec < 0) return '0:00';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    return `${m}:${s.toString().padStart(2, '0')}`;
  };

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      className={`group relative bg-black outline-none ${
        pseudoFullscreen ? 'fixed inset-0 z-[999] h-[100dvh] w-screen' : 'h-full w-full'
      } ${!controlsVisible && playing ? 'cursor-none' : ''}`}
    >
      <video
        ref={videoRef}
        poster={poster}
        className="h-full w-full cursor-pointer object-contain"
        onClick={togglePlay}
        onTimeUpdate={onTimeUpdate}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          if (nextUp) playNextNow();
        }}
        playsInline
        disablePictureInPicture
      />

      {nextUp && showNextUp && (
        <div
          className="absolute bottom-24 z-20 w-[calc(100vw-2rem)] max-w-72 rounded-lg bg-[#141414] p-3 shadow-2xl ring-1 ring-white/10 sm:w-80 sm:max-w-none"
          style={{ right: 'max(1rem, env(safe-area-inset-right))' }}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wide text-muted">Next Episode</span>
            <button onClick={dismissNextUp} aria-label="Dismiss next episode" className="text-white/60 hover:text-white">
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="mt-2 flex gap-3">
            {nextUp.image && (
              <img src={nextUp.image} alt="" className="h-16 w-28 flex-shrink-0 rounded object-cover" />
            )}
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-white">{nextUp.title}</p>
              {nextUp.subtitle && <p className="truncate text-xs text-white/60">{nextUp.subtitle}</p>}
            </div>
          </div>
          <button
            onClick={playNextNow}
            className="mt-3 flex h-9 w-full items-center justify-center gap-2 rounded bg-white text-sm font-semibold text-black hover:bg-white/90"
          >
            <SkipForward className="h-4 w-4 fill-black" /> Play now ({nextUpCountdown}s)
          </button>
        </div>
      )}

      <div
        onMouseEnter={handleControlsMouseEnter}
        onMouseLeave={handleControlsMouseLeave}
        className={`player-controls absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/90 via-black/50 to-transparent p-4 transition-opacity duration-220 ${
          controlsVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
        style={{
          paddingBottom: 'max(1rem, env(safe-area-inset-bottom))',
          paddingLeft: 'max(1rem, env(safe-area-inset-left))',
          paddingRight: 'max(1rem, env(safe-area-inset-right))',
        }}
      >
        <div
          ref={seekBarRef}
          onPointerDown={handleSeekPointerDown}
          onPointerMove={handleSeekPointerMove}
          onPointerLeave={handleSeekPointerLeave}
          role="slider"
          aria-label="Seek"
          aria-valuemin={0}
          aria-valuemax={duration}
          aria-valuenow={progress}
          className="group/seek relative mb-3 h-1 cursor-pointer rounded bg-white/20 py-3 touch-none"
          style={{ marginTop: '-8px' }}
        >
          {previewTime !== null && (
            <div
              className="pointer-events-none absolute bottom-full z-10 mb-2 -translate-x-1/2 overflow-hidden rounded bg-black shadow-xl ring-1 ring-white/20"
              style={{
                left: `${Math.min(Math.max(previewRatio * 100, 6), 94)}%`,
                width: trickplayPreview ? trickplayPreview.width : undefined,
              }}
            >
              {trickplayPreview && (
                <div
                  style={{
                    width: trickplayPreview.width,
                    height: trickplayPreview.height,
                    backgroundImage: `url('${trickplayPreview.url}')`,
                    backgroundPositionX: trickplayPreview.offsetX,
                    backgroundPositionY: trickplayPreview.offsetY,
                  }}
                />
              )}
              <div className="px-2 py-1 text-center text-[11px] font-medium text-white">
                {previewChapterName && <div className="truncate text-white/70">{previewChapterName}</div>}
                {formatTime(previewTime)}
              </div>
            </div>
          )}

          {chapters.map((chapter, i) => {
            const ratio = duration ? chapter.StartPositionTicks / 10_000_000 / duration : 0;
            if (i === 0 || ratio <= 0 || ratio >= 1) return null;
            return (
              <div
                key={chapter.StartPositionTicks}
                className="pointer-events-none absolute top-0 h-1 w-px bg-black/50"
                style={{ left: `${ratio * 100}%` }}
              />
            );
          })}

          <div className="pointer-events-none h-1 w-full rounded bg-white/20">
            <div
              className="h-full rounded bg-accent"
              style={{ width: `${duration ? (progress / duration) * 100 : 0}%` }}
            />
          </div>
          <div
            className="pointer-events-none absolute top-1/2 h-3 w-3 -translate-y-1/2 -translate-x-1/2 rounded-full bg-accent opacity-0 group-hover/seek:opacity-100"
            style={{ left: `${duration ? (progress / duration) * 100 : 0}%` }}
          />
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-1">
          <div className="flex items-center gap-1">
            <button
              onClick={togglePlay}
              aria-label={playing ? 'Pause' : 'Play'}
              className="flex h-11 w-11 items-center justify-center text-white hover:text-accent"
            >
              {playing ? <Pause className="h-6 w-6 fill-white" /> : <Play className="h-6 w-6 fill-white" />}
            </button>

            <button
              onClick={toggleMute}
              aria-label={muted ? 'Unmute' : 'Mute'}
              className="flex h-11 w-11 items-center justify-center text-white hover:text-accent"
            >
              {muted ? <VolumeX className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />}
            </button>

            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                if (videoRef.current) {
                  videoRef.current.volume = v;
                  // Previously only the `muted` React state was cleared here — the <video>
                  // element's own `.muted` DOM property was left untouched, so dragging the
                  // slider up from a muted state updated the UI but not the actual audio.
                  if (v > 0) videoRef.current.muted = false;
                }
                setVolume(v);
                window.localStorage.setItem(VOLUME_STORAGE_KEY, String(v));
                if (v > 0) {
                  setMuted(false);
                  window.localStorage.setItem(MUTED_STORAGE_KEY, 'false');
                }
              }}
              aria-label="Volume"
              // Hidden below sm: on touch devices volume is controlled by hardware buttons,
              // and the extra 96px here is exactly what starves room for the track selectors.
              className="hidden w-24 accent-accent sm:block"
            />

            <span className="pl-1 text-xs text-white/90">
              {formatTime(progress)} / {formatTime(duration)}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:ml-auto sm:flex-nowrap">
            {qualityOptions.length > 1 && (
              <select
                value={selectedQuality?.label ?? qualityOptions[0].label}
                onChange={(e) => {
                  const next = qualityOptions.find((q) => q.label === e.target.value);
                  if (next) onQualityChange?.(next);
                }}
                aria-label="Resolution"
                className="h-9 max-w-[110px] rounded border border-white/20 bg-black/70 px-2 text-xs text-white sm:max-w-none"
              >
                {qualityOptions.map((q) => (
                  <option key={q.label} value={q.label}>{q.label}</option>
                ))}
              </select>
            )}

            {audioStreams.length > 1 && (
              <select
                value={selectedAudioIndex ?? audioStreams[0]?.Index}
                onChange={(e) => onAudioChange?.(Number(e.target.value))}
                aria-label="Audio track"
                className="h-9 max-w-[130px] rounded border border-white/20 bg-black/70 px-2 text-xs text-white sm:max-w-none"
              >
                {audioStreams.map((s) => (
                  <option key={s.Index} value={s.Index}>{s.DisplayTitle || s.Language || `Audio ${s.Index}`}</option>
                ))}
              </select>
            )}

            {subtitleStreams.length > 0 && (
              <select
                value={selectedSubtitleIndex ?? ''}
                onChange={(e) => onSubtitleChange?.(e.target.value === '' ? undefined : Number(e.target.value))}
                aria-label="Subtitles"
                className="h-9 max-w-[130px] rounded border border-white/20 bg-black/70 px-2 text-xs text-white sm:max-w-none"
              >
                <option value="">Subtitles off</option>
                {subtitleStreams.map((s) => (
                  <option key={s.Index} value={s.Index}>{s.DisplayTitle || s.Language || `Subtitle ${s.Index}`}</option>
                ))}
              </select>
            )}

            {episodes.length > 0 && (
              <div className="flex items-center gap-1 border-l border-white/15 pl-1">
                <button
                  onClick={onPrevEpisode}
                  disabled={!hasPrevEpisode}
                  aria-label="Previous episode"
                  className="flex h-11 w-11 items-center justify-center text-white hover:text-accent disabled:opacity-30 disabled:hover:text-white"
                >
                  <SkipBack className="h-4 w-4" />
                </button>
                <button
                  onClick={() => setShowEpisodeList(true)}
                  aria-label="Episode list"
                  className="flex h-11 w-11 items-center justify-center text-white hover:text-accent"
                >
                  <ListVideo className="h-4 w-4" />
                </button>
                <button
                  onClick={onNextEpisode}
                  disabled={!hasNextEpisode}
                  aria-label="Next episode"
                  className="flex h-11 w-11 items-center justify-center text-white hover:text-accent disabled:opacity-30 disabled:hover:text-white"
                >
                  <SkipForward className="h-4 w-4" />
                </button>
              </div>
            )}

            <button
              onClick={toggleFullscreen}
              aria-label={fullscreenActive ? 'Exit fullscreen' : 'Enter fullscreen'}
              className="flex h-11 w-11 items-center justify-center text-white hover:text-accent"
            >
              {fullscreenActive ? <Minimize className="h-5 w-5" /> : <Maximize className="h-5 w-5" />}
            </button>
          </div>
        </div>
      </div>

      {showEpisodeList && (
        <div className="absolute inset-0 z-40 flex justify-end">
          <div className="absolute inset-0 bg-black/70" onClick={() => setShowEpisodeList(false)} />
          <div
            className="relative flex h-full w-full max-w-sm flex-col overflow-y-auto bg-[#0c0d0f] p-4 shadow-2xl"
            style={{
              paddingTop: 'max(1rem, env(safe-area-inset-top))',
              paddingBottom: 'max(1rem, env(safe-area-inset-bottom))',
            }}
          >
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold uppercase tracking-wide text-muted">Episodes</h2>
              <button onClick={() => setShowEpisodeList(false)} aria-label="Close episode list" className="text-white hover:text-accent">
                <X className="h-5 w-5" />
              </button>
            </div>
            <ul className="space-y-2">
              {episodes.map((ep) => (
                <li key={ep.Id} ref={ep.Id === currentEpisodeId ? currentEpisodeItemRef : undefined}>
                  <button
                    onClick={() => {
                      setShowEpisodeList(false);
                      onSelectEpisode?.(ep.Id);
                    }}
                    className={`flex w-full gap-3 rounded-lg p-2 text-left transition-colors duration-180 ${
                      ep.Id === currentEpisodeId ? 'bg-accent/15 ring-1 ring-accent/40' : 'bg-white/5 hover:bg-white/10'
                    }`}
                  >
                    <img
                      src={getImageUrl(ep.Id, 'Primary', { maxWidth: 200 })}
                      alt=""
                      loading="lazy"
                      className="h-14 w-24 flex-shrink-0 rounded object-cover"
                      onError={handleImageError}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1">
                        <p className="truncate text-sm font-semibold text-white">
                          {ep.IndexNumber != null ? `${ep.IndexNumber}. ` : ''}{ep.Name}
                        </p>
                        {ep.UserData?.Played && <Check className="h-3.5 w-3.5 flex-shrink-0 text-success" aria-label="Watched" />}
                      </div>
                      {ep.ParentIndexNumber != null && <p className="text-xs text-white/60">Season {ep.ParentIndexNumber}</p>}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
});
