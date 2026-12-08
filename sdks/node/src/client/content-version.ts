import { createHash } from "node:crypto";
import type { RecordSource } from "../markdown/model.js";

/** Child pages and databases are boundaries: their own content does not belong to the page. */
const BOUNDARY = new Set(["page", "collection_view", "collection_view_page"]);
/**
 * Fields that make up what a block shows. Bookkeeping that changes without the content
 * changing is left out: `version`, `last_edited_*`, `discussions` (comments), `crdt_*`.
 */
const CONTENT_FIELDS = ["type", "alive", "properties", "format", "content", "collection_id", "view_ids", "file_ids"] as const;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

/**
 * A fingerprint of a page's content: the page block and every block under it, in document order,
 * down to (and including the title and format of) child pages and databases. It changes when any
 * of those blocks changes and stays the same when only comments, edit timestamps or other pages
 * change. `src` must hold the whole subtree (`RecordCache.loadSubtree`).
 */
export function contentVersion(rootId: string, src: RecordSource): string {
  const hash = createHash("sha256");
  const seen = new Set<string>();
  const visit = (id: string, depth: number) => {
    if (seen.has(id)) return;
    seen.add(id);
    const b = src.block(id) as Record<string, unknown> | undefined;
    if (!b) {
      hash.update(`${id}:missing\n`);
      return;
    }
    const boundary = depth > 0 && BOUNDARY.has(String(b.type));
    const fields: Record<string, unknown> = {};
    for (const f of CONTENT_FIELDS) if (b[f] !== undefined && !(boundary && f === "content")) fields[f] = b[f];
    hash.update(`${id}:${JSON.stringify(canonical(fields))}\n`);
    if (boundary || b.alive === false) return;
    for (const child of (b.content as string[] | undefined) ?? []) visit(child, depth + 1);
  };
  visit(rootId, 0);
  return `c1-${hash.digest("base64url").slice(0, 27)}`;
}
