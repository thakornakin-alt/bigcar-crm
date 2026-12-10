const googleEndpoint = "https://oauth2.googleapis.com/token";
const role = "bigcar_catalog_reader";
const minimumValidity = 30;
const maximumMachineLifetime = 600;

function httpsUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("A trusted HTTPS credential endpoint is required");
  }
  return url;
}

async function tokenRequest(endpoint, fields, fetchImpl) {
  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      body: new URLSearchParams(fields),
      redirect: "error",
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) throw new Error();
    const result = await response.json();
    if (typeof result.access_token !== "string" || !result.access_token ||
        String(result.token_type).toLowerCase() !== "bearer") throw new Error();
    return result;
  } catch {
    throw new Error("Approved credential provider did not issue a usable token");
  }
}

function cachedCredential(issue, now) {
  let cached;
  let pending;
  return async () => {
    if (cached && cached.expiresAt - now() > minimumValidity * 1000) return cached.value;
    if (!pending) {
      pending = Promise.resolve().then(issue).then(result => {
        cached = result;
        return result.value;
      }).finally(() => { pending = undefined; });
    }
    return pending;
  };
}

export function createMachineCredential(config, { fetchImpl = fetch, now = Date.now } = {}) {
  const { issuer, tokenEndpoint, clientID, clientSecret, audience, subject, scope } = config;
  const issuerUrl = httpsUrl(issuer);
  const tokenUrl = httpsUrl(tokenEndpoint);
  if (!clientID || !clientSecret || !audience || !scope || tokenUrl.origin !== issuerUrl.origin ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(subject ?? "") ||
      subject === "00000000-0000-0000-0000-000000000000") {
    throw new Error("Complete an approved machine credential configuration first");
  }
  return cachedCredential(async () => {
    const result = await tokenRequest(tokenUrl, {
      grant_type: "client_credentials", client_id: clientID, client_secret: clientSecret, scope
    }, fetchImpl);
    let header, claims;
    try {
      const [encodedHeader, encodedClaims, signature, ...extra] = result.access_token.split(".");
      if (!signature || extra.length) throw new Error();
      header = JSON.parse(Buffer.from(encodedHeader, "base64url"));
      claims = JSON.parse(Buffer.from(encodedClaims, "base64url"));
    } catch {
      throw new Error("Machine issuer did not supply the expected JWT");
    }
    const time = Math.floor(now() / 1000);
    const audiences = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
    // The credential is obtained over HTTPS; Supabase verifies the signature
    // before reading a row. These checks reject unintended tokens at the runner.
    if (!["ES256", "RS256"].includes(header?.alg) || !header?.kid ||
        claims?.iss !== issuer || claims?.sub !== subject || claims?.role !== role ||
        audiences.length !== 1 || audiences[0] !== audience ||
        !Number.isInteger(claims.iat) || !Number.isInteger(claims.exp) ||
        claims.iat > time || claims.exp - claims.iat > maximumMachineLifetime ||
        claims.exp <= time + minimumValidity ||
        (claims.nbf != null && (!Number.isInteger(claims.nbf) || claims.nbf > time))) {
      throw new Error("Issued machine JWT does not match the reviewed claims");
    }
    return { value: result.access_token, expiresAt: claims.exp * 1000 };
  }, now);
}

export function createGoogleReadCredential({ clientID, clientSecret, refreshToken, scope }, { fetchImpl = fetch, now = Date.now } = {}) {
  if (!clientID || !clientSecret || !refreshToken ||
      !["https://www.googleapis.com/auth/spreadsheets.readonly", "https://www.googleapis.com/auth/gmail.readonly"].includes(scope)) {
    throw new Error("A dedicated Google read-only refresh grant is required");
  }
  return cachedCredential(async () => {
    const result = await tokenRequest(googleEndpoint, {
      grant_type: "refresh_token", client_id: clientID, client_secret: clientSecret, refresh_token: refreshToken
    }, fetchImpl);
    if (result.scope !== scope || !Number.isInteger(result.expires_in) || result.expires_in <= minimumValidity) {
      throw new Error("Google did not confirm the dedicated read-only scope");
    }
    return { value: result.access_token, expiresAt: now() + result.expires_in * 1000 };
  }, now);
}
