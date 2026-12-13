"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FullscreenIcon, PauseIcon, PlayIcon, RetryIcon, VolumeIcon } from "@/components/Icons";
import { formatTime } from "./time";
import styles from "./VideoPlayer.module.css";

export interface PlayerLabels {
  player: string;
  play: string;
  pause: string;
  mute: string;
  unmute: string;
  volume: string;
  seek: string;
  fullscreen: string;
  exitFullscreen: string;
  loading: string;
  failed: string;
  retry: string;
  openFile: string;
}

interface Props {
  src: string;
  poster: string;
  label: string;
  t: PlayerLabels;
  /** Try to start playback on mount (the visitor just asked to open this video). */
  autoStart?: boolean;
}

type WebkitVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void; webkitDisplayingFullscreen?: boolean };

const HIDE_AFTER_MS = 2600;
const SEEK_STEP = 5;

/**
 * The site's video player: the native <video> element with a small set of
 * controls drawn to match the site. Every control reads from and writes to
 * the element itself, so what is shown is always the real media state.
 *
 * - Starts on open when the browser allows it; if autoplay with sound is
 *   refused, it waits on its play button instead.
 * - Controls stay visible while paused, while anything in them has focus and
 *   while the pointer is over them; during playback they fade after a pause
 *   in activity. A tap on the picture (touch) brings them back.
 * - Keys (when the player has focus): Space/K play, ←/→ seek, M mute,
 *   F full screen. The timeline always runs left to right, as media do.
 * - Full screen uses the player (so these controls stay); where only the
 *   video element can go full screen (iPhone), the native player takes over.
 * - The file is released when the player unmounts (closing the viewer or
 *   moving to another item).
 */
export function VideoPlayer({ src, poster, label, t, autoStart }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLVideoElement>(null);
  const hideTimer = useRef<number | undefined>(undefined);
  const [paused, setPaused] = useState(true);
  const [started, setStarted] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [fs, setFs] = useState(false);
  const [visible, setVisible] = useState(true);
  const [volumeSettable, setVolumeSettable] = useState(true);
  const hover = useRef(false);
  const lastPointer = useRef<string>("mouse");

  const v = () => ref.current as WebkitVideo | null;

  const keepVisible = useCallback(() => {
    setVisible(true);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => {
      const el = ref.current;
      const focusInside = wrap.current?.contains(document.activeElement) && document.activeElement !== wrap.current;
      if (el && !el.paused && !hover.current && !focusInside) setVisible(false);
    }, HIDE_AFTER_MS);
  }, []);

  const play = useCallback(() => {
    const el = v();
    if (!el) return;
    setStarted(true);
    el.play().catch((e: DOMException) => {
      // Autoplay refused (or the load failed): stay paused, with the play button on screen.
      if (e?.name === "NotAllowedError") setPaused(true);
    });
  }, []);

  const toggle = useCallback(() => {
    const el = v();
    if (!el) return;
    if (el.paused || el.ended) play();
    else el.pause();
  }, [play]);

  const seekBy = (d: number) => {
    const el = v();
    if (!el || !Number.isFinite(el.duration)) return;
    el.currentTime = Math.min(el.duration, Math.max(0, el.currentTime + d));
    keepVisible();
  };

  const toggleMute = () => {
    const el = v();
    if (!el) return;
    el.muted = !el.muted;
    if (!el.muted && el.volume === 0) el.volume = 0.6;
  };

  const toggleFullscreen = () => {
    const el = v();
    const box = wrap.current;
    if (!el || !box) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => undefined);
    } else if (box.requestFullscreen && document.fullscreenEnabled) {
      box.requestFullscreen().catch(() => el.webkitEnterFullscreen?.());
    } else {
      el.webkitEnterFullscreen?.(); // iPhone: native full-screen player
    }
  };

  // Attach the file and start on open; release it on unmount. (The source is
  // set here rather than as a prop so a released element can be re-attached.)
  useEffect(() => {
    const el = v();
    if (!el) return;
    if (el.getAttribute("src") !== src) {
      el.setAttribute("src", src);
      el.load();
    }
    // iOS ignores scripted volume; detect it so no dead slider is shown.
    const before = el.volume;
    el.volume = 0.5;
    setVolumeSettable(el.volume === 0.5);
    el.volume = before;
    if (autoStart) play();
    const onFs = () => setFs(document.fullscreenElement === wrap.current);
    document.addEventListener("fullscreenchange", onFs);
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      window.clearTimeout(hideTimer.current);
      el.pause();
      el.removeAttribute("src");
      el.load();
    };
  }, [src, autoStart, play]);

  useEffect(() => {
    if (paused) {
      window.clearTimeout(hideTimer.current);
      setVisible(true);
    } else keepVisible();
  }, [paused, keepVisible]);

  const retry = () => {
    const el = v();
    setError(false);
    setWaiting(true);
    if (!el) return;
    el.src = src;
    el.load();
    play();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    const onRange = target.tagName === "INPUT";
    const k = e.key.toLowerCase();
    let handled = true;
    if (k === " " || k === "k") {
      if (target.tagName === "BUTTON" && k === " ") return; // a focused button already handles Space
      toggle();
    } else if (k === "arrowright" && !onRange) seekBy(SEEK_STEP);
    else if (k === "arrowleft" && !onRange) seekBy(-SEEK_STEP);
    else if (k === "m") toggleMute();
    else if (k === "f") toggleFullscreen();
    else handled = onRange && (k === "arrowright" || k === "arrowleft" || k === "arrowup" || k === "arrowdown" || k === "home" || k === "end");
    if (handled) {
      e.stopPropagation(); // the viewer's previous/next keys must not fire
      if (!onRange || k === " " || k === "k") e.preventDefault();
      keepVisible();
    }
  };

  const pct = duration ? (time / duration) * 100 : 0;
  const bufPct = duration ? (buffered / duration) * 100 : 0;
  const showControls = visible || paused || error;

  return (
    <div
      ref={wrap}
      className={styles.player}
      data-player=""
      data-controls={showControls ? "shown" : "hidden"}
      data-fullscreen={fs || undefined}
      role="group"
      aria-label={`${t.player}: ${label}`}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onPointerMove={(e) => e.pointerType === "mouse" && keepVisible()}
      onPointerDown={(e) => {
        // Clicking the picture gives the player focus, so the arrow keys seek from then on.
        if (!(e.target as HTMLElement).closest("button, input, a")) wrap.current?.focus({ preventScroll: true });
      }}
      onFocus={keepVisible}
    >
      <video
        ref={ref}
        className={styles.video}
        poster={poster}
        playsInline
        preload="metadata"
        aria-label={label}
        onPointerDown={(e) => (lastPointer.current = e.pointerType)}
        onClick={() => {
          // Mouse: a click on the picture plays/pauses. Touch: a tap shows or hides the controls.
          if (lastPointer.current !== "mouse") {
            if (showControls && !paused) setVisible(false);
            else keepVisible();
          } else toggle();
        }}
        onDoubleClick={toggleFullscreen}
        onPlay={() => {
          setPaused(false);
          setStarted(true);
        }}
        onPause={() => setPaused(true)}
        onEnded={() => setPaused(true)}
        onWaiting={() => setWaiting(true)}
        onPlaying={() => setWaiting(false)}
        onCanPlay={() => setWaiting(false)}
        onSeeked={() => setWaiting(false)}
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
        onDurationChange={(e) => Number.isFinite(e.currentTarget.duration) && setDuration(e.currentTarget.duration)}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onProgress={(e) => {
          const b = e.currentTarget.buffered;
          if (b.length) setBuffered(b.end(b.length - 1));
        }}
        onVolumeChange={(e) => {
          setMuted(e.currentTarget.muted);
          setVolume(e.currentTarget.volume);
        }}
        onError={() => {
          setError(true);
          setWaiting(false);
        }}
      />

      {error ? (
        <div className={styles.error} role="alert">
          <p>{t.failed}</p>
          <div className={styles.errorActions}>
            <button type="button" className={styles.pill} onClick={retry}>
              <RetryIcon size={16} /> {t.retry}
            </button>
            <a className={styles.pill} href={src} target="_blank" rel="noopener noreferrer">
              {t.openFile}
            </a>
          </div>
        </div>
      ) : (
        <>
          {waiting && started && (
            <span className={styles.spinner} role="status">
              <span className="sr-only">{t.loading}</span>
            </span>
          )}
          {paused && !waiting && (
            <button type="button" className={styles.bigPlay} onClick={play} aria-label={t.play}>
              <PlayIcon size={26} />
            </button>
          )}

          <div
            className={styles.bar}
            dir="ltr"
            onPointerEnter={() => (hover.current = true)}
            onPointerLeave={() => (hover.current = false)}
            data-player-controls=""
          >
            <button type="button" className={styles.btn} onClick={toggle} aria-label={paused ? t.play : t.pause}>
              {paused ? <PlayIcon size={18} /> : <PauseIcon size={18} />}
            </button>

            <span className={styles.time}>
              {formatTime(time)} <span className={styles.timeSep}>/</span> {formatTime(duration)}
            </span>

            <span className={styles.track} style={{ "--p": `${pct}%`, "--b": `${bufPct}%` } as React.CSSProperties}>
              <input
                type="range"
                className={styles.range}
                min={0}
                max={duration || 0}
                step={0.1}
                value={Math.min(time, duration || 0)}
                aria-label={t.seek}
                aria-valuetext={`${formatTime(time)} / ${formatTime(duration)}`}
                disabled={!duration}
                onChange={(e) => {
                  const el = v();
                  if (el) el.currentTime = Number(e.target.value);
                  setTime(Number(e.target.value));
                }}
              />
            </span>

            <span className={styles.volume}>
              <button type="button" className={styles.btn} onClick={toggleMute} aria-label={muted ? t.unmute : t.mute} aria-pressed={muted}>
                <VolumeIcon size={18} muted={muted || volume === 0} />
              </button>
              {volumeSettable && (
                <span className={styles.volTrack} style={{ "--p": `${(muted ? 0 : volume) * 100}%` } as React.CSSProperties}>
                  <input
                    type="range"
                    className={styles.range}
                    min={0}
                    max={1}
                    step={0.05}
                    value={muted ? 0 : volume}
                    aria-label={t.volume}
                    aria-valuetext={`${Math.round((muted ? 0 : volume) * 100)}%`}
                    onChange={(e) => {
                      const el = v();
                      if (!el) return;
                      el.volume = Number(e.target.value);
                      el.muted = el.volume === 0;
                    }}
                  />
                </span>
              )}
            </span>

            <button type="button" className={styles.btn} onClick={toggleFullscreen} aria-label={fs ? t.exitFullscreen : t.fullscreen}>
              <FullscreenIcon size={18} exit={fs} />
            </button>
          </div>
        </>
      )}
    </div>
  );
}
