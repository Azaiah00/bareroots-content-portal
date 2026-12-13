import { useEffect, useMemo, useRef, useState } from "react";
import type { Deliverable, DeliverableStatus } from "@shared/types";
import { BRAND_LABEL, MEDIA_KIND_BY_MIME } from "@shared/types";
import { api } from "@/lib/api";
import { DropZone, UploadList, useUploader } from "@/components/Uploader";
import { usePortal } from "@/lib/store";
import { navigate, useRoute, withParam } from "@/lib/router";
import { Button, Empty, MediaTile, PlatformBadge, Segmented } from "@/components/ui";
import { DeliverableDetail, statusChip } from "@/components/DeliverableDetail";
import { fmtDate, plural, relative } from "@/lib/format";
import { useReveal } from "@/lib/motion";
import { Icon } from "@/components/Icon";

/**
 * CLIENT · Ready to Post      STUDIO · Content
 * Same grid, two audiences. The client sees published work with a clear
 * "needs your OK" count; the studio also sees drafts and the New button.
 */

type Filter = "all" | "published" | "changes" | "approved" | "draft" | "unposted";
type Section = "video" | "static" | "promo";

/**
 * STUDIO · Promo drop. Ads and promo pieces need no caption or posting plan:
 * drop the files, each one becomes its own item named after the file, and it
 * is delivered as soon as its upload finishes.
 */
const PromoDrop = ({ onClose }: { onClose: () => void }) => {
  const { patchDeliverable, refresh, toast, brand } = usePortal();
  const uploader = useUploader("deliverable");
  const pending = useRef<string[]>([]);
  const [starting, setStarting] = useState(false);

  const addFiles = async (files: File[]) => {
    setStarting(true);
    for (const f of files) {
      try {
        const kind = MEDIA_KIND_BY_MIME(f.type, f.name) === "image" ? "static" : "video";
        const title = f.name.replace(/\.[^.]+$/, "").replace(/[_]+/g, " ").trim().slice(0, 140) || "Promo";
        const { deliverable } = await api<{ deliverable: Deliverable }>("/api/deliverables", { method: "POST", json: { title, kind, promo: true } });
        patchDeliverable(deliverable);
        if (uploader.add([f], deliverable.id, { role: "main" }).length) pending.current.push(deliverable.id);
        else await api(`/api/deliverables/${deliverable.id}`, { method: "DELETE" }).catch(() => {});
      } catch (err) {
        toast(err instanceof Error ? err.message : `Couldn't add ${f.name}.`, "error");
      }
    }
    setStarting(false);
  };

  // Deliver each promo as soon as its file has landed.
  const doneCount = uploader.done.length;
  const activeCount = uploader.active.length;
  useEffect(() => {
    if (!doneCount || activeCount || starting) return;
    const finished = new Set(uploader.done.map((j) => j.parentId));
    const ids = pending.current.filter((x) => finished.has(x));
    pending.current = pending.current.filter((x) => !finished.has(x));
    uploader.clearDone();
    (async () => {
      let n = 0;
      for (const pid of ids) {
        try {
          const { deliverable } = await api<{ deliverable: Deliverable }>(`/api/deliverables/${pid}/publish`, { method: "POST", json: {} });
          patchDeliverable(deliverable);
          n += 1;
        } catch {
          /* stays a draft; it can be published from its card */
        }
      }
      if (n) toast(`${n} promo ${n === 1 ? "file" : "files"} delivered to ${BRAND_LABEL[brand]}.`);
      await refresh();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doneCount, activeCount, starting]);

  return (
    <div className="card" style={{ marginBottom: "1.25rem" }}>
      <div className="card-body stack">
        <div className="row row-between">
          <span className="label">Add promo files</span>
          <Button size="xs" onClick={onClose} disabled={Boolean(activeCount) || starting}>
            Done
          </Button>
        </div>
        <DropZone compact onFiles={addFiles} title="Drop the ads or promo files" hint="Each file becomes its own item, named after the file, and is delivered when its upload finishes. No caption or posting plan needed." />
        <UploadList jobs={uploader.jobs} onRetry={uploader.retry} onCancel={uploader.cancel} onRemove={uploader.remove} />
      </div>
    </div>
  );
};

export const DeliverableCard = ({ d, onOpen }: { d: Deliverable; onOpen: () => void }) => {
  const { preview } = usePortal();
  const main = d.files.find((f) => f.role === "main");
  const cover = d.files.find((f) => f.role === "cover");
  const poster = preview(cover?.posterKey) || preview(main?.posterKey);
  const next = d.platforms.filter((p) => p.postAt && !p.posted).map((p) => p.postAt!).sort()[0];
  const allPosted = d.platforms.length > 0 && d.platforms.every((p) => p.posted);
  return (
    <article className="card hoverable dcard" data-reveal="">
      <MediaTile
        src={poster}
        kind={main?.kind ?? (d.kind === "video" ? "video" : "image")}
        dur={main?.duration}
        shape={main?.width && main?.height && main.width > main.height ? "wide" : "portrait"}
        onClick={onOpen}
        alt={d.title}
      />
      <div className="dcard-body">
        <div className="row row-between" style={{ alignItems: "flex-start" }}>
          <h3 style={{ minWidth: 0 }}>{d.title}</h3>
          {statusChip(d)}
        </div>
        <div className="row row-between">
          <div className="platforms">
            {d.platforms.map((p) => (
              <PlatformBadge key={p.platform} platform={p.platform} posted={Boolean(p.posted)} />
            ))}
          </div>
          <span className="xs muted">{d.promo ? (d.kind === "video" ? "Promo video" : "Promo graphic") : d.kind === "video" ? "Video post" : "Static post"}</span>
        </div>
        <div className="small muted">
          {allPosted ? (
            <span style={{ color: "#a9c89a" }}>Posted everywhere</span>
          ) : next ? (
            <>
              Post next: <span style={{ color: "var(--gilt)" }}>{fmtDate(next, { weekday: "short" })}</span>
            </>
          ) : (
            <>Delivered {relative(d.publishedAt || d.updatedAt)}</>
          )}
        </div>
        <Button size="sm" variant={d.status === "published" ? "gold" : "ghost"} icon={d.status === "published" ? "download" : "eye"} onClick={onOpen} block>
          {d.status === "published" ? "Open & download" : "Open"}
        </Button>
      </div>
    </article>
  );
};

export const Ready = () => {
  const { state, session, brand } = usePortal();
  const route = useRoute();
  const isStudio = session?.role === "studio";
  const [filter, setFilter] = useState<Filter>("all");
  // Videos and statics live in their own sections; ?k=static opens the statics section.
  const kParam = route.params.get("k");
  const [kind, setKind] = useState<Section>(kParam === "static" ? "static" : kParam === "promo" ? "promo" : "video");
  const [addingPromo, setAddingPromo] = useState(false);
  // Follow the section in the link (e.g. after "Move to Promo" sends you to ?k=promo).
  useEffect(() => {
    setKind(kParam === "static" ? "static" : kParam === "promo" ? "promo" : "video");
  }, [kParam]);
  const openId = route.params.get("d");
  const ref = useReveal<HTMLDivElement>([state?.deliverables.length, filter, kind]);
  const videoCount = state?.deliverables.filter((d) => !d.promo && d.kind === "video").length ?? 0;
  const staticCount = state?.deliverables.filter((d) => !d.promo && d.kind === "static").length ?? 0;
  const promoCount = state?.deliverables.filter((d) => d.promo).length ?? 0;

  const list = useMemo(() => {
    const all = (state?.deliverables ?? []).filter((d) => (kind === "promo" ? Boolean(d.promo) : !d.promo && d.kind === kind));
    const by = (s: DeliverableStatus) => all.filter((d) => d.status === s);
    switch (filter) {
      case "published":
        return by("published");
      case "changes":
        return by("changes");
      case "approved":
        return by("approved");
      case "draft":
        return by("draft");
      case "unposted":
        return all.filter((d) => d.status !== "draft" && d.platforms.some((p) => !p.posted));
      default:
        return all;
    }
  }, [state, filter, kind]);

  const open = openId ? state?.deliverables.find((d) => d.id === openId) : undefined;
  const needsOk = state?.deliverables.filter((d) => d.status === "published").length ?? 0;
  const changes = state?.deliverables.filter((d) => d.status === "changes").length ?? 0;
  const drafts = state?.deliverables.filter((d) => d.status === "draft").length ?? 0;
  const month = new Date().toLocaleDateString("en-US", { month: "long", timeZone: "America/New_York" });
  const thisMonth = (state?.deliverables ?? []).filter((d) => !d.promo && d.status !== "draft" && d.publishedAt && new Date(d.publishedAt).getMonth() === new Date().getMonth());

  return (
    <div ref={ref}>
      <div className="page-head" data-reveal="">
        <div>
          <span className="eyebrow">{isStudio ? "Content" : "Ready to post"}</span>
          <h1>
            {isStudio ? (
              <>
                Finished <span className="accent">work.</span>
              </>
            ) : (
              <>
                Your posts, <span className="accent">ready.</span>
              </>
            )}
          </h1>
          <p className="lead">
            {isStudio
              ? `Everything delivered to ${BRAND_LABEL[brand]}, plus your drafts. Publish when the file, caption and posting plan are set.`
              : "Download the post, copy the caption and hashtags, and post it at the suggested time. Tap Approve when you're happy — or ask for a change."}
          </p>
        </div>
        <div className="row">
          <Segmented
            value={kind}
            onChange={(v) => {
              setKind(v);
              setAddingPromo(false);
              navigate(withParam(route, "k", v === "video" ? null : v), true);
            }}
            options={[
              { value: "video", label: `Videos · ${videoCount}` },
              { value: "static", label: `Statics · ${staticCount}` },
              { value: "promo", label: `Promo · ${promoCount}` },
            ]}
          />
          {isStudio ? (
            kind === "promo" ? (
              <Button variant="gold" icon="plus" data-tour="ready-new" onClick={() => setAddingPromo(true)}>
                Add promo
              </Button>
            ) : (
              <Button variant="gold" icon="plus" data-tour="ready-new" onClick={() => navigate("/compose/new")}>
                New content
              </Button>
            )
          ) : null}
        </div>
      </div>

      <div className="row row-between" data-reveal="" style={{ marginBottom: "1rem", "--reveal-delay": "60ms" } as React.CSSProperties}>
        <div className="row" style={{ gap: "1.5rem" }} data-tour="ready-stats">
          <div className="stat">
            <b>{needsOk}</b>
            <span>{isStudio ? "Awaiting approval" : "Need your OK"}</span>
          </div>
          <div className="stat">
            <b>{thisMonth.filter((d) => d.kind === "video").length}</b>
            <span>Videos in {month}</span>
          </div>
          <div className="stat">
            <b>{thisMonth.filter((d) => d.kind === "static").length}</b>
            <span>Statics in {month}</span>
          </div>
          {changes ? (
            <div className="stat">
              <b style={{ color: "var(--alert-lift)" }}>{changes}</b>
              <span>Changes</span>
            </div>
          ) : null}
        </div>
        <Segmented
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: "All" },
            { value: "published", label: isStudio ? "Delivered" : "Needs OK" },
            { value: "unposted", label: "To post" },
            { value: "approved", label: "Approved" },
            ...(changes ? [{ value: "changes" as Filter, label: "Changes" }] : []),
            ...(isStudio ? [{ value: "draft" as Filter, label: `Drafts${drafts ? ` · ${drafts}` : ""}` }] : []),
          ]}
        />
      </div>

      {isStudio && kind === "promo" && addingPromo ? <PromoDrop onClose={() => setAddingPromo(false)} /> : null}

      {!list.length ? (
        <div data-tour="ready-grid"><Empty icon="sparkle" title={filter === "all" ? (kind === "promo" ? "No promo yet" : kind === "static" ? "No statics yet" : isStudio ? "No content yet" : "Nothing here yet") : "Nothing in this view"}>
          {kind === "promo"
            ? isStudio
              ? "Ads and promo pieces live here. Choose Add promo and drop the files: no caption or posting plan needed."
              : "Your ads and promo pieces land here, ready to download."
            : isStudio
              ? "Start with New content: upload the finished file, write the caption, set the posting plan, publish."
              : "Your first finished posts land here with captions, hashtags and posting times attached."}
        </Empty></div>
      ) : (
        <div className="grid grid-3" data-tour="ready-grid">
          {list.map((d) => (
            <DeliverableCard key={d.id} d={d} onOpen={() => navigate(withParam(route, "d", d.id))} />
          ))}
        </div>
      )}

      {state && !isStudio && state.deliverables.length ? (
        <p className="xs muted" style={{ marginTop: "1.5rem" }}>
          <Icon name="clock" style={{ width: 14, height: 14, display: "inline", verticalAlign: "-2px", marginRight: 6 }} />
          {plural(state.deliverables.length, "post")} delivered so far. Each one includes one round of changes within five business days.
        </p>
      ) : null}

      {open ? <DeliverableDetail deliverable={open} onClose={() => navigate(withParam(route, "d", null), true)} /> : null}
    </div>
  );
};
