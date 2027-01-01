/**
 * What runs under each catalog root. "implemented": code produces the measurement from what the system collects.
 * `limit` says where a measurement is narrower than its title or needs a setting.
 */
export type Status = "implemented";
export interface Binding { root: number; status: Status; runs: string; limit?: string }

const T: Record<Status, Array<[number, string, string?]>> = {
  implemented: [
    [1, "source:certificates"], [3, "source:routing"], [4, "source:rpki"], [5, "parse:entityTag"], [6, "collector:faviconHash + patterns.faviconClusters", "exact matches, fetched when METAINTEL_LOOKUPS=on"],
    [7, "parse:sourceMap + collector:sourceMap", "referenced maps fetched when METAINTEL_LOOKUPS=on"], [8, "parse:contentSecurityPolicy"], [9, "parse:serverTiming"], [10, "parse:linkRelations"],
    [11, "source:dns"], [12, "source:dns + source:dkim", "DKIM needs the selector"], [13, "parse:webManifest + collector:webManifest"], [14, "extractor:html (JSON-LD)"],
    [16, "parse:lockfile"], [17, "parse:containerManifest"], [18, "parse:sbom"], [19, "parse:font"], [20, "parse:svg"],
    [21, "parse:pdfRevisions with object diff", "objects inside compressed streams are not seen"], [22, "parse:xmpPacket"], [23, "parse:iptc"], [24, "source:satellite + parse:satelliteScene"],
    [25, "source:rekorEntry (signed timestamp verified)"], [26, "source:rekorEntry + verify/rekor", "signature check covers hashedrekord entries"], [27, "source:ctlogs"],
    [28, "source:rekorEntry"], [29, "source:commoncrawl"], [30, "source:routing"], [31, "source:peering"], [32, "source:softwareheritage"], [33, "source:openalex"],
    [34, "source:crossref"], [35, "source:gleif"], [36, "source:wikidata"], [37, "source:archive"], [38, "report.contentHash"], [39, "collector:certificates + report"],
    [40, "report.lockfile and sbom"], [41, "analysis:changes"], [43, "analysis:coincidence"], [44, "patterns.templateFamilies"], [45, "source:routing"],
    [46, "patterns.sharedDependencies"], [47, "source:archive + report"], [48, "patterns.referenceCentrality"], [49, "source:softwareheritage + source:rekorEntry"],
    [50, "source:routing + source:dns + domain-intel"], [52, "metadata pipeline + report"], [53, "analysis:changes + changePoint"], [54, "corpus crawler"],
    [55, "compute:negativeSpace"], [56, "analysis:changes.latestIntervalDrift"], [57, "patterns.templateFamilies"], [58, "analysis:changes.transitions + report.vocabulary"],
    [59, "patterns.propagation", "order of first crawl, not of publication"], [60, "compute:contradictions"], [61, "report.disappearance"], [62, "analysis:survival"],
    [63, "analysis:coincidence + falseDiscovery"], [65, "report.lockfile over time"], [66, "report.reconstruction"], [67, "analysis:backtest + compute:brier"],
    [68, "analysis:changes.absentForMs"], [69, "analysis:coincidence"], [70, "analysis:entropy"], [71, "patterns.referenceCentrality"],
    [74, "source:archive + source:commoncrawl"], [76, "report.meaningDrift"], [77, "analysis:coincidence"], [81, "analysis:survival.halfLifeMs"],
    [83, "analysis:survival"], [84, "analysis:backtest + compute:brier"],
    [2, "passive-dns (own observations) + source:passivedns", "covers hosts this system has visited; wider history needs PASSIVE_DNS_URL"],
    [15, "collector:accessibilityTree", "browser tree needs RENDER_JS=on and METAINTEL_LOOKUPS=on; otherwise read from static HTML"],
    [42, "collector:gleif + report", "entities whose LEI appears on a crawled page; needs METAINTEL_LOOKUPS=on"],
    [51, "report.ontology + report.vocabulary", "maps common schema.org types only"],
    [64, "report.meaningShift", "learned from neighbouring words; thin on little text"],
    [72, "report.decay", "match with the source, not truth in the world; compute:decay takes verified checks"],
    [73, "patterns.echoes", "learned from this corpus; weak until it is large"],
    [75, "patterns.resistance", "starts from labelled corrections"],
    [78, "patterns.asymmetry", "between sites this system has crawled"],
    [79, "patterns.inheritance", "along declared lineage only"],
    [80, "patterns.displacement", "sentences reused word for word"],
    [82, "report.changeRate + patterns.sampleComposition", "corrects uneven looking; not which sites were chosen"],
  ],
};

export const BINDINGS: Binding[] = (Object.keys(T) as Status[])
  .flatMap((status) => T[status].map(([root, runs, limit]) => ({ root, status, runs, ...(limit ? { limit } : {}) })))
  .sort((a, b) => a.root - b.root);
