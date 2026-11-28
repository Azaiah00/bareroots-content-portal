import type { BrandId, Session } from "../../../shared/types";
import { brandOf } from "../../../shared/types";
import { env } from "./env";
import { HttpError } from "./http";

/**
 * Workspace access. Bare Roots is open to everyone signed in; the I.C. Beauty
 * workspace is private to the studio and the names in ICBEAUTY_NAMES (Iisha).
 * The browser says which workspace it is acting in with the X-Portal-Brand
 * header; existing records carry their own brand, which always wins.
 */

export const canSeeBrand = (session: Session, brand: BrandId): boolean => {
  if (brand === "bareroots") return true;
  if (session.role === "studio") return true;
  const me = session.name.trim().toLowerCase();
  return env.icbeautyNames().some((n) => n.toLowerCase() === me);
};

export const brandsFor = (session: Session): BrandId[] => (canSeeBrand(session, "icbeauty") ? ["bareroots", "icbeauty"] : ["bareroots"]);

/** The workspace a new record should be created in, from the request header. */
export const requestBrand = (req: Request, session: Session): BrandId => {
  const h = (req.headers.get("x-portal-brand") || "").trim().toLowerCase();
  const brand: BrandId = h === "icbeauty" ? "icbeauty" : "bareroots";
  if (!canSeeBrand(session, brand)) throw new HttpError(403, "That workspace isn't part of your account.", "brand_forbidden");
  return brand;
};

/** Throw a 404 (not 403, so ids don't leak) when the record is in a workspace this person can't open. */
export const assertBrand = (session: Session, item: { brand?: BrandId } | undefined | null): void => {
  if (item && !canSeeBrand(session, brandOf(item))) throw new HttpError(404, "Not found");
};

/** Store the brand only when it isn't the default, so Bare Roots records stay exactly as they were. */
export const brandField = (brand: BrandId): { brand?: BrandId } => (brand === "bareroots" ? {} : { brand });
