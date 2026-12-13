"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, CloseIcon } from "@/components/Icons";
import { VideoPlayer } from "@/components/media/VideoPlayer";
import type { Photo } from "@/content/photos";
import { getDictionary, type Locale } from "@/i18n";
import { serveOriginal } from "@/lib/image";
import { lockScroll } from "@/lib/scroll";
import styles from "./Lightbox.module.css";

interface Props {
  lang: Locale;
  photos: Photo[];
  index: number | null;
  onChange: (i: number | null) => void;
  /** Called once the viewer has closed, to put focus back on what opened it. */
  onClosed?: () => void;
  title: string;
}

const CLOSE_MS = 200;

/**
 * The viewer: a native modal <dialog> over the page (focus is trapped and
 * returned by the browser, Esc closes), with the page dimmed and softly
 * blurred behind it. Each item keeps its real proportions and is sized to
 * fit the screen; a portrait video fills the height, never cropped or
 * stretched. ←/→ step through items (mirrored in Arabic, where "next" lies
 * to the left) except inside the video player, where they seek. Touch
 * swipes step too, except on the player's controls.
 */
export function Lightbox({ lang, photos, index, onChange, onClosed, title }: Props) {
  const t = getDictionary(lang).lightbox;
  const rtl = lang === "ar";
  const ref = useRef<HTMLDialogElement>(null);
  const startX = useRef<number | null>(null);
  const isOpen = index !== null;
  const count = photos.length;
  // The last item shown stays on screen while the viewer fades out.
  const [shown, setShown] = useState<number | null>(index);
  const [closing, setClosing] = useState(false);
  if (index !== null && index !== shown) setShown(index);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (isOpen && !d.open) {
      setClosing(false);
      d.showModal();
    } else if (!isOpen && d.open) {
      const quick = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      setClosing(true);
      const id = window.setTimeout(() => {
        d.close();
        setClosing(false);
        setShown(null);
      }, quick ? 0 : CLOSE_MS);
      return () => window.clearTimeout(id);
    }
  }, [isOpen]);

  // The page behind stays put while the viewer is open. The lock is released
  // when it closes or unmounts (browser Back, a link), never left behind.
  useEffect(() => (isOpen ? lockScroll() : undefined), [isOpen]);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    const onClose = () => {
      setShown(null);
      setClosing(false);
      onChange(null);
      // The browser restores focus to what was focused before; Safari does not
      // focus a clicked button, so the opener restores it explicitly.
      onClosed?.();
    };
    // Esc: fade out like the close button does (the browser may still close at once).
    const onCancel = (e: Event) => {
      e.preventDefault();
      // Esc in full screen only leaves full screen.
      if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
      else onChange(null);
    };
    d.addEventListener("close", onClose);
    d.addEventListener("cancel", onCancel);
    return () => {
      d.removeEventListener("close", onClose);
      d.removeEventListener("cancel", onCancel);
    };
  }, [onChange, onClosed]);

  const step = (dir: 1 | -1) => {
    if (index === null) return;
    onChange((index + dir + count) % count);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // Inside the player the arrow keys seek; they must not change the item.
    if ((e.target as HTMLElement).closest?.("[data-player]")) return;
    if (e.key === "ArrowRight") step(rtl ? -1 : 1);
    if (e.key === "ArrowLeft") step(rtl ? 1 : -1);
  };

  const current = shown === null ? null : photos[shown];
  // Neighbouring photographs (and video posters) load ahead; video files never do.
  const neighbours = shown === null || count < 2 ? [] : [photos[(shown + 1) % count], photos[(shown - 1 + count) % count]];

  return (
    <dialog
      ref={ref}
      className={`theme-dark ${styles.dialog}`}
      data-closing={closing || undefined}
      aria-label={t.viewer(title)}
      onKeyDown={onKeyDown}
      onPointerDown={(e) => {
        const el = e.target as HTMLElement;
        startX.current = el.closest("[data-player-controls], button, a, input") ? null : e.clientX;
      }}
      onPointerUp={(e) => {
        if (startX.current === null) return;
        const dx = e.clientX - startX.current;
        startX.current = null;
        if (e.pointerType !== "mouse" && Math.abs(dx) > 50) step((dx < 0) !== rtl ? 1 : -1);
      }}
      onClick={(e) => {
        // A click on the empty area around the item closes, as on most viewers.
        const el = e.target as HTMLElement;
        if (el === e.currentTarget || el.dataset.dismiss !== undefined) onChange(null);
      }}
    >
      {current && (
        <>
          <header className={styles.top}>
            <p className={`t-meta ${styles.title}`}>{title}</p>
            <button type="button" className={styles.close} onClick={() => onChange(null)} autoFocus>
              <CloseIcon size={18} />
              <span className={styles.closeText}>{t.close}</span>
            </button>
          </header>

          <div className={styles.stage} data-dismiss="">
            {/*
              Sized to the item's own proportions and to the room the screen
              has (see the CSS); capped at 1.5× the file's size so small
              originals aren't blown up.
            */}
            <figure
              className={styles.media}
              data-video={current.videoSrc ? "" : undefined}
              key={current.id}
              style={
                {
                  "--ar": `${current.width / current.height}`,
                  "--cap": `${Math.round(current.width * 1.5)}px`,
                } as React.CSSProperties
              }
            >
              {current.videoSrc ? (
                <VideoPlayer src={current.videoSrc} poster={current.src} label={current.alt} autoStart t={{ ...t, failed: t.videoFailed }} />
              ) : (
                <Image src={current.src} alt={current.alt} fill sizes="100vw" quality={85} unoptimized={serveOriginal(current.width)} className={styles.image} />
              )}
            </figure>
          </div>

          <footer className={styles.foot}>
            <p className={styles.caption}>
              <bdi dir="ltr" className={styles.counter}>
                {String(shown! + 1).padStart(2, "0")} / {String(count).padStart(2, "0")}
              </bdi>
              {current.alt && <span className={styles.alt}>{current.alt}</span>}
            </p>
          </footer>

          {count > 1 && (
            <>
              <button type="button" className={`${styles.nav} ${styles.prev}`} onClick={() => step(-1)} aria-label={t.prevLabel}>
                <ChevronLeft size={22} className="dir-icon" />
              </button>
              <button type="button" className={`${styles.nav} ${styles.next}`} onClick={() => step(1)} aria-label={t.nextLabel}>
                <ChevronRight size={22} className="dir-icon" />
              </button>
            </>
          )}

          <div className={styles.preload} aria-hidden="true">
            {neighbours.map((p) => (
              <Image key={p.id} src={p.src} alt="" fill sizes="100vw" quality={85} unoptimized={serveOriginal(p.width)} />
            ))}
          </div>
        </>
      )}
    </dialog>
  );
}
