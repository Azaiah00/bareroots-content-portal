import { useEffect } from "react";
import type { PresignResponse, RawAsset } from "@shared/types";
import { api } from "./api";
import { isDark, probeFile, putWithProgress } from "./upload";

/**
 * Thumbnails for drop-offs that arrived without one.
 *
 * Phones skip the poster while uploading (it's the heavy step on iOS), so the
 * portal fills them in afterwards from whichever device opens the footage. For
 * video it streams the file through a <video> element and grabs one frame —
 * only a few MB are read even for a 1 GB clip — instead of downloading the
 * whole file the way the first version did, which stalled on large clips and
 * left them as black tiles.
 */

const MAX_EDGE = 1080;
const FRAME_TIMEOUT = 45_000;

type Frame = { blob: Blob; width: number; height: number; duration?: number };

const frameFromVideo = (url: string): Promise<Frame> =>
  new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.crossOrigin = "anonymous";
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    let done = false;
    const finish = (err?: Error, frame?: Frame) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(nudge);
      v.removeAttribute("src");
      v.load();
      if (err) reject(err);
      else resolve(frame!);
    };
    const timer = setTimeout(() => finish(new Error("Timed out reading the video.")), FRAME_TIMEOUT);
    // iOS sometimes holds a seek until playback starts; a muted play/pause wakes it.
    const nudge = setTimeout(() => {
      v.play().then(() => v.pause()).catch(() => {});
    }, 8_000);
    // Try a few points in the clip: a fade-in or a lens cap gives a black first second.
    let tries: number[] = [];
    v.onloadedmetadata = () => {
      const d = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 3;
      tries = [Math.min(1, d / 3), d * 0.15, d * 0.35, d * 0.6].filter((t, i, a) => t < d && a.indexOf(t) === i);
      v.currentTime = tries.shift()!; // skip the black first frame
    };
    v.onseeked = () => {
      try {
        const k = Math.min(1, MAX_EDGE / Math.max(v.videoWidth, v.videoHeight, 1));
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(v.videoWidth * k));
        c.height = Math.max(1, Math.round(v.videoHeight * k));
        c.getContext("2d")!.drawImage(v, 0, 0, c.width, c.height);
        if (tries.length && isDark(c)) {
          v.currentTime = tries.shift()!;
          return;
        }
        c.toBlob(
          (b) =>
            b
              ? finish(undefined, { blob: b, width: v.videoWidth, height: v.videoHeight, duration: Number.isFinite(v.duration) ? v.duration : undefined })
              : finish(new Error("Couldn't draw the frame.")),
          "image/jpeg",
          0.82,
        );
      } catch (e) {
        finish(e instanceof Error ? e : new Error(String(e)));
      }
    };
    v.onerror = () => finish(new Error(`The video couldn't be read (${v.error?.code ?? "?"}).`));
    v.src = url;
  });

const frameFromImage = async (a: RawAsset, url: string): Promise<Frame | null> => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Couldn't read ${a.name} (${res.status}).`);
  const probe = await probeFile(new File([await res.blob()], a.name, { type: a.mime }), "image");
  return probe.poster ? { blob: probe.poster, width: probe.width ?? 0, height: probe.height ?? 0 } : null;
};

export const makeThumbnail = async (a: RawAsset): Promise<void> => {
  const { url } = await api<{ url: string }>(`/api/raw/${a.id}/play`);
  const frame = a.kind === "video" ? await frameFromVideo(url) : await frameFromImage(a, url);
  if (!frame) return;
  const p = await api<PresignResponse>("/api/upload/presign", {
    method: "POST",
    json: { scope: "raw", parentId: a.batchId, name: "poster.jpg", mime: "image/jpeg", size: frame.blob.size, poster: true, forKey: a.key },
  });
  await putWithProgress(p.url, p.headers, frame.blob);
  await api(`/api/raw/${a.id}`, {
    method: "PATCH",
    json: { posterKey: p.key, width: frame.width || undefined, height: frame.height || undefined, duration: frame.duration },
  });
};

const work = { running: false, tried: new Set<string>() };

/** Fill in missing thumbnails one at a time, then refresh once. Safe to call from several views. */
export const useThumbnailBackfill = (raw: RawAsset[] | undefined, refresh: () => Promise<void> | void) => {
  useEffect(() => {
    if (work.running || !raw) return;
    const todo = raw.filter((r) => r.status !== "archived" && !r.posterKey && !work.tried.has(r.id));
    if (!todo.length) return;
    work.running = true;
    (async () => {
      let made = 0;
      for (const a of todo) {
        work.tried.add(a.id);
        try {
          await makeThumbnail(a);
          made++;
        } catch {
          /* stays without a thumbnail; tried again next visit */
        }
      }
      work.running = false;
      if (made) refresh();
    })();
  }, [raw, refresh]);
};
