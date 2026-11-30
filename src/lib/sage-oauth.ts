/**
 * Sage Account (Sage ID) authorization-code + PKCE helpers.
 * Pure aside from the existing password cipher used to seal the browser state.
 * The client secret is never read here and never belongs in an authorize URL.
 *
 * Authorize: https://id.sage.com/authorize
 * Token:     https://id.sage.com/oauth/token
 * Audience and scopes are the Sage Business Cloud Accounting public API values.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { decryptSagePassword, encryptSagePassword } from "@/lib/sage-password";

export const SAGE_ID_AUTHORIZE_URL = "https://id.sage.com/authorize";
export const SAGE_ID_TOKEN_URL = "https://id.sage.com/oauth/token";
export const SAGE_OAUTH_AUDIENCE = "sbca-za-prd/PUBLIC-API";
export const SAGE_OAUTH_SCOPES = "openid offline_access";
/** Registered redirect. Must match the Sage app exactly. */
export const SAGE_OAUTH_REDIRECT_URI = "https://www.milonfinance.com/integrations/sage/callback";
export const SAGE_OAUTH_COOKIE = "sage_oauth";
/** No numeric company yet. Sync refuses this before it calls Sage. */
export const SAGE_OAUTH_UNSET_COMPANY = "pending";
export const SAGE_OAUTH_ACCOUNT_NAME = "sage-account";

const STATE_TTL_MS = 10 * 60 * 1000;
const EXPIRY_SKEW_MS = 60_000;
const DOCUMENTED_EXPIRES_IN = 28_800;

export type SageOauthEnv = {
  SAGE_OAUTH_CLIENT_ID?: string;
  SAGE_OAUTH_CLIENT_SECRET?: string;
};

/** True only when both server env vars are non-empty. The secret is not returned. */
export function sageOauthConfigured(env: SageOauthEnv = process.env): boolean {
  return Boolean(env.SAGE_OAUTH_CLIENT_ID?.trim() && env.SAGE_OAUTH_CLIENT_SECRET?.trim());
}

/** The connections button is rendered only when the server says OAuth is configured. */
export function sageOauthButtonVisible(oauthConfigured: boolean): boolean {
  return oauthConfigured === true;
}

export function createSagePkce(random: (size: number) => Uint8Array = (size) => randomBytes(size)): {
  verifier: string;
  challenge: string;
} {
  const verifier = Buffer.from(random(32)).toString("base64url");
  if (verifier.length < 43 || verifier.length > 128) {
    throw new Error("sage_pkce");
  }
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function createSageOauthState(random: (size: number) => Uint8Array = (size) => randomBytes(size)): string {
  return Buffer.from(random(32)).toString("base64url");
}

export function buildSageAuthorizeUrl(input: {
  clientId: string;
  state: string;
  codeChallenge: string;
  redirectUri?: string;
}): string {
  const clientId = input.clientId.trim();
  if (!clientId) throw new Error("sage_oauth_not_configured");
  if (!input.state.trim() || !input.codeChallenge.trim()) throw new Error("sage_oauth_state");
  const url = new URL(SAGE_ID_AUTHORIZE_URL);
  url.searchParams.set("audience", SAGE_OAUTH_AUDIENCE);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", input.redirectUri ?? SAGE_OAUTH_REDIRECT_URI);
  url.searchParams.set("scope", SAGE_OAUTH_SCOPES);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export function sageAuthorizationCodeBody(input: {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}): URLSearchParams {
  return new URLSearchParams({
    grant_type: "authorization_code",
    client_id: input.clientId,
    client_secret: input.clientSecret,
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
  });
}

export function sageRefreshTokenBody(input: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  redirectUri: string;
}): URLSearchParams {
  return new URLSearchParams({
    grant_type: "refresh_token",
    client_id: input.clientId,
    client_secret: input.clientSecret,
    refresh_token: input.refreshToken,
    redirect_uri: input.redirectUri,
  });
}

export type SageTokenSet = {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  expiresAt: number;
};

export function parseSageTokenResponse(body: unknown, now = Date.now()): SageTokenSet {
  if (!body || typeof body !== "object") throw new Error("sage_token_response");
  const row = body as Record<string, unknown>;
  const accessToken = typeof row.access_token === "string" ? row.access_token.trim() : "";
  if (!accessToken) throw new Error("sage_token_response");
  const refreshRaw = typeof row.refresh_token === "string" ? row.refresh_token.trim() : "";
  const expiresIn =
    typeof row.expires_in === "number" && Number.isFinite(row.expires_in) && row.expires_in > 0
      ? row.expires_in
      : DOCUMENTED_EXPIRES_IN;
  return {
    accessToken,
    refreshToken: refreshRaw || null,
    expiresIn,
    expiresAt: now + expiresIn * 1000,
  };
}

/** Posts to the Sage ID token endpoint. Error text is a status code, never the body. */
export async function requestSageToken(
  body: URLSearchParams,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<SageTokenSet> {
  let res: Response;
  try {
    res = await fetchImpl(SAGE_ID_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
    });
  } catch {
    throw new Error("sage_token_unreachable");
  }
  if (!res.ok) throw new Error(`sage_token_${res.status}`);
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new Error("sage_token_response");
  }
  return parseSageTokenResponse(json, now);
}

export type SageOauthEnvelope = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  basicPassword: string | null;
};

export function sageOauthEnvelope(input: {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  basicPassword?: string | null;
}): string {
  const payload: Record<string, string | number> = {
    k: "sage-oauth",
    at: input.accessToken,
    rt: input.refreshToken,
    exp: input.expiresAt,
  };
  if (input.basicPassword) payload.pw = input.basicPassword;
  return JSON.stringify(payload);
}

export function parseSageOauthEnvelope(plain: string): SageOauthEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plain);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const row = parsed as Record<string, unknown>;
  if (row.k !== "sage-oauth") return null;
  const accessToken = typeof row.at === "string" ? row.at.trim() : "";
  const refreshToken = typeof row.rt === "string" ? row.rt.trim() : "";
  const expiresAt = typeof row.exp === "number" ? row.exp : Number.NaN;
  if (!accessToken || !refreshToken || !Number.isFinite(expiresAt)) return null;
  const basicPassword = typeof row.pw === "string" && row.pw ? row.pw : null;
  return { accessToken, refreshToken, expiresAt, basicPassword };
}

/** Keeps the previous refresh token when Sage omits a rotation, and keeps any Basic password. */
export function rotateSageOauthEnvelope(
  previousPlain: string,
  tokens: { accessToken: string; refreshToken: string | null; expiresAt: number },
): string {
  const previous = parseSageOauthEnvelope(previousPlain);
  if (!previous) throw new Error("sage_token_response");
  return sageOauthEnvelope({
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken?.trim() || previous.refreshToken,
    expiresAt: tokens.expiresAt,
    basicPassword: previous.basicPassword,
  });
}

export function sageAccessExpired(expiresAt: number, now = Date.now()): boolean {
  return !Number.isFinite(expiresAt) || now >= expiresAt - EXPIRY_SKEW_MS;
}

export type SageOauthPending = {
  v: 1;
  state: string;
  verifier: string;
  clientId: string;
  returnPath: string;
  exp: number;
};

const CLIENT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only the owner board or this client's own path. */
export function sanitizeSageReturnPath(raw: string | null | undefined, clientId: string): string {
  const fallback = `/clients/${clientId}`;
  const value = (raw ?? "").trim();
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\") || value.includes("://")) {
    return fallback;
  }
  const hash = value.indexOf("#");
  const withoutHash = hash === -1 ? value : value.slice(0, hash);
  const queryAt = withoutHash.indexOf("?");
  const path = queryAt === -1 ? withoutHash : withoutHash.slice(0, queryAt);
  const query = queryAt === -1 ? "" : withoutHash.slice(queryAt);
  if (query.length > 200) return fallback;
  if (path === "/app" || path === `/clients/${clientId}`) return `${path}${query}`;
  return fallback;
}

function statesMatch(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function issueSageOauthStart(input: {
  oauthClientId: string;
  clientId: string;
  returnPath: string | null;
  now?: number;
  random?: (size: number) => Uint8Array;
}): { authUrl: string; sealed: string; pending: SageOauthPending } {
  if (!CLIENT_UUID.test(input.clientId)) throw new Error("sage_oauth_state");
  const now = input.now ?? Date.now();
  const random = input.random ?? ((size: number) => randomBytes(size));
  const pkce = createSagePkce(random);
  const state = createSageOauthState(random);
  const pending: SageOauthPending = {
    v: 1,
    state,
    verifier: pkce.verifier,
    clientId: input.clientId,
    returnPath: sanitizeSageReturnPath(input.returnPath, input.clientId),
    exp: now + STATE_TTL_MS,
  };
  const authUrl = buildSageAuthorizeUrl({
    clientId: input.oauthClientId,
    state,
    codeChallenge: pkce.challenge,
  });
  const sealed = encryptSagePassword(JSON.stringify(pending));
  return { authUrl, sealed, pending };
}

export function readSageOauthPending(sealed: string, now = Date.now()): SageOauthPending | null {
  try {
    const plain = decryptSagePassword(sealed);
    const parsed = JSON.parse(plain) as Partial<SageOauthPending>;
    if (parsed.v !== 1) return null;
    if (typeof parsed.state !== "string" || typeof parsed.verifier !== "string") return null;
    if (typeof parsed.clientId !== "string" || !CLIENT_UUID.test(parsed.clientId)) return null;
    if (typeof parsed.exp !== "number" || parsed.exp < now) return null;
    if (parsed.verifier.length < 43 || parsed.verifier.length > 128) return null;
    return {
      v: 1,
      state: parsed.state,
      verifier: parsed.verifier,
      clientId: parsed.clientId,
      returnPath: sanitizeSageReturnPath(
        typeof parsed.returnPath === "string" ? parsed.returnPath : null,
        parsed.clientId,
      ),
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export type SageOauthCallbackDecision =
  | { ok: true; code: string; verifier: string; clientId: string; returnPath: string }
  | { ok: false; reason: "denied" | "state" | "missing"; returnPath: string };

export function sageOauthCallbackDecision(input: {
  code: string | null;
  state: string | null;
  oauthError: string | null;
  pending: SageOauthPending | null;
  now: number;
}): SageOauthCallbackDecision {
  const pending = input.pending;
  const pendingOk = Boolean(
    pending && pending.exp >= input.now && input.state && statesMatch(input.state, pending.state),
  );
  if (!pendingOk || !pending) return { ok: false, reason: "state", returnPath: "/app" };
  if (input.oauthError) return { ok: false, reason: "denied", returnPath: pending.returnPath };
  const code = input.code?.trim() ?? "";
  if (!code) return { ok: false, reason: "missing", returnPath: pending.returnPath };
  return {
    ok: true,
    code,
    verifier: pending.verifier,
    clientId: pending.clientId,
    returnPath: pending.returnPath,
  };
}

export function sageOauthSetCookie(value: string, secure: boolean, maxAge: number): string {
  const parts = [
    `${SAGE_OAUTH_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function sageOauthCookieValue(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== SAGE_OAUTH_COOKIE) continue;
    const raw = part.slice(eq + 1).trim();
    if (!raw) return null;
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}
