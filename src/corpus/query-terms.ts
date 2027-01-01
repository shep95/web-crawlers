/**
 * Corpus query terms. Keep combining marks: deleting them can destroy words in
 * Indic, Arabic and other scripts. NFC unifies canonically equivalent spellings.
 * This is a first-stage lexical fix; locale-specific segmentation and matching
 * index configurations are separate work.
 */
const STOP = new Set("a an and are as at be by can do does for from has have how i in is it its me my of on or show that the their there these this to was what when where which who why will with find list about any all get tell give please".split(" "));

function canonical(s: string): string {
  return s.toLowerCase().normalize("NFC");
}

function validTerm(s: string): boolean {
  // Preserve the existing minimum-length rule for Latin ASCII queries. A single
  // non-ASCII letter/number can be meaningful in other writing systems.
  return /^[\p{L}\p{N}]/u.test(s) && (Array.from(s).length > 1 || /[^\x00-\x7f]/u.test(s));
}

export function questionTerms(q: string): string[] {
  const terms = canonical(q)
    .replace(/[^\p{L}\p{N}\p{M}\s.-]/gu, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[.\p{M}-]+|[.-]+$/gu, ""));
  return [...new Set(terms.filter((t) => validTerm(t) && !STOP.has(t)))].slice(0, 12);
}

/** Construct safe prefix tsquery lexemes without removing Unicode combining marks.
 * PostgreSQL index language/segmentation remains a separate retrieval concern. */
export function pgTsQuery(terms: string[]): string {
  return terms
    .map((t) => canonical(t).replace(/[^\p{L}\p{N}\p{M}]/gu, "").replace(/^\p{M}+/u, ""))
    .filter(validTerm)
    .map((t) => `${t}:*`)
    .join(" | ");
}
