import { C } from "../categories.js";
import type { Extractor } from "../extractor.js";
import { parseArtifacts } from "../../metaintel/artifacts.js";

/** Catalog collectors (see metaintel/bindings.ts) run on whatever the crawler already fetched. */
export const metaintelExtractor: Extractor = {
  id: "metaintel",
  version: "1.0.0",
  description: "Header and file-format metadata: validators, CSP, server timing, links, PDF revisions, XMP, fonts, SVG, source maps, manifests, lockfiles, SBOMs, container and STAC descriptors.",
  kinds: "all",
  categories: [C.technical],
  timeoutMs: 2000,
  async run(ctx) {
    const r = ctx.response;
    for (const f of parseArtifacts(r.headers, r.status >= 400 ? Buffer.alloc(0) : r.body, r.finalUrl)) {
      ctx.add(C.technical, f.field, f.value, { status: "observed", method: f.method });
    }
  },
};
