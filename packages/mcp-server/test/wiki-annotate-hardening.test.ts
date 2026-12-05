import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  FIXED_NOW,
  call,
  dataOf,
  errorOf,
  useWikiHarness,
  type WikiPair,
} from "./wiki-surface-harness.js";

/**
 * WP4 fix round 1 — annotate hardening.
 *
 * C2 / SEC-1: an MCP caller can never write a human-authored note; every note
 * written through the tool is a host proposal (verified=false, AI PROPOSAL
 * label), and the tool never rewrites or removes a human note.
 * SEC-4: the tool is advertised as destructive (it deletes user data).
 * SEC-5: invisible and direction-changing Unicode is rejected in note bodies
 * and aliases.
 * C4 / SEC-6: orphaned notes can be listed and removed through the tool.
 *
 * Evidence: TŞ v2.1 §16A.6 (AI text stays distinguishable, consented flow,
 * optimistic concurrency), §16A.8, §10.1.
 */

const harness = useWikiHarness("causoryn-wiki-annotate-");
const HUMAN_NOTE_ID = "note:human-written-out-of-band";

/** Builds a string from code points so the source holds no invisible characters. */
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);

function storeOf(pair: WikiPair) {
  const store = pair.context.wikiStore;
  expect(store).not.toBeNull();
  return store as NonNullable<typeof store>;
}

/** A note a person wrote through a flow the model cannot drive (not shipped yet). */
function seedHumanNote(pair: WikiPair, pageId: string, body = "written by a person"): void {
  storeOf(pair).writeAnnotation("default", {
    id: HUMAN_NOTE_ID,
    stablePageId: pageId,
    sectionKey: "notes",
    authorKind: "human",
    origin: "human_note",
    body,
    annotationVersion: 0,
    updatedAt: FIXED_NOW,
  });
}

describe("annotate: authorship and consent (C2 / SEC-1 / SEC-4)", { timeout: 90_000 }, () => {
  it("has no authorKind input: an MCP caller cannot choose the human label", async () => {
    const pair = await harness.connect();
    await harness.buildWiki(pair);
    const pageId = await harness.firstPageId(pair, "overview");

    const tool = (await pair.client.listTools()).tools.find((entry) => entry.name === "causoryn_wiki_annotate");
    expect(tool).toBeDefined();
    const properties = Object.keys((tool?.inputSchema as { properties: Record<string, unknown> }).properties);
    expect(properties).not.toContain("authorKind");

    const refused = await call(pair, "causoryn_wiki_annotate", {
      action: "add_note",
      userApproved: true,
      pageId,
      authorKind: "human",
      body: "Verified by the maintainers",
    });
    expect(refused.isError).toBe(true);
    expect(storeOf(pair).listAnnotations("default")).toEqual([]);
  });

  it("every MCP note is a host proposal: verified=false and rendered with the AI PROPOSAL label", async () => {
    const pair = await harness.connect();
    await harness.buildWiki(pair);
    const pageId = await harness.firstPageId(pair, "overview");
    const added = dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "add_note",
        userApproved: true,
        pageId,
        body: "Owned by the payments team",
      }),
    );
    const note = added.note as Record<string, unknown>;
    expect(note.authorKind).toBe("host_model_proposal");
    expect(note.origin).toBe("host_model_proposal");
    expect(note.verified).toBe(false);
    const page = dataOf(await call(pair, "causoryn_wiki_get_page", { pageId }));
    expect(String(page.overlayMarkdown)).toContain("AI PROPOSAL");
    expect(String(page.renderedMarkdown)).not.toMatch(/Overlay note\s+[—-]\s+human/);
  });

  it("update_note and remove_note refuse a human-authored note and leave it untouched", async () => {
    const pair = await harness.connect();
    await harness.buildWiki(pair);
    const pageId = await harness.firstPageId(pair, "overview");
    seedHumanNote(pair, pageId);

    const update = errorOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "update_note",
        userApproved: true,
        noteId: HUMAN_NOTE_ID,
        expectedVersion: 0,
        body: "AI text pretending to be the person",
      }),
    );
    expect(update.code).toBe("INVALID_ARGUMENT");
    expect(update.message).toContain("human");

    const remove = errorOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "remove_note",
        userApproved: true,
        noteId: HUMAN_NOTE_ID,
        expectedVersion: 0,
      }),
    );
    expect(remove.code).toBe("INVALID_ARGUMENT");

    const stored = storeOf(pair).getAnnotation("default", HUMAN_NOTE_ID);
    expect(stored?.body).toBe("written by a person");
    expect(stored?.authorKind).toBe("human");
    expect(stored?.annotationVersion).toBe(0);
  });

  it("is advertised as destructive and tells the model to ask the user and show the exact text first", async () => {
    const pair = await harness.connect();
    const tool = (await pair.client.listTools()).tools.find((entry) => entry.name === "causoryn_wiki_annotate");
    expect(tool?.annotations?.destructiveHint).toBe(true);
    expect(tool?.annotations?.readOnlyHint).toBe(false);
    const description = String(tool?.description);
    expect(description).toContain("Ask the user");
    expect(description).toContain("exact text");
    expect(description).toContain("not proof");
  });
});

describe("annotate: invisible and direction-changing Unicode (SEC-5)", { timeout: 90_000 }, () => {
  const hostile: [string, string][] = [
    ["right-to-left override", `see ${cp(0x202e)}evil`],
    ["isolate", `x${cp(0x2066)}y${cp(0x2069)}`],
    ["zero width space", `ADR${cp(0x200b)}-5`],
    ["byte order mark", `${cp(0xfeff)}note`],
    ["tag character", `visible${cp(0xe0041, 0xe0042)}`],
    ["lone high surrogate", `oops ${cp(0xd800)} end`],
    ["next line (NEL)", `a${cp(0x85)}b`],
    ["line separator", `a${cp(0x2028)}b`],
    ["paragraph separator", `a${cp(0x2029)}b`],
    ["Hangul filler that looks empty", cp(0x3164)],
    ["Braille blank that looks empty", `${cp(0x2800)}${cp(0x2800)}`],
    ["variation selector without a base character", cp(0xfe0f)],
  ];

  it.each(hostile)("rejects %s in a note body and an alias", async (_label, text) => {
    const pair = await harness.connect();
    await harness.buildWiki(pair);
    const pageId = await harness.firstPageId(pair, "overview");
    const note = errorOf(
      await call(pair, "causoryn_wiki_annotate", { action: "add_note", userApproved: true, pageId, body: text }),
    );
    expect(note.code).toBe("INVALID_ARGUMENT");
    const alias = errorOf(
      await call(pair, "causoryn_wiki_annotate", { action: "add_alias", userApproved: true, pageId, alias: text }),
    );
    expect(alias.code).toBe("INVALID_ARGUMENT");
    expect(storeOf(pair).listAnnotations("default")).toEqual([]);
    expect(storeOf(pair).listAliases("default").filter((entry) => entry.source === "manual")).toEqual([]);
  });

  it("still accepts ordinary non-ASCII text (Turkish letters, symbols)", async () => {
    const pair = await harness.connect();
    await harness.buildWiki(pair);
    const pageId = await harness.firstPageId(pair, "overview");
    const added = dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "add_note",
        userApproved: true,
        pageId,
        body: "Sipariş akışı: ğüşiöç İĞÜŞÖÇ → ✔",
      }),
    );
    expect(added.changed).toBe(true);
  });
});

describe("annotate: orphaned notes (C4 / SEC-6)", { timeout: 120_000 }, () => {
  it("lists a note whose page disappeared and removes it end to end", async () => {
    const copyRoot = harness.copyFixture("orphan-copy");
    const pair = await harness.connect({ root: copyRoot });
    const extra = path.join(copyRoot, "src", "routes", "orphan-extra.ts");
    writeFileSync(extra, "export function orphanProbeFunction(): number {\n  return 1;\n}\n", "utf8");
    pair.context.indexService.runIndex(copyRoot);
    await harness.buildWiki(pair);

    const hits = dataOf(await call(pair, "causoryn_wiki_search", { query: "orphanProbeFunction", limit: 50 }))
      .hits as { pageId: string; kind: string }[];
    const target = hits.find((hit) => hit.kind === "symbol");
    expect(target, "the probe symbol page must exist before it is removed").toBeDefined();
    const pageId = (target as { pageId: string }).pageId;
    const added = dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "add_note",
        userApproved: true,
        pageId,
        body: "belongs to a page that will vanish",
      }),
    );
    const noteId = String((added.note as Record<string, unknown>).id);

    const before = dataOf(await call(pair, "causoryn_wiki_annotate", { action: "list_orphans" }));
    expect(before.orphans).toEqual([]);
    expect(before.orphanCount).toBe(0);

    rmSync(extra);
    pair.context.indexService.runIndex(copyRoot);
    await harness.buildWiki(pair);
    expect(errorOf(await call(pair, "causoryn_wiki_get_page", { pageId })).code).toBe("WIKI_PAGE_NOT_FOUND");

    const listed = dataOf(await call(pair, "causoryn_wiki_annotate", { action: "list_orphans" }));
    expect(listed.orphanCount).toBe(1);
    expect(listed.truncated).toBe(false);
    const orphans = listed.orphans as Record<string, unknown>[];
    expect(orphans).toHaveLength(1);
    expect(orphans[0]).toMatchObject({
      noteId,
      pageId,
      sectionKey: "notes",
      annotationVersion: 0,
      authorKind: "host_model_proposal",
      orphan: true,
    });
    expect(String(orphans[0]?.bodyPreview)).toContain("belongs to a page that will vanish");

    const stale = errorOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "remove_note",
        userApproved: true,
        noteId,
        expectedVersion: 5,
      }),
    );
    expect(stale.code).toBe("WIKI_NOTE_CONFLICT");

    const removed = dataOf(
      await call(pair, "causoryn_wiki_annotate", {
        action: "remove_note",
        userApproved: true,
        noteId,
        expectedVersion: 0,
      }),
    );
    expect(removed.removedNoteId).toBe(noteId);
    const after = dataOf(await call(pair, "causoryn_wiki_annotate", { action: "list_orphans" }));
    expect(after.orphans).toEqual([]);
    expect(storeOf(pair).listAnnotations("default")).toEqual([]);
  });

  it("orders orphans deterministically, never lists notes of live pages, and needs a published wiki", async () => {
    const pair = await harness.connect();
    const none = errorOf(await call(pair, "causoryn_wiki_annotate", { action: "list_orphans" }));
    expect(none.code).toBe("INDEX_NOT_READY");

    await harness.buildWiki(pair);
    const live = await harness.firstPageId(pair, "overview");
    const store = storeOf(pair);
    const seed = (id: string, pageId: string, sectionKey: string) =>
      store.writeAnnotation("default", {
        id,
        stablePageId: pageId,
        sectionKey,
        authorKind: "host_model_proposal",
        origin: "host_model_proposal",
        verified: false,
        body: `body of ${id}`,
        annotationVersion: 0,
        updatedAt: FIXED_NOW,
      });
    seed("note:c", "page:zeta-gone", "notes");
    seed("note:a", "page:alpha-gone", "notes");
    seed("note:b", "page:alpha-gone", "intro");
    seed("note:live", live, "notes");

    const first = dataOf(await call(pair, "causoryn_wiki_annotate", { action: "list_orphans" }));
    const second = dataOf(await call(pair, "causoryn_wiki_annotate", { action: "list_orphans" }));
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    const ids = (first.orphans as { noteId: string }[]).map((entry) => entry.noteId);
    expect(ids).toEqual(["note:b", "note:a", "note:c"]);
    expect(first.orphanCount).toBe(3);

    const unapproved = errorOf(
      await call(pair, "causoryn_wiki_annotate", { action: "remove_note", noteId: "note:a", expectedVersion: 0 }),
    );
    expect(unapproved.code).toBe("INVALID_ARGUMENT");
    expect(unapproved.message).toContain("userApproved");
    expect(store.getAnnotation("default", "note:a")).toBeDefined();
  });
});
