/** Credential-bearing URLs are not public crawler candidates. Do not normalize or
 * remove their parameters and then fetch them: that could change access semantics. */
const CREDENTIAL_KEYS = new Set([
  "password", "passwd", "pwd", "secret", "token", "accesstoken", "authtoken", "idtoken", "refreshtoken",
  "apikey", "clientsecret", "privatekey", "secretkey", "signature", "sig", "sessionid", "sessiontoken",
  "xamzsignature", "xamzcredential", "xamzsecuritytoken", "xgoogsignature", "xgoogcredential",
]);

export function credentialQueryKey(key: string): boolean {
  return CREDENTIAL_KEYS.has(key.toLowerCase().replace(/[^a-z0-9]/g, ""));
}

export function credentialBearingUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return true;
    const sensitive = (params: URLSearchParams) => [...params].some(([k, v]) => v.length > 0 && credentialQueryKey(k));
    return sensitive(url.searchParams) || (url.hash.includes("=") && sensitive(new URLSearchParams(url.hash.slice(1))));
  } catch { return false; }
}

/** Preserve ordinary public URLs verbatim; withhold credential-bearing paths/values
 * entirely in diagnostics and evidence. Never use redacted output for retrieval. */
export function redactCredentialUrls(text: string): { text: string; total: number; userinfo: number } {
  let total = 0;
  let userinfo = 0;
  const output = text.replace(/https?:\/\/[^\s<>"'`]+/gi, raw => {
    if (!credentialBearingUrl(raw)) return raw;
    total++;
    try { const url = new URL(raw); if (url.username || url.password) userinfo++; return url.origin + (url.username || url.password ? "/[REDACTED:url_credentials]" : "/[REDACTED:credential_url]"); }
    catch { return "[REDACTED:credential_url]"; }
  });
  return { text: output, total, userinfo };
}
