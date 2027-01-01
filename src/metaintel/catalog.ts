/**
 * Aureon metadata catalog: 84 roots x 3 domain branches x 7 analytical dimensions x 3 leaves = 7,392 nodes.
 * These are analysis templates, not data sources or observations. What actually runs under each root is
 * declared in bindings.ts. Levels below the leaves are generated on demand and never materialised.
 */
const ROOTS: Array<[string, string[]]> = [
  ["Certificate transparency logs", ["certificate identity", "issuer and validity", "public log proofs"]],
  ["Passive DNS records", ["record types", "observation windows", "resolver coverage"]],
  ["BGP routing announcements", ["prefixes and origin AS", "route history", "collector coverage"]],
  ["RPKI records", ["route origin authorizations", "validation states", "publication history"]],
  ["HTTP ETags", ["validator types", "resource versions", "cache semantics"]],
  ["Favicon hashes", ["image fingerprints", "similarity clusters", "collision controls"]],
  ["JavaScript source maps", ["mapping format", "published source references", "build version"]],
  ["Content security policy headers", ["policy directives", "resource origins", "policy changes"]],
  ["Server timing headers", ["metric names", "reported durations", "measurement variability"]],
  ["HTTP link headers", ["relation types", "resource references", "link evolution"]],
  ["DNS TXT records", ["record purpose", "published service identifiers", "record history"]],
  ["Email authentication records", ["authentication policy", "authorized sending domains", "policy evolution"]],
  ["Web application manifests", ["application identity", "display settings", "declared capabilities"]],
  ["JSON-LD structured data", ["entity types", "property vocabulary", "public entity links"]],
  ["Accessibility trees", ["roles", "accessible names", "hierarchy"]],
  ["Package lockfiles", ["package identity", "resolved versions", "dependency graph"]],
  ["Container image manifests", ["image identity", "platform descriptors", "layer digests"]],
  ["Software bills of materials (SBOM)", ["component identity", "version relationships", "license declarations"]],
  ["Font metadata", ["font family", "format and licensing", "version metadata"]],
  ["SVG metadata", ["vector structure", "document attributes", "generator metadata"]],
  ["PDF incremental revisions", ["revision boundaries", "public document changes", "format consistency"]],
  ["Image XMP metadata", ["namespace fields", "editing metadata", "rights declarations"]],
  ["Image IPTC metadata", ["caption fields", "credit fields", "rights declarations"]],
  ["Satellite imagery metadata", ["sensor metadata", "acquisition time", "spatial resolution"]],
  ["Public timestamping logs", ["statement digest", "timestamp evidence", "verification chain"]],
  ["Software transparency logs", ["artifact identity", "signing evidence", "inclusion proofs"]],
  ["Certificate Transparency", ["log inventory", "certificate records", "coverage history"]],
  ["Sigstore Rekor", ["artifact statements", "signature verification", "log inclusion"]],
  ["Common Crawl", ["crawl indexes", "capture records", "collection coverage"]],
  ["RIPE RIS", ["routing collectors", "route observations", "sampling coverage"]],
  ["PeeringDB", ["network records", "exchange records", "facility records"]],
  ["Software Heritage", ["content identifiers", "revision graph", "archive coverage"]],
  ["OpenAlex", ["works", "institutions", "citation graph"]],
  ["Crossref", ["DOI records", "publication relations", "deposit history"]],
  ["GLEIF", ["legal entity identifiers", "registration status", "reported parent relationships"]],
  ["Wikidata", ["entities", "statements and qualifiers", "reference quality"]],
  ["Internet Archive", ["capture indexes", "archived public resources", "capture gaps"]],
  ["File hash changes", ["hash algorithms", "version transitions", "collision uncertainty"]],
  ["Certificate issuance patterns", ["issuance counts", "renewal intervals", "seasonality"]],
  ["Software dependency changes", ["version transitions", "dependency additions", "dependency removals"]],
  ["Update frequency", ["interval distributions", "seasonality", "missing observations"]],
  ["Corporate record changes", ["registration events", "status transitions", "reporting lag"]],
  ["Synchronized publication timestamps", ["publication windows", "time-zone normalization", "chance coincidence"]],
  ["Recurring document structures", ["layout features", "template families", "similarity baselines"]],
  ["Network routing changes", ["route transitions", "aggregate stability", "collector disagreement"]],
  ["Shared external service dependencies", ["public dependency categories", "aggregate overlap", "shared-provider baseline"]],
  ["Historical metadata crawler", ["capture timelines", "version comparison", "archive completeness"]],
  ["Relationship metadata crawler", ["entity graph", "edge evidence", "relationship confidence"]],
  ["Software provenance crawler", ["artifact lineage", "signature evidence", "dependency history"]],
  ["Infrastructure metadata crawler", ["public network records", "aggregate changes", "coverage quality"]],
  ["Semantic metadata crawler", ["term distributions", "ontology mapping", "meaning changes"]],
  ["Document metadata crawler", ["format detection", "public descriptive fields", "document versions"]],
  ["Temporal metadata crawler", ["event windows", "interval distributions", "change points"]],
  ["Conventional website crawler", ["public links", "document descriptors", "crawl coverage"]],
  ["Negative-space metadata", ["expected observations", "missingness mechanisms", "coverage gaps"]],
  ["Temporal drift metadata", ["interval deviations", "seasonal baselines", "clock uncertainty"]],
  ["Structural fingerprint metadata", ["structural descriptors", "similarity measures", "collision baselines"]],
  ["Transformation metadata", ["version pairs", "change operations", "transformation confidence"]],
  ["Propagation metadata", ["public citation chains", "aggregate diffusion rates", "reporting delays"]],
  ["Contradiction metadata", ["claim pairs", "disagreement types", "source independence"]],
  ["Disappearance metadata", ["last observation", "availability checks", "alternative explanations"]],
  ["Persistence metadata", ["stable features", "observation windows", "survival curves"]],
  ["Synchronization metadata", ["coincidence windows", "null distributions", "multiple testing"]],
  ["Semantic drift metadata", ["term contexts", "distribution shifts", "language variation"]],
  ["Dependency evolution metadata", ["dependency graphs", "version changes", "ecosystem baselines"]],
  ["Reconstruction metadata", ["surviving public evidence", "candidate states", "reconstruction error"]],
  ["Uncertainty metadata", ["measurement error", "source reliability", "calibration"]],
  ["Absence-duration metadata", ["expected event intervals", "censoring", "observation gaps"]],
  ["Cross-domain metadata", ["schema alignment", "aggregate relationships", "confounding controls"]],
  ["Digital entropy", ["probability distributions", "entropy estimator", "sampling sensitivity"]],
  ["Informational gravity", ["reference graph", "centrality measures", "popularity baseline"]],
  ["Data decay", ["record age", "verified accuracy", "decay curve"]],
  ["Semantic echoes", ["concept representations", "semantic similarity", "false matches"]],
  ["Historical shadows", ["surviving public references", "archive coverage", "historical uncertainty"]],
  ["Informational resistance", ["correction events", "aggregate update delays", "source coverage"]],
  ["Structural convergence", ["feature trajectories", "convergence metrics", "shared constraints"]],
  ["Event resonance", ["event series", "lagged correlations", "null models"]],
  ["Information asymmetry", ["coverage differences", "distribution divergence", "sampling bias"]],
  ["Metadata inheritance", ["public artifact lineage", "attribute retention", "transformation evidence"]],
  ["Contextual displacement", ["original public context", "reuse context", "context divergence"]],
  ["Informational half-life", ["relevance definition", "survival model", "validation horizon"]],
  ["Observation bias", ["sampling frame", "selection effects", "sensitivity analysis"]],
  ["Relational decay", ["edge persistence", "relationship strength", "measurement drift"]],
  ["Predictive residuals", ["forecast errors", "calibration", "out-of-sample evaluation"]],
];

export const DIMENSIONS: Array<[string, [string, string, string]]> = [
  ["definition", ["meaning", "units", "scope"]],
  ["evidence", ["public source", "provenance", "observation window"]],
  ["measurement", ["estimator", "baseline", "sampling"]],
  ["relationships", ["aggregate associations", "alternative explanations", "confounders"]],
  ["change", ["historical baseline", "observed transition", "trend uncertainty"]],
  ["validation", ["independent evidence", "null hypothesis", "error bounds"]],
  ["governance", ["authorization", "data minimization", "retention"]],
];

/** Refinements used below the leaf level (the file's recursive expansion rule). */
export const REFINEMENTS = ["subtype", "observation granularity", "evidence", "measurement", "comparison", "time", "uncertainty", "governance"] as const;
export const MAX_DEPTH = 8;

export interface CatalogNode { id: string; depth: number; label: string; root: number; children: number; kind: "root" | "branch" | "dimension" | "leaf" | "refinement"; template: true }

/** Node by dotted id, e.g. "1", "1.2", "1.2.3", "1.2.3.1", "1.2.3.1.4". Returns null for unknown ids. */
export function node(id: string): CatalogNode | null {
  if (!/^[1-9]\d?(\.[1-9])*$/.test(id)) return null;
  const p = id.split(".").map(Number);
  const depth = p.length;
  const root = ROOTS[p[0] - 1];
  if (!root || depth > MAX_DEPTH) return null;
  const base = { id, depth, root: p[0], template: true as const };
  if (depth === 1) return { ...base, label: root[0], children: 3, kind: "root" };
  const branch = root[1][p[1] - 1];
  if (!branch) return null;
  if (depth === 2) return { ...base, label: branch, children: DIMENSIONS.length, kind: "branch" };
  const dim = DIMENSIONS[p[2] - 1];
  if (!dim) return null;
  if (depth === 3) return { ...base, label: dim[0], children: 3, kind: "dimension" };
  const leaf = dim[1][p[3] - 1];
  if (!leaf) return null;
  let label = `${leaf} of ${branch}`;
  // A refinement never repeats on one path, so the tree cannot become circular.
  const used = new Set<number>();
  for (const i of p.slice(4)) {
    if (i > REFINEMENTS.length || used.has(i)) return null;
    used.add(i);
    label = `${REFINEMENTS[i - 1]} of ${label}`;
  }
  return { ...base, label, children: depth >= MAX_DEPTH ? 0 : REFINEMENTS.length - used.size, kind: depth === 4 ? "leaf" : "refinement" };
}

export function children(id: string): CatalogNode[] {
  const parent = node(id);
  if (!parent || !parent.children) return [];
  return Array.from({ length: 9 }, (_, i) => node(`${id}.${i + 1}`)).filter((n): n is CatalogNode => n !== null);
}

export const roots = (): CatalogNode[] => ROOTS.map((_, i) => node(String(i + 1))!);
export const materialisedCount = () => ROOTS.length * (1 + 3 * (1 + DIMENSIONS.length * (1 + 3)));
