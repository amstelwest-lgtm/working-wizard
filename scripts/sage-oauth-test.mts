/**
 * Sage Account OAuth: PKCE, authorize URL, token exchange, refresh, button gate.
 * No live Sage calls. Run: pnpm test:sage-oauth
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SAGE_SIGN_IN_NEEDED } from "../src/lib/sage";
import {
  SAGE_ID_AUTHORIZE_URL,
  SAGE_ID_TOKEN_URL,
  SAGE_OAUTH_AUDIENCE,
  SAGE_OAUTH_REDIRECT_URI,
  SAGE_OAUTH_SCOPES,
  buildSageAuthorizeUrl,
  createSagePkce,
  issueSageOauthStart,
  parseSageOauthEnvelope,
  parseSageTokenResponse,
  readSageOauthPending,
  requestSageToken,
  rotateSageOauthEnvelope,
  sageAccessExpired,
  sageAuthorizationCodeBody,
  sageOauthButtonVisible,
  sageOauthCallbackDecision,
  sageOauthConfigured,
  sageOauthCookieValue,
  sageOauthEnvelope,
  sageOauthSetCookie,
  sageRefreshTokenBody,
  type SageOauthPending,
} from "../src/lib/sage-oauth";
import { SageApiError, sageAuthorizationHeader, sageCall } from "../src/lib/sage-sync";

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

function read(path: string) {
  return readFileSync(resolve(path), "utf8");
}

function sequence(): (size: number) => Uint8Array {
  let n = 0;
  return (size) => {
    n += 1;
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) out[i] = (n * 17 + i) % 255;
    if (out.every((byte) => byte === 0)) out[0] = 1;
    return out;
  };
}

process.env.SAGE_SA_PASSWORD_KEY = "oauth-test-password-key";
delete process.env.SAGE_SA_BASE_URL;

assert(sageOauthConfigured({}) === false, "missing env hides OAuth");
assert(
  sageOauthConfigured({ SAGE_OAUTH_CLIENT_ID: "id-only" }) === false,
  "client id alone does not show the button",
);
assert(
  sageOauthConfigured({ SAGE_OAUTH_CLIENT_SECRET: "secret-only" }) === false,
  "client secret alone does not show the button",
);
assert(
  sageOauthConfigured({ SAGE_OAUTH_CLIENT_ID: "  ", SAGE_OAUTH_CLIENT_SECRET: "secret" }) === false,
  "blank client id hides the button",
);
assert(
  sageOauthConfigured({ SAGE_OAUTH_CLIENT_ID: "id", SAGE_OAUTH_CLIENT_SECRET: "  " }) === false,
  "blank client secret hides the button",
);
assert(
  sageOauthConfigured({ SAGE_OAUTH_CLIENT_ID: " id ", SAGE_OAUTH_CLIENT_SECRET: " secret " }) === true,
  "both env vars show the button",
);
assert(sageOauthButtonVisible(false) === false, "button hidden when the server flag is false");
assert(sageOauthButtonVisible(true) === true, "button shown when the server flag is true");

const card = read("src/components/sage-connect.tsx");
assert(card.includes("Connect with Sage"), "button label");
assert(card.includes('data-sage-oauth="connect"'), "button hook");
assert(card.includes("if (!oauth) return null"), "button is omitted unless the server flag is set");
assert(card.includes("#0B5FFF"), "button uses brand cobalt");
assert(card.includes("SAGE_SIGN_IN_NEEDED"), "401 copy is the sign-in sentence");
assert(!card.includes("SAGE_OAUTH_CLIENT_SECRET"), "the card does not receive the client secret");
assert(!card.includes("SAGE_OAUTH_CLIENT_ID"), "the card does not receive the client id");

const fn = read("src/lib/sage.functions.ts");
assert(fn.includes("oauth: sageOauthConfigured()"), "config reports a boolean, not the secret");
assert(!fn.includes("SAGE_OAUTH_CLIENT_SECRET"), "the server function module does not spell the secret");
assert(!fn.includes("password_enc"), "status still does not return the password column");

const route = read("src/routes/integrations/sage/callback.ts");
assert(
  route.includes('createFileRoute("/integrations/sage/callback")'),
  "callback path is /integrations/sage/callback",
);
assert(!route.includes("access_token"), "the callback route does not put a token in the response");
assert(!read("src/routes/api/sage/sync.ts").includes("/integrations/sage/callback"), "sync route is not the callback");

const pkceRandom = sequence();
const pkceA = createSagePkce(pkceRandom);
const pkceB = createSagePkce(pkceRandom);
assert(pkceA.verifier.length >= 43 && pkceA.verifier.length <= 128, "verifier length");
assert(pkceA.verifier !== pkceB.verifier, "verifier is not a constant");
assert(!pkceA.verifier.includes("="), "verifier is unpadded");
assert(
  pkceA.challenge === createHash("sha256").update(pkceA.verifier).digest("base64url"),
  "S256 challenge is the base64url sha256 of the verifier",
);
assert(pkceA.challenge !== pkceA.verifier, "challenge is not the raw verifier");

const clientId = "11111111-1111-4111-8111-111111111111";
const started = issueSageOauthStart({
  oauthClientId: "oauth-client-test",
  clientId,
  returnPath: `/clients/${clientId}?tab=portal&section=connections`,
  now: 1_700_000_000_000,
  random: sequence(),
});
const authorize = new URL(started.authUrl);
assert(authorize.origin + authorize.pathname === SAGE_ID_AUTHORIZE_URL, "authorize host");
assert(authorize.searchParams.get("audience") === SAGE_OAUTH_AUDIENCE, "audience");
assert(authorize.searchParams.get("response_type") === "code", "response type");
assert(authorize.searchParams.get("client_id") === "oauth-client-test", "client id is the env value");
assert(authorize.searchParams.get("redirect_uri") === SAGE_OAUTH_REDIRECT_URI, "registered redirect");
assert(authorize.searchParams.get("scope") === SAGE_OAUTH_SCOPES, "scopes");
assert(authorize.searchParams.get("state") === started.pending.state, "state matches the sealed value");
assert(authorize.searchParams.get("code_challenge_method") === "S256", "PKCE method");
assert(
  authorize.searchParams.get("code_challenge") ===
    createHash("sha256").update(started.pending.verifier).digest("base64url"),
  "code_challenge matches the verifier",
);
assert(!authorize.searchParams.has("client_secret"), "authorize URL has no client secret");
assert(!started.authUrl.includes("oauth-secret"), "authorize URL has no secret material");
assert(!started.sealed.includes(started.pending.verifier), "sealed state does not contain the verifier");
assert(!started.sealed.includes("oauth-client-test"), "sealed state does not contain the client id");

const opened = readSageOauthPending(started.sealed, 1_700_000_000_000);
assert(opened?.state === started.pending.state, "state round-trips");
assert(opened?.verifier === started.pending.verifier, "verifier round-trips on the server");
assert(opened?.clientId === clientId, "state is bound to the client");
assert(
  opened?.returnPath === `/clients/${clientId}?tab=portal&section=connections`,
  "return path stays on this client",
);
assert(readSageOauthPending(started.sealed, started.pending.exp + 1) === null, "expired state is refused");

const pending = opened as SageOauthPending;
const ok = sageOauthCallbackDecision({
  code: "auth-code",
  state: pending.state,
  oauthError: null,
  pending,
  now: pending.exp - 1,
});
assert(ok.ok === true && ok.verifier === pending.verifier && ok.clientId === clientId, "matching state can be exchanged");
const last = pending.state.at(-1) === "A" ? "B" : "A";
const mismatch = sageOauthCallbackDecision({
  code: "auth-code",
  state: `${pending.state.slice(0, -1)}${last}`,
  oauthError: null,
  pending,
  now: pending.exp - 1,
});
assert(mismatch.ok === false && mismatch.reason === "state" && mismatch.returnPath === "/app", "bad state is not exchanged");
assert(!("verifier" in mismatch), "a bad state does not reveal the verifier");
const denied = sageOauthCallbackDecision({
  code: "auth-code",
  state: pending.state,
  oauthError: "access_denied",
  pending,
  now: pending.exp - 1,
});
assert(denied.ok === false && denied.reason === "denied", "Sage denial does not exchange the code");
assert(denied.ok === false && denied.returnPath === pending.returnPath, "a matching denial returns to the client");

const secret = "oauth-secret-test";
let tokenCalls = 0;
const exchanged = await requestSageToken(
  sageAuthorizationCodeBody({
    clientId: "oauth-client-test",
    clientSecret: secret,
    code: "auth-code",
    redirectUri: SAGE_OAUTH_REDIRECT_URI,
    codeVerifier: pending.verifier,
  }),
  async (url, init) => {
    tokenCalls += 1;
    const target = String(url);
    assert(target === SAGE_ID_TOKEN_URL, "token host");
    const params = new URLSearchParams(String(init?.body ?? ""));
    assert(params.get("grant_type") === "authorization_code", "authorization code grant");
    assert(params.get("client_id") === "oauth-client-test", "token client id");
    assert(params.get("client_secret") === secret, "token client secret stays on the server request");
    assert(params.get("code") === "auth-code", "authorization code");
    assert(params.get("redirect_uri") === SAGE_OAUTH_REDIRECT_URI, "token redirect");
    assert(params.get("code_verifier") === pending.verifier, "PKCE verifier");
    assert(params.get("audience") === null, "audience stays on the authorize request");
    const headers = new Headers(init?.headers);
    assert(headers.get("content-type") === "application/x-www-form-urlencoded", "form body");
    return new Response(
      JSON.stringify({
        access_token: "access-1",
        refresh_token: "refresh-1",
        id_token: "id-token-not-stored",
        expires_in: 28800,
        token_type: "Bearer",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  },
);
assert(tokenCalls === 1, "one token request");
assert(exchanged.accessToken === "access-1" && exchanged.refreshToken === "refresh-1", "tokens parsed");
assert(exchanged.expiresIn === 28800, "documented lifetime");
const stored = sageOauthEnvelope({
  accessToken: exchanged.accessToken,
  refreshToken: exchanged.refreshToken ?? "",
  expiresAt: exchanged.expiresAt,
  basicPassword: "kept-password",
});
assert(!stored.includes("id-token-not-stored"), "id token is not stored");
assert(parseSageOauthEnvelope(stored)?.basicPassword === "kept-password", "basic password stays in the bundle");

let refreshCalls = 0;
const refreshed = await requestSageToken(
  sageRefreshTokenBody({
    clientId: "oauth-client-test",
    clientSecret: secret,
    refreshToken: "refresh-1",
    redirectUri: SAGE_OAUTH_REDIRECT_URI,
  }),
  async (_url, init) => {
    refreshCalls += 1;
    const params = new URLSearchParams(String(init?.body ?? ""));
    assert(params.get("grant_type") === "refresh_token", "refresh grant");
    assert(params.get("refresh_token") === "refresh-1", "previous refresh token");
    assert(params.get("client_secret") === secret, "refresh sends the secret to Sage only");
    return new Response(
      JSON.stringify({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 100 }),
      { status: 200 },
    );
  },
);
assert(refreshCalls === 1, "one refresh request");
const rotated = rotateSageOauthEnvelope(stored, {
  accessToken: refreshed.accessToken,
  refreshToken: refreshed.refreshToken,
  expiresAt: refreshed.expiresAt,
});
const rotatedParsed = parseSageOauthEnvelope(rotated);
assert(rotatedParsed?.accessToken === "access-2", "access token replaced");
assert(rotatedParsed?.refreshToken === "refresh-2", "rotated refresh token is kept");
assert(rotatedParsed?.basicPassword === "kept-password", "basic password survives rotation");
const kept = rotateSageOauthEnvelope(stored, {
  accessToken: "access-3",
  refreshToken: null,
  expiresAt: refreshed.expiresAt,
});
assert(parseSageOauthEnvelope(kept)?.refreshToken === "refresh-1", "omitted refresh token keeps the previous one");

let leaked = false;
try {
  await requestSageToken(sageRefreshTokenBody({
    clientId: "oauth-client-test",
    clientSecret: secret,
    refreshToken: "refresh-1",
    redirectUri: SAGE_OAUTH_REDIRECT_URI,
  }), async () => new Response(secret, { status: 401 }));
} catch (err) {
  leaked = true;
  assert(err instanceof Error && err.message === "sage_token_401", "token failure is a status");
  assert(!err.message.includes(secret), "token failure does not include the secret");
}
assert(leaked, "a rejected token request throws");
assert(parseSageTokenResponse({ access_token: "only-access" }).refreshToken === null, "missing refresh token is null");

assert(sageAccessExpired(1_000, 1_000) === true, "a token at expiry is refreshed");
assert(sageAccessExpired(120_000, 1_000) === false, "a token outside the skew is used");
assert(
  sageAuthorizationHeader({ username: "owner@example.com", password: "secret", accessToken: "tok" }) ===
    "Bearer tok",
  "an OAuth token sends Bearer",
);
assert(
  sageAuthorizationHeader({ username: "owner@example.com", password: "secret", accessToken: "  " }).startsWith(
    "Basic ",
  ),
  "no token keeps Basic auth",
);

let apiCalls = 0;
let refreshes = 0;
const auth = {
  username: "owner@example.com",
  password: "secret",
  apiKey: "test-key",
  companyId: "42",
  accessToken: "expired-access",
  refreshAccessToken: async () => {
    refreshes += 1;
    return "fresh-access";
  },
};
const okBody = await sageCall(auth, "Company/Get", { method: "GET" }, async (_url, init) => {
  apiCalls += 1;
  const header = new Headers(init?.headers).get("authorization");
  if (header === "Bearer expired-access") return new Response("no", { status: 401 });
  assert(header === "Bearer fresh-access", "retry uses the refreshed access token");
  assert(header?.startsWith("Basic ") !== true, "retry does not fall back to Basic");
  return new Response(JSON.stringify({ ID: 42 }), { status: 200 });
});
assert(apiCalls === 2, "401 retries once");
assert(refreshes === 1, "refresh runs once");
assert(auth.accessToken === "fresh-access", "the auth object keeps the new access token");
assert(okBody && typeof okBody === "object", "retry returns the Sage body");

let secondRefresh = 0;
try {
  await sageCall(
    {
      username: "owner@example.com",
      password: "secret",
      apiKey: "test-key",
      companyId: "42",
      accessToken: "still-bad",
      refreshAccessToken: async () => {
        secondRefresh += 1;
        return "also-bad";
      },
    },
    "Company/Get",
    { method: "GET" },
    async () => new Response("no", { status: 401 }),
  );
  assert(false, "a second 401 must throw");
} catch (err) {
  assert(err instanceof SageApiError && err.message === SAGE_SIGN_IN_NEEDED, "401 UI text");
  assert(err instanceof SageApiError && err.status === 401, "401 status is kept");
}
assert(secondRefresh === 1, "a failed retry does not refresh again");

let basicRefresh = 0;
try {
  await sageCall(
    {
      username: "owner@example.com",
      password: "secret",
      apiKey: "test-key",
      companyId: "42",
      refreshAccessToken: async () => {
        basicRefresh += 1;
        return "nope";
      },
    },
    "Company/Get",
    { method: "GET" },
    async (_url, init) => {
      const header = new Headers(init?.headers).get("authorization") ?? "";
      assert(header.startsWith("Basic "), "basic path stays Basic");
      return new Response("no", { status: 401 });
    },
  );
  assert(false, "basic 401 throws");
} catch (err) {
  assert(err instanceof SageApiError && err.message === SAGE_SIGN_IN_NEEDED, "basic 401 uses the sign-in text");
}
assert(basicRefresh === 0, "basic auth does not refresh an OAuth token");

const cookie = sageOauthSetCookie(started.sealed, true, 600);
assert(cookie.includes("HttpOnly"), "state cookie is httpOnly");
assert(cookie.includes("SameSite=Lax"), "state cookie is sent on the Sage redirect");
assert(cookie.includes("Secure"), "https state cookie is secure");
assert(sageOauthCookieValue(cookie) === started.sealed, "cookie value round-trips");
assert(sageOauthSetCookie("", true, 0).includes("Max-Age=0"), "callback clears the state cookie");
assert(!cookie.includes(started.pending.verifier), "cookie header does not show the verifier");

const sync = read("src/lib/sage-sync.ts");
assert(sync.includes("sageAuthorizationHeader"), "Sage calls choose Bearer or Basic");
assert(sync.includes("SAGE_SIGN_IN_NEEDED"), "Sage 401 throws the sign-in text");
assert(sync.includes("oauthRetried"), "refresh retries once");
assert(!sync.includes("SAGE_OAUTH_CLIENT_SECRET"), "the API client does not read the OAuth secret");

console.log("sage-oauth-test: ok");
