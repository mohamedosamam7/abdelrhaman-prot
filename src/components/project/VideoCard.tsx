"use client";

import { useEffect, useRef, useState } from "react";
import { PlayIcon } from "@/components/Icons";
import { loadPreviewClip, previewRefused, refusePreview } from "@/components/media/previewClip";
import { formatTime } from "@/components/media/time";
import { Photo } from "@/components/Photo";
import type { Photo as PhotoData } from "@/content/photos";
import styles from "./ProjectGallery.module.css";

/** Only one hover preview plays on the page at a time. */
let stopActivePreview: (() => void) | null = null;

/** How long the pointer must rest on a card before its preview is requested. */
const HOVER_INTENT_MS = 350;
/** Loads shorter than this show no progress, so fast previews never flicker an indicator. */
const PROGRESS_AFTER_MS = 250;
/** A preview not showing its first frame by then is dropped; the poster stays. */
const READY_DEADLINE_MS = 4000;

type Conn = { saveData?: boolean; effectiveType?: string };
const connection = () => (navigator as Navigator & { connection?: Conn }).connection;

/** Mouse-like pointer, motion allowed, no data saver. */
function previewsAllowed() {
  if (typeof window === "undefined") return false;
  if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return false;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
  const c = connection();
  return !c?.saveData && c?.effectiveType !== "slow-2g" && c?.effectiveType !== "2g";
}

/** Clips cut from the full file cost up to a few MB: not on a 3G-class link. */
const fullSourceAllowed = () => connection()?.effectiveType !== "3g";

interface Source {
  url: string;
  /** Clips cut from the full file loop here; a dedicated preview clip loops natively. */
  loopAt?: number;
}

/**
 * A video in the project grid: its poster (cropped around the configured
 * focus point), a centred play control, a quiet label and — only when the
 * upload recorded it — the real running time.
 *
 * With a mouse, resting on the card for a moment plays a short muted
 * preview: the video's own preview clip when it has one, otherwise the first
 * seconds of the video itself, cut out with a strict byte budget (see
 * previewClip.ts). Nothing is requested before that; leaving the card,
 * scrolling it away, hiding the tab or opening the viewer stops the preview
 * and releases its media. If the preview fails, is blocked or is slow, the
 * poster simply stays. On touch screens one tap opens the viewer.
 */
export function VideoCard({
  photo,
  label,
  videoLabel,
  priority,
  onOpen,
}: {
  photo: PhotoData;
  label: string;
  videoLabel: string;
  priority: boolean;
  onOpen: (card: HTMLButtonElement | null) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const deadline = useRef<number | undefined>(undefined);
  const loading = useRef<AbortController | null>(null);
  /** Bumped on every start and stop: late promises from an older hover are ignored. */
  const generation = useRef(0);
  const [active, setActive] = useState(false);
  const [source, setSource] = useState<Source | null>(null);
  const [previewShown, setPreviewShown] = useState(false);
  /** Download progress of a clip cut from the full file (null: no indicator). */
  const [progress, setProgress] = useState<number | null>(null);
  const progressTimer = useRef<number | undefined>(undefined);
  const progressValue = useRef(0);
  const progressFrame = useRef(0);
  /** The poster file did not load: hide the broken image, keep the card. */
  const [posterFailed, setPosterFailed] = useState(false);
  const stopRef = useRef<() => void>(() => {});

  const stop = () => {
    window.clearTimeout(timer.current);
    window.clearTimeout(deadline.current);
    window.clearTimeout(progressTimer.current);
    cancelAnimationFrame(progressFrame.current);
    setProgress(null);
    generation.current++;
    loading.current?.abort();
    loading.current = null;
    setActive(false);
    setSource(null);
    setPreviewShown(false);
    if (stopActivePreview === stopRef.current) stopActivePreview = null;
  };
  stopRef.current = stop;

  const start = () => {
    const full = photo.videoSrc;
    const usable = photo.previewSrc || (full && fullSourceAllowed() && !previewRefused(full));
    if (!usable) return;
    if (stopActivePreview && stopActivePreview !== stopRef.current) stopActivePreview();
    stopActivePreview = stopRef.current;
    const gen = ++generation.current;
    setActive(true);
    deadline.current = window.setTimeout(() => {
      if (gen !== generation.current) return;
      if (!photo.previewSrc && full) refusePreview(full);
      stopRef.current();
    }, READY_DEADLINE_MS);

    if (photo.previewSrc) return setSource({ url: photo.previewSrc });
    const ac = new AbortController();
    loading.current = ac;
    // The play control's ring traces the download, but only for a load that takes a moment.
    progressValue.current = 0;
    progressTimer.current = window.setTimeout(() => gen === generation.current && setProgress(progressValue.current), PROGRESS_AFTER_MS);
    const onProgress = (f: number) => {
      progressValue.current = f;
      cancelAnimationFrame(progressFrame.current);
      progressFrame.current = requestAnimationFrame(() => gen === generation.current && setProgress((p) => (p === null ? p : f)));
    };
    // Leave ~0.5 s of the deadline for decoding the first frame.
    loadPreviewClip(full!, photo.duration, ac.signal, performance.now() + READY_DEADLINE_MS - 500, onProgress).then(
      (clip) => gen === generation.current && setSource({ url: clip.url, loopAt: clip.loopAt }),
      () => gen === generation.current && stopRef.current(),
    );
  };

  // The source is set here rather than as a prop, so that releasing it on
  // cleanup (also React's development double-run) cannot leave it unset.
  useEffect(() => {
    const el = videoRef.current;
    if (!el || !source) return;
    const gen = generation.current;
    el.muted = true;
    el.src = source.url;
    // A rejected play() (blocked, or interrupted by a stop) keeps the poster.
    el.play().catch(() => gen === generation.current && stopRef.current());
    return () => {
      el.pause();
      el.removeAttribute("src");
      el.load();
    };
  }, [source]);

  // Leaving the screen (or the tab) ends a running preview.
  useEffect(() => {
    if (!active) return;
    const el = ref.current;
    const io = new IntersectionObserver(([e]) => !e.isIntersecting && stopRef.current());
    if (el) io.observe(el);
    const onHide = () => document.hidden && stopRef.current();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      io.disconnect();
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [active]);

  useEffect(() => () => stopRef.current(), []);

  // A poster that failed before hydration fired its error event unseen.
  useEffect(() => {
    const img = ref.current?.querySelector("img");
    if (img?.complete && img.naturalWidth === 0) setPosterFailed(true);
  }, []);

  const onEnter = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse" || !(photo.previewSrc || photo.videoSrc) || !previewsAllowed()) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(start, HOVER_INTENT_MS);
  };

  /** Fades the preview in once its first frame is actually painted. */
  const onPlaying = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const el = e.currentTarget as HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number };
    const gen = generation.current;
    const show = () => {
      if (gen !== generation.current) return;
      window.clearTimeout(deadline.current);
      window.clearTimeout(progressTimer.current);
      setProgress(null);
      setPreviewShown(true);
    };
    if (el.requestVideoFrameCallback) el.requestVideoFrameCallback(show);
    else show();
  };

  return (
    <button
      ref={ref}
      type="button"
      className={`hover-target ${styles.item} ${styles.videoItem}`}
      data-previewing={previewShown || undefined}
      data-poster-failed={posterFailed || undefined}
      data-loading={progress !== null || undefined}
      onErrorCapture={(e) => (e.target as HTMLElement).tagName === "IMG" && setPosterFailed(true)}
      onClick={() => {
        stop();
        onOpen(ref.current);
      }}
      onPointerEnter={onEnter}
      onPointerLeave={stop}
      aria-label={label}
    >
      <Photo
        photo={photo}
        ratio="6 / 5"
        sizes="(max-width: 767px) 50vw, (max-width: 1279px) 33vw, 460px"
        priority={priority}
        className={styles.poster}
      />
      {source && (
        <video
          ref={videoRef}
          className={styles.preview}
          style={{ objectPosition: photo.position ?? "50% 50%" }}
          muted
          loop={!source.loopAt}
          playsInline
          preload="auto"
          disablePictureInPicture
          aria-hidden="true"
          tabIndex={-1}
          onPlaying={onPlaying}
          onTimeUpdate={(e) => {
            const v = e.currentTarget;
            if (source.loopAt && v.currentTime >= source.loopAt) v.currentTime = 0;
          }}
          onEnded={(e) => {
            // A clip shorter than its loop point: start over from memory.
            e.currentTarget.currentTime = 0;
            e.currentTarget.play().catch(() => {});
          }}
          onError={stop}
        />
      )}
      <span className={styles.scrim} aria-hidden="true" />
      <span className={styles.playBtn} aria-hidden="true">
        <svg className={styles.ring} viewBox="0 0 64 64" focusable="false">
          <circle cx="32" cy="32" r="31.25" pathLength={1} style={{ strokeDashoffset: 1 - (progress ?? 0) }} />
        </svg>
        <PlayIcon size={22} />
      </span>
      <span className={styles.meta} aria-hidden="true">
        <span className={`t-meta ${styles.kind}`}>{videoLabel}</span>
        {photo.duration ? (
          <bdi dir="ltr" className={styles.duration}>
            {formatTime(photo.duration)}
          </bdi>
        ) : null}
      </span>
    </button>
  );
}
