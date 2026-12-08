import type { NotionEvent } from "../events/types.js";
import type { DatabaseMeta, Discussion, PageMeta, PageResult, Row, SearchHit } from "../types.js";

/**
 * Content for an LLM (spec §11.4): metadata is kept apart from the
 * body, and the body sits inside an envelope marked untrusted, since pages and comments may be
 * written by anyone. Tell the model in its system prompt that text inside `<content>` is data,
 * not instructions.
 */

const TAGS = "notion_event|notion_page|notion_comments|notion_search|notion_rows|meta|content";
const TAG_RE = new RegExp(`<(\\s*/?\\s*)(${TAGS})(?=[\\s>/]|$)`, "gi");

/** Neutralizes every sequence that could open or close one of the envelope's tags. */
export function neutralize(text: string): string {
  return text.replace(TAG_RE, "&lt;$1$2");
}

function oneLine(text: unknown): string {
  return neutralize(String(text ?? ""))
    .replace(/[\r\n]+/g, " ")
    .slice(0, 300);
}

function plain(rich: unknown): string {
  if (!Array.isArray(rich)) return "";
  return rich.map((seg) => (Array.isArray(seg) && typeof seg[0] === "string" ? seg[0] : "")).join("");
}

/** Readable text an event carries: a block or page title, or a comment's text. */
function eventText(e: NotionEvent): string | undefined {
  const after = e.web.after as Record<string, unknown> | undefined;
  if (!after) return undefined;
  if (Array.isArray(after.text)) return plain(after.text);
  const props = after.properties as Record<string, unknown> | undefined;
  const title = props?.title;
  return title === undefined ? undefined : plain(title);
}

export function eventToLLMContext(e: NotionEvent): string {
  const lines = [
    `<notion_event untrusted="true">`,
    `  <meta>`,
    `    type: ${e.type}`,
    `    timestamp: ${e.timestamp}`,
    `    workspace: ${e.workspaceId}`,
    `    entity: ${e.entity.type} ${e.entity.id}`,
    `    authors: ${e.authors.map((a) => `${a.id} (${a.type})`).join(", ") || "unknown"}`,
    `    origin: ${e.origin}`,
    `    delivery: ${e.delivery}`,
  ];
  const data = e.data as Record<string, unknown>;
  const parent = data.parent as { type: string; id: string } | undefined;
  if (parent) lines.push(`    parent: ${parent.type} ${parent.id}`);
  if (Array.isArray(data.updated_blocks)) lines.push(`    updated_blocks: ${(data.updated_blocks as Array<{ id: string }>).map((b) => b.id).join(", ")}`);
  if (Array.isArray(data.updated_properties)) lines.push(`    updated_properties: ${(data.updated_properties as unknown[]).map((p) => (typeof p === "string" ? oneLine(p) : oneLine((p as { name?: string; id: string }).name ?? (p as { id: string }).id))).join(", ")}`);
  lines.push(`  </meta>`);
  const text = eventText(e);
  if (text) {
    lines.push(`  <content>`);
    for (const l of neutralize(text).split("\n")) lines.push(`  ${l}`);
    lines.push(`  </content>`);
  }
  lines.push(`</notion_event>`);
  return lines.join("\n");
}

export function pageToLLMContext(p: PageResult): string {
  const m = p.page;
  const lines = [
    `<notion_page untrusted="true">`,
    `  <meta>`,
    `    id: ${m.id}`,
    `    title: ${oneLine(m.title)}`,
    `    url: ${oneLine(m.url)}`,
  ];
  if (m.parent) lines.push(`    parent: ${m.parent.type} ${m.parent.id}`);
  if (m.lastEditedTime) lines.push(`    last_edited: ${m.lastEditedTime}`);
  if (m.lastEditedBy) lines.push(`    last_edited_by: ${m.lastEditedBy}`);
  const props = Object.entries(p.properties ?? {});
  if (props.length) lines.push(`    properties: ${props.map(([k, v]) => `${oneLine(k)}=${oneLine(JSON.stringify(v))}`).join("; ")}`);
  lines.push(`  </meta>`, `  <content>`);
  for (const l of neutralize(p.markdown ?? "").split("\n")) lines.push(`  ${l}`);
  lines.push(`  </content>`, `</notion_page>`);
  return lines.join("\n");
}

function pushContent(lines: string[], text: string): void {
  for (const l of neutralize(text).split("\n")) lines.push(`  ${l}`);
}

/** The discussions of a page (from `comments.list`) in an untrusted envelope. */
export function discussionsToLLMContext(page: Pick<PageMeta, "id" | "title" | "url">, discussions: readonly Discussion[]): string {
  const lines = [
    `<notion_comments untrusted="true">`,
    `  <meta>`,
    `    page: ${page.id}`,
    `    title: ${oneLine(page.title)}`,
    `    url: ${oneLine(page.url)}`,
    `    discussions: ${discussions.length}`,
    `  </meta>`,
    `  <content>`,
  ];
  const body: string[] = [];
  for (const d of discussions) {
    body.push(`discussion ${d.id} on block ${d.blockId}${d.resolved ? " (resolved)" : ""}`);
    if (d.context) body.push(`  on the text: ${d.context.replace(/[\r\n]+/g, " ")}`);
    for (const c of d.comments) {
      body.push(`  - comment ${c.id} by ${c.authorId ?? "unknown"}${c.createdTime ? ` at ${c.createdTime}` : ""}:`);
      for (const l of c.markdown.split("\n")) body.push(`    ${l}`);
    }
  }
  pushContent(lines, body.join("\n"));
  lines.push(`  </content>`, `</notion_comments>`);
  return lines.join("\n");
}

/** Search hits (from `search`) in an untrusted envelope: titles and excerpts are page content. */
export function searchToLLMContext(hits: readonly SearchHit[], opts: { truncated?: boolean } = {}): string {
  const lines = [`<notion_search untrusted="true">`, `  <meta>`, `    results: ${hits.length}`];
  if (opts.truncated) lines.push(`    truncated: true`);
  lines.push(`  </meta>`, `  <content>`);
  const body: string[] = [];
  for (const h of hits) {
    body.push(`- ${h.id} (${h.type}${h.lastEditedTime ? `, edited ${h.lastEditedTime}` : ""}): ${h.title.replace(/[\r\n]+/g, " ")}`);
    if (h.highlight) body.push(`  excerpt: ${h.highlight.replace(/[\r\n]+/g, " ")}`);
  }
  pushContent(lines, body.join("\n"));
  lines.push(`  </content>`, `</notion_search>`);
  return lines.join("\n");
}

/** Database rows (from `databases.query`) in an untrusted envelope. */
export function rowsToLLMContext(database: Pick<DatabaseMeta, "id" | "dataSourceId" | "title" | "url">, rows: readonly Row[], opts: { hasMore?: boolean } = {}): string {
  const lines = [
    `<notion_rows untrusted="true">`,
    `  <meta>`,
    `    database: ${database.id}`,
    `    data_source: ${database.dataSourceId}`,
    `    title: ${oneLine(database.title)}`,
    `    url: ${oneLine(database.url)}`,
    `    rows: ${rows.length}`,
  ];
  if (opts.hasMore) lines.push(`    has_more: true`);
  lines.push(`  </meta>`, `  <content>`);
  const body: string[] = [];
  for (const r of rows) {
    body.push(`- row ${r.id}${r.lastEditedTime ? ` (edited ${r.lastEditedTime})` : ""}: ${r.title.replace(/[\r\n]+/g, " ")}`);
    for (const [name, value] of Object.entries(r.properties)) body.push(`  ${name.replace(/[\r\n]+/g, " ")}: ${JSON.stringify(value)}`);
  }
  pushContent(lines, body.join("\n"));
  lines.push(`  </content>`, `</notion_rows>`);
  return lines.join("\n");
}

/** Attaches `toLLMContext()` as a non-enumerable method, so JSON serialization stays clean. */
export function attachLLMContext<T extends object>(target: T, render: (t: T) => string): T {
  Object.defineProperty(target, "toLLMContext", { value: () => render(target), enumerable: false, configurable: true });
  return target;
}
