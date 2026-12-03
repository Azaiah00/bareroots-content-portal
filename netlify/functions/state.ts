import type { Config } from "@netlify/functions";
import type {
  Activity,
  Deliverable,
  Idea,
  PortalConfig,
  RawAsset,
  RawBatch,
  StateResponse,
} from "../../shared/types";
import { issueToken, requireSession } from "./_lib/auth";
import { env } from "./_lib/env";
import { fail, handle, isoNow, json } from "./_lib/http";
import { presignGet } from "./_lib/s3";
import { mutateCollection, readAll } from "./_lib/store";
import { logActivity } from "./_lib/activity";
import { brandsFor, canSeeBrand } from "./_lib/brand";
import { brandOf } from "../../shared/types";

/**
 * GET /api/state
 * One call returns everything the app renders, filtered for the caller's role,
 * plus short-lived inline URLs for every poster so the grids paint instantly.
 * Also runs the auto-approval sweep lazily — no cron needed.
 */

const sweepAutoApprovals = async (deliverables: Deliverable[]): Promise<Deliverable[]> => {
  const now = Date.now();
  const due = deliverables.filter((d) => d.status === "published" && d.autoApproveAt && Date.parse(d.autoApproveAt) <= now);
  if (!due.length) return deliverables;
  const ids = new Set(due.map((d) => d.id));
  const updated = await mutateCollection<Deliverable, Deliverable[]>("deliverables", (items) => {
    for (const d of items) {
      if (ids.has(d.id) && d.status === "published") {
        d.status = "approved";
        d.approvedAt = isoNow();
        d.approvedBy = "auto";
        d.updatedAt = isoNow();
      }
    }
    return items;
  });
  for (const d of due) {
    await logActivity("Portal", "studio", "deliverable.approved", `"${d.title}" was approved automatically after five business days`, {
      kind: "deliverable",
      id: d.id,
    }, brandOf(d)).catch(() => {});
  }
  return updated;
};

export default handle(async (req) => {
  if (req.method !== "GET") return fail(405, "Method not allowed");
  const session = requireSession(req);
  const isStudio = session.role === "studio";

  const all = await readAll();
  const allBatches = all.batches as RawBatch[];
  const allRaw = all.raw as RawAsset[];
  let allDeliverables = all.deliverables as Deliverable[];
  const allIdeas = all.ideas as Idea[];
  const allActivity = all.activity as Activity[];

  allDeliverables = await sweepAutoApprovals(allDeliverables);

  // Workspace filtering: nobody receives records from a workspace they can't open
  // (Sabrina and Destiny never get I.C. Beauty; Iisha and the studio get both).
  const sees = (x: { brand?: RawBatch["brand"] }) => canSeeBrand(session, brandOf(x));
  const batches = allBatches.filter(sees);
  const batchBrand = new Map(allBatches.map((b) => [b.id, brandOf(b)] as const));
  const rawVisibleBrand = (r: RawAsset) => canSeeBrand(session, batchBrand.get(r.batchId) ?? "bareroots");
  const raw = allRaw.filter(rawVisibleBrand);
  const deliverables = allDeliverables.filter(sees);
  const ideas = allIdeas.filter(sees);
  const hidden = new Set<string>([
    ...allBatches.filter((b) => !sees(b)).map((b) => b.id),
    ...allRaw.filter((r) => !rawVisibleBrand(r)).map((r) => r.id),
    ...allDeliverables.filter((d) => !sees(d)).map((d) => d.id),
    ...allIdeas.filter((i) => !sees(i)).map((i) => i.id),
  ]);
  const activity = allActivity.filter((a) => sees(a) && !(a.ref && hidden.has(a.ref.id)));

  // Role filtering: the client never sees drafts or studio notes.
  // Finished images and idea photos that arrived without a separate poster (API uploads,
  // phones that skipped it) preview from the file itself, so no tile is ever blank.
  // Raw drop-offs are left alone: the thumbnail backfill makes a small poster for those.
  const withImagePreview = <T extends { kind: string; key: string; posterKey?: string }>(x: T): T =>
    x.posterKey || x.kind !== "image" || /\.hei[cf]$/i.test(x.key) ? x : { ...x, posterKey: x.key };
  const visibleDeliverables = (isStudio ? deliverables : deliverables.filter((d) => d.status !== "draft")).map((d) => ({
    ...(isStudio ? d : { ...d, studioNotes: undefined }),
    files: d.files.map(withImagePreview),
  }));
  const visibleIdeas = ideas.map((i) => ({ ...i, attachments: i.attachments.map(withImagePreview) }));
  const visibleRaw = isStudio ? raw : raw.filter((r) => r.status !== "archived");

  // Previews: posters for raw, deliverable files, idea attachments.
  // Signing is local CPU work — no round-trips — so this is cheap even at 500 keys.
  const previews: Record<string, string> = {};
  const want = new Set<string>();
  for (const r of visibleRaw) if (r.posterKey) want.add(r.posterKey);
  for (const d of visibleDeliverables) for (const f of d.files) if (f.posterKey) want.add(f.posterKey);
  for (const i of visibleIdeas) for (const a of i.attachments) if (a.posterKey) want.add(a.posterKey);
  if (env.storageConfigured()) {
    await Promise.all(
      [...want].map(async (key) => {
        try {
          // Posters are JPEG; a file standing in as its own preview keeps its real type.
          const ext = key.toLowerCase().match(/\.(png|webp|gif)$/)?.[1];
          previews[key] = await presignGet(key, { mime: ext ? `image/${ext}` : "image/jpeg" });
        } catch {
          /* leave missing — the UI falls back to a tile */
        }
      }),
    );
  }

  const sum = (n: number[]) => n.reduce((a, b) => a + b, 0);
  const rawBytes = sum(raw.map((r) => r.size));
  const deliverableBytes = sum(deliverables.flatMap((d) => d.files.map((f) => f.size)));
  const ideaBytes = sum(ideas.flatMap((i) => i.attachments.map((a) => a.size)));

  const config: PortalConfig = {
    clientNames: env.clientNames(),
    studioNames: env.studioNames(),
    maxUploadBytes: env.maxUploadBytes(),
    storageBudgetBytes: env.storageBudgetBytes(),
    businessName: env.businessName(),
    studioName: env.studioName(),
    brands: brandsFor(session),
  };

  // Renew the session on every load so an active device never expires.
  const renewed = issueToken(session.role, session.name);

  const body: StateResponse = {
    session: renewed.session,
    config,
    batches,
    raw: visibleRaw,
    deliverables: visibleDeliverables,
    ideas: visibleIdeas,
    // Upload problem reports are diagnostics for the studio, not news for the client.
    activity: (isStudio ? activity : activity.filter((a) => a.type !== "upload.problem")).slice(0, 200),
    previews,
    storage: { usedBytes: rawBytes + deliverableBytes + ideaBytes, rawBytes, deliverableBytes, ideaBytes },
    serverTime: isoNow(),
  };
  return json(body, 200, { "x-portal-token": renewed.token });
});

export const config: Config = { path: "/api/state" };
