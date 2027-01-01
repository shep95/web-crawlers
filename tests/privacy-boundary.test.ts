import { describe, expect, it } from "vitest";
import { credentialBearingUrl, redactCredentialUrls } from "../src/text/url-privacy.js";
import { redactSecrets, redactValue } from "../src/corpus/redact.js";
import { redactForIndex } from "../src/text/secrets.js";
import { checkUrl } from "../src/net/ip-guard.js";

describe("credential privacy boundaries", () => {
  it.each(["https://example.test/?token=z", "https://example.test/?%61pi_key=z", "https://example.test/#access_token=z", "https://example.test/?X-Amz-Signature=z", "https://alice:pw@example.test/a"])("rejects credential URL %s", url => {
    expect(credentialBearingUrl(url)).toBe(true);
    expect(checkUrl(url).ok).toBe(false);
    expect(redactCredentialUrls(url).text).not.toContain("?");
    expect(redactCredentialUrls(url).text).not.toContain("alice");
  });
  it("keeps public URLs intact", () => {
    const url = "https://example.test/?q=books";
    expect(credentialBearingUrl(url)).toBe(false);
    expect(checkUrl(url).ok).toBe(true);
    expect(redactCredentialUrls(url).text).toBe(url);
  });
  it("scrubs short credential values, cyclic structures and search excerpts", () => {
    const r = redactValue({ headers: { api_key: "a" }, data: [{ token: "b" }], ordinary: "ok" });
    expect(r.total).toBe(2);
    expect(r.value.headers.api_key).toBe("[REDACTED:credential_field]");
    const v: Record<string, unknown> = {};
    v.self = v;
    expect(redactValue(v).counts.structure_limit).toBe(1);
    expect(redactForIndex("https://example.test/private?token=rawSecret", 500)).not.toContain("rawSecret");
    expect(redactSecrets(redactSecrets("password=abcdef").text).total).toBe(0);
  });
});
