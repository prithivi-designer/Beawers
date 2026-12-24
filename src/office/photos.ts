import type { Store } from "../store/db.ts";
import { readVersion } from "../workspace.ts";

/** Where a project's photos may come from. The owner chooses; "auto" is the default. */
export const PHOTO_SOURCES = ["auto", "own", "open-licence", "drawn"] as const;
export type PhotoSource = (typeof PHOTO_SOURCES)[number];
export interface OwnerPhoto { path: string; note?: string }

const RULE: Record<PhotoSource, string> = {
  auto: "Use the owner's own photos first, then your image tool if you have one, then open-licence photos (beawers_find_image). Everything else is drawn or built in 3D in code.",
  own: "The owner allows only their own photos. Everything else is drawn or built in 3D in code. Do not generate pictures and do not use stock photos.",
  "open-licence": "Use the owner's own photos first, then open-licence photos (beawers_find_image). The owner does not want AI-generated pictures. Everything else is drawn or built in 3D in code.",
  drawn: "The owner wants no photos. Every picture is drawn or built in 3D in code.",
};

const latest = (store: Store, projectId: string, rel: string) => {
  const v = store.get("SELECT v.id FROM artifact a JOIN artifact_version v ON v.artifact_id = a.id WHERE a.project_id = ? AND a.relative_path = ? ORDER BY v.version DESC LIMIT 1", projectId, rel);
  return v ? JSON.parse(readVersion(store, v.id).content) : null;
};

export function photoSource(store: Store, projectId: string): PhotoSource {
  const s = latest(store, projectId, "decisions/intake.json")?.photoSource;
  return PHOTO_SOURCES.includes(s) ? s : "auto";
}
export const ownerPhotos = (store: Store, projectId: string): OwnerPhoto[] => latest(store, projectId, "decisions/owner-photos.json")?.photos ?? [];
export const allowsGenerated = (s: PhotoSource) => s === "auto";
export const allowsStock = (s: PhotoSource) => s === "auto" || s === "open-licence";

/** The part of a design brief that says which pictures may be used. */
export function photoBrief(store: Store, projectId: string): string {
  const own = ownerPhotos(store, projectId);
  return [
    "### Photos and pictures for this project",
    RULE[photoSource(store, projectId)],
    "Never show a generated or drawn picture as if it were a real product, place, person or customer. Where the page has to show the real thing and there is no real photo, ask the owner for one or design the section without it.",
    own.length ? `The owner's own photos (use these paths):\n${own.map((p) => `- ${p.path}${p.note ? `: ${p.note}` : ""}`).join("\n")}` : "The owner has not given any photos yet (they can be added with beawers_add_photos).",
  ].join("\n");
}
