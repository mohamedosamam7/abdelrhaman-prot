"use client";

import { useCallback, useRef, useState } from "react";
import { formatTime } from "@/components/media/time";
import { Photo } from "@/components/Photo";
import type { Photo as PhotoData } from "@/content/photos";
import { getDictionary, type Locale } from "@/i18n";
import { Lightbox } from "./Lightbox";
import { VideoCard } from "./VideoCard";
import styles from "./ProjectGallery.module.css";

/**
 * A project's frames as an even grid (3 / 2 columns). Cells are sized close
 * to the photographs' real pixel widths, so nothing is blown up; each frame
 * opens in the viewer. Videos get their own card (poster, play control,
 * optional hover preview) and play in the viewer.
 */
export function ProjectGallery({ lang, photos, title }: { lang: Locale; photos: PhotoData[]; title: string }) {
  const [open, setOpen] = useState<number | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const openFrom = (i: number, el: HTMLElement | null) => {
    opener.current = el;
    setOpen(i);
  };
  const onClosed = useCallback(() => opener.current?.focus({ preventScroll: true }), []);
  const t = getDictionary(lang);

  return (
    <>
      <ul className={styles.grid}>
        {photos.map((p, i) => (
          <li key={p.id}>
            {p.videoSrc ? (
              <VideoCard
                photo={p}
                priority={i < 3}
                videoLabel={t.project.video}
                label={t.project.openVideo(i + 1, photos.length, p.alt) + (p.duration ? ` (${formatTime(p.duration)})` : "")}
                onOpen={(el) => openFrom(i, el)}
              />
            ) : (
              <button
                type="button"
                className={`hover-target ${styles.item}`}
                onClick={(e) => openFrom(i, e.currentTarget)}
                aria-label={t.project.open(i + 1, photos.length, p.alt)}
              >
                <Photo
                  photo={p}
                  ratio="6 / 5"
                  sizes="(max-width: 767px) 50vw, (max-width: 1279px) 33vw, 460px"
                  priority={i < 3}
                  className="hover-zoom"
                />
              </button>
            )}
          </li>
        ))}
      </ul>

      <Lightbox lang={lang} photos={photos} index={open} onChange={setOpen} onClosed={onClosed} title={title} />
    </>
  );
}
