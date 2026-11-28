import type { Config } from "@netlify/functions";
import type { RawAsset, RawBatch, RawStatus } from "../../shared/types";
import { requireSession } from "./_lib/auth";
import { fail, handle, HttpError, isoNow, json, readJson, str, strList } from "./_lib/http";
import { id } from "./_lib/ids";
import { deleteObjects, headObject, presignGet } from "./_lib/s3";
import { mutateCollection, readCollection } from "./_lib/store";
import { logActivity } from "./_lib/activity";
import { assertBrand, brandField, requestBrand } from "./_lib/brand";
import { brandOf } from "../../shared/types";

/**
 * Raw footage (client → studio).
 *
 * POST   /api/raw/batches            { note }            create a drop-off batch (any role)
 * PATCH  /api/raw/batches/:id        { note }            rename (author or studio)
 * PATCH  /api/raw/:id                { label | status }  label: any role; status: studio
 * POST   /api/raw/archive            { ids }             studio: delete objects, keep the record as "archived"
 * DELETE /api/raw/:id                                    any role: delete file + objects
 * DELETE /api/raw/batches/:id                            any role: delete a whole drop-off
 * GET    /api/raw/:id/download                           any role: attachment URL
 * GET    /api/raw/:id/play                               any role: inline URL (video/audio playback)
 */

const route = (req: Request): string[] => {
  const p = new URL(req.url).pathname.replace(/^\/api\/raw\/?/, "");
  return p.split("/").filter(Boolean);
};

export default handle(async (req) => {
  const session = requireSession(req);
  const parts = route(req);
  const isStudio = session.role === "studio";

  /** The workspace a batch (and so every file in it) belongs to; 404s for people who can't open it. */
  const guardBatch = async (batchId: string): Promise<RawBatch | undefined> => {
    const b = (await readCollection<RawBatch>("batches")).find((x) => x.id === batchId);
    assertBrand(session, b);
    return b;
  };
  const guardAsset = async (assetId: string): Promise<void> => {
    const a = (await readCollection<RawAsset>("raw")).find((x) => x.id === assetId);
    if (a) await guardBatch(a.batchId);
  };

  // ── batches ────────────────────────────────────────────────────────────
  if (parts[0] === "batches") {
    if (req.method === "POST") {
      const body = await readJson<{ note?: string }>(req);
      const brand = requestBrand(req, session);
      const batch: RawBatch = { id: id(), ...brandField(brand), note: str(body.note, 300), createdBy: session.name, createdAt: isoNow(), count: 0 };
      await mutateCollection<RawBatch>("batches", (items) => {
        items.unshift(batch);
      });
      return json({ batch });
    }
    if (req.method === "DELETE" && parts[1]) {
      // Delete a whole drop-off: every file in it plus the batch record. Either side may do this.
      const target = await guardBatch(parts[1]);
      const keys: string[] = [];
      let removed = 0;
      await mutateCollection<RawAsset>("raw", (items) => {
        for (let i = items.length - 1; i >= 0; i--) {
          if (items[i].batchId === parts[1]) {
            keys.push(items[i].key, items[i].posterKey || "");
            items.splice(i, 1);
            removed++;
          }
        }
      });
      await deleteObjects(keys);
      let note = "";
      await mutateCollection<RawBatch>("batches", (items) => {
        const i = items.findIndex((x) => x.id === parts[1]);
        if (i >= 0) note = items.splice(i, 1)[0].note;
      });
      await logActivity(session.name, session.role, "raw.archived", `${session.name} deleted a drop-off${note ? ` — ${note}` : ""} (${removed} file${removed === 1 ? "" : "s"})`, undefined, brandOf(target)).catch(() => {});
      return json({ ok: true, removed });
    }
    if (req.method === "PATCH" && parts[1]) {
      const body = await readJson<{ note?: string }>(req);
      await guardBatch(parts[1]);
      const batch = await mutateCollection<RawBatch, RawBatch | undefined>("batches", (items) => {
        const b = items.find((x) => x.id === parts[1]);
        if (!b) return undefined;
        if (!isStudio && b.createdBy !== session.name) throw new HttpError(403, "Only the person who dropped this off can rename it.");
        b.note = str(body.note, 300);
        return b;
      });
      if (!batch) return fail(404, "Batch not found");
      return json({ batch });
    }
    return fail(405, "Method not allowed");
  }

  if (parts[0] === "archive" && req.method === "POST") {
    if (!isStudio) throw new HttpError(403, "Only the studio can archive footage.");
    const body = await readJson<{ ids?: string[] }>(req);
    const ids = new Set(strList(body.ids, 500, 64));
    const keys: string[] = [];
    const archived: RawAsset[] = [];
    await mutateCollection<RawAsset>("raw", (items) => {
      for (const r of items) {
        if (ids.has(r.id) && r.status !== "archived") {
          keys.push(r.key);
          if (r.posterKey) keys.push(r.posterKey);
          r.status = "archived";
          archived.push(r);
        }
      }
    });
    await deleteObjects(keys);
    if (archived.length) {
      await logActivity(session.name, session.role, "raw.archived", `${session.name} archived ${archived.length} raw file${archived.length === 1 ? "" : "s"} to free up space`).catch(() => {});
    }
    return json({ archived: archived.length });
  }

  const assetId = parts[0];
  if (!assetId) return fail(404, "Not found");
  await guardAsset(assetId);

  if (req.method === "GET" && (parts[1] === "download" || parts[1] === "play")) {
    const raw = await readCollection<RawAsset>("raw");
    const asset = raw.find((r) => r.id === assetId);
    if (!asset || asset.status === "archived") return fail(404, "That file is no longer stored.");
    const url =
      parts[1] === "download"
        ? await presignGet(asset.key, { download: asset.name, mime: asset.mime })
        : await presignGet(asset.key, { mime: asset.mime });
    return json({ url, name: asset.name, mime: asset.mime, size: asset.size });
  }

  if (req.method === "PATCH") {
    const body = await readJson<{ label?: string; status?: RawStatus; usedIn?: string[]; posterKey?: string; width?: number; height?: number; duration?: number }>(req);
    // Anyone signed in can attach the thumbnail to a file that has none yet (phone uploads skip it);
    // replacing an existing thumbnail stays studio-only.
    let thumb: { posterKey: string; width?: number; height?: number; duration?: number } | undefined;
    if (body.posterKey !== undefined) {
      const current = (await readCollection<RawAsset>("raw")).find((x) => x.id === assetId);
      if (!current) return fail(404, "File not found");
      if (!isStudio && current.posterKey) throw new HttpError(403, "Only the studio can replace a thumbnail.");
      const pk = str(body.posterKey, 600);
      if (pk !== `${current.key}.poster.jpg` || !(await headObject(pk))) throw new HttpError(409, "The thumbnail didn't finish uploading. Please try again.", "not_uploaded");
      const dim = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : undefined);
      const dur = Number(body.duration);
      thumb = {
        posterKey: pk,
        width: dim(body.width),
        height: dim(body.height),
        duration: Number.isFinite(dur) && dur > 0 ? Math.round(dur * 10) / 10 : undefined,
      };
    }
    const asset = await mutateCollection<RawAsset, RawAsset | undefined>("raw", (items) => {
      const a = items.find((x) => x.id === assetId);
      if (!a) return undefined;
      if (thumb) {
        a.posterKey = thumb.posterKey;
        if (thumb.width) a.width = thumb.width;
        if (thumb.height) a.height = thumb.height;
        if (thumb.duration) a.duration = thumb.duration;
      }
      if (body.label !== undefined) a.label = str(body.label, 140) || undefined;
      if (body.status !== undefined) {
        if (!isStudio) throw new HttpError(403, "Only the studio can change footage status.");
        if (body.status === "new" || body.status === "used") a.status = body.status;
      }
      if (body.usedIn !== undefined && isStudio) a.usedIn = strList(body.usedIn, 100, 64);
      return a;
    });
    if (!asset) return fail(404, "File not found");
    return json({ asset });
  }

  if (req.method === "DELETE") {
    // Either side may delete a raw file — it is the client's own footage.
    let removed: RawAsset | undefined;
    await mutateCollection<RawAsset>("raw", (items) => {
      const i = items.findIndex((x) => x.id === assetId);
      if (i >= 0) removed = items.splice(i, 1)[0];
    });
    if (!removed) return fail(404, "File not found");
    await deleteObjects([removed.key, removed.posterKey || ""]);
    let fromBatch: RawBatch | undefined;
    await mutateCollection<RawBatch>("batches", (items) => {
      const b = items.find((x) => x.id === removed!.batchId);
      if (b) b.count = Math.max(0, b.count - 1);
      fromBatch = b;
    });
    await logActivity(session.name, session.role, "raw.archived", `${session.name} deleted ${removed.name}`, undefined, brandOf(fromBatch)).catch(() => {});
    return json({ ok: true });
  }

  return fail(405, "Method not allowed");
});

export const config: Config = { path: ["/api/raw", "/api/raw/*"] };
