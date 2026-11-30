/**
 * Server side of Sage Account OAuth. Tokens stay in sage_connections.password_enc
 * (enc:v1). The browser only receives the authorize redirect, never a token.
 * This module does not post ledger documents.
 */
import { getRequest, setCookie } from "@tanstack/react-start/server";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { SAGE_SIGN_IN_NEEDED, sageCompanyIdIsValid } from "@/lib/sage";
import { decryptSagePassword, decryptSagePasswordDetailed, encryptSagePassword } from "@/lib/sage-password";
import type { SageAuth } from "@/lib/sage-sync";
import {
  SAGE_OAUTH_ACCOUNT_NAME,
  SAGE_OAUTH_COOKIE,
  SAGE_OAUTH_REDIRECT_URI,
  SAGE_OAUTH_UNSET_COMPANY,
  issueSageOauthStart,
  parseSageOauthEnvelope,
  readSageOauthPending,
  requestSageToken,
  rotateSageOauthEnvelope,
  sageAccessExpired,
  sageAuthorizationCodeBody,
  sageOauthCallbackDecision,
  sageOauthConfigured,
  sageOauthCookieValue,
  sageOauthEnvelope,
  sageOauthSetCookie,
  sageRefreshTokenBody,
  type SageOauthEnvelope,
  type SageTokenSet,
} from "@/lib/sage-oauth";

function oauthClient(): { id: string; secret: string } {
  const id = process.env.SAGE_OAUTH_CLIENT_ID?.trim() ?? "";
  const secret = process.env.SAGE_OAUTH_CLIENT_SECRET?.trim() ?? "";
  if (!id || !secret) throw new Error(SAGE_SIGN_IN_NEEDED);
  return { id, secret };
}

export async function beginSageOauthSession(input: {
  clientId: string;
  returnPath?: string | null;
}): Promise<{ authUrl: string }> {
  if (!sageOauthConfigured()) throw new Error(SAGE_SIGN_IN_NEEDED);
  const request = getRequest();
  const secure = new URL(request.url).protocol === "https:";
  const { id } = oauthClient();
  const { authUrl, sealed } = issueSageOauthStart({
    oauthClientId: id,
    clientId: input.clientId,
    returnPath: input.returnPath ?? null,
  });
  setCookie(SAGE_OAUTH_COOKIE, sealed, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: "/",
    maxAge: 600,
  });
  return { authUrl };
}

type ConnectionRow = {
  username?: string | null;
  password_enc?: string | null;
  company_id?: string | number | null;
  company_name?: string | null;
};

function basicPasswordFromStored(passwordEnc: string | null | undefined): string | null {
  if (!passwordEnc?.trim()) return null;
  try {
    const plain = decryptSagePassword(passwordEnc);
    const envelope = parseSageOauthEnvelope(plain);
    if (envelope) return envelope.basicPassword;
    return plain.trim() ? plain : null;
  } catch {
    return null;
  }
}

async function storeSageOauthTokens(clientId: string, tokens: SageTokenSet): Promise<void> {
  if (!tokens.refreshToken) throw new Error(SAGE_SIGN_IN_NEEDED);
  const { data, error: readError } = await supabaseAdmin
    .from("sage_connections")
    .select("username, password_enc, company_id, company_name")
    .eq("client_id", clientId)
    .maybeSingle();
  if (readError) {
    console.error("[sage] oauth read failed", readError.code);
    throw new Error(SAGE_SIGN_IN_NEEDED);
  }
  const existing = (data ?? null) as ConnectionRow | null;
  const existingCompany = String(existing?.company_id ?? "").trim();
  const companyId = sageCompanyIdIsValid(existingCompany) ? existingCompany : SAGE_OAUTH_UNSET_COMPANY;
  const envelope = sageOauthEnvelope({
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
    basicPassword: basicPasswordFromStored(existing?.password_enc),
  });
  const row = {
    client_id: clientId,
    username: String(existing?.username ?? "").trim() || SAGE_OAUTH_ACCOUNT_NAME,
    password_enc: encryptSagePassword(envelope),
    company_id: companyId,
    company_name: existing ? (existing.company_name ?? null) : "Sage account",
    connected_at: new Date().toISOString(),
    sync_status: "idle" as const,
    sync_error: null,
  };
  const { error } = await supabaseAdmin.from("sage_connections").upsert(row, { onConflict: "client_id" });
  if (error) {
    console.error("[sage] oauth store failed", error.code);
    throw new Error(SAGE_SIGN_IN_NEEDED);
  }
}

async function refreshStoredSageOauth(clientId: string, current: SageOauthEnvelope): Promise<SageOauthEnvelope> {
  const { id, secret } = oauthClient();
  const tokens = await requestSageToken(
    sageRefreshTokenBody({
      clientId: id,
      clientSecret: secret,
      refreshToken: current.refreshToken,
      redirectUri: SAGE_OAUTH_REDIRECT_URI,
    }),
  );
  const nextPlain = rotateSageOauthEnvelope(sageOauthEnvelope(current), {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: tokens.expiresAt,
  });
  const password_enc = encryptSagePassword(nextPlain);
  const { error } = await supabaseAdmin
    .from("sage_connections")
    .update({ password_enc })
    .eq("client_id", clientId);
  if (error) {
    console.error("[sage] oauth refresh save failed", error.code);
    throw new Error(SAGE_SIGN_IN_NEEDED);
  }
  const parsed = parseSageOauthEnvelope(nextPlain);
  if (!parsed) throw new Error(SAGE_SIGN_IN_NEEDED);
  return parsed;
}

/**
 * Bearer when the stored secret is a Sage Account bundle. A plain password
 * stays on Basic auth. Refresh runs before an expired token is sent.
 */
export async function sageAuthForConnection(input: {
  clientId: string;
  username: string;
  passwordEnc: string;
  companyId: string;
  apiKey: string;
}): Promise<{ auth: SageAuth; needsReencrypt: boolean; reencryptPlain: string | null }> {
  const detailed = decryptSagePasswordDetailed(input.passwordEnc);
  const envelope = parseSageOauthEnvelope(detailed.plain);
  if (!envelope) {
    return {
      auth: {
        username: input.username,
        password: detailed.plain,
        apiKey: input.apiKey,
        companyId: input.companyId,
      },
      needsReencrypt: detailed.needsReencrypt,
      reencryptPlain: detailed.needsReencrypt ? detailed.plain : null,
    };
  }

  let current = envelope;
  let refreshed = false;
  if (sageAccessExpired(current.expiresAt)) {
    current = await refreshStoredSageOauth(input.clientId, current);
    refreshed = true;
  }
  const needsReencrypt = detailed.needsReencrypt && !refreshed;
  return {
    auth: {
      username: input.username,
      password: current.basicPassword ?? "",
      apiKey: input.apiKey,
      companyId: input.companyId,
      accessToken: current.accessToken,
      refreshAccessToken: async () => {
        current = await refreshStoredSageOauth(input.clientId, current);
        return current.accessToken;
      },
    },
    needsReencrypt,
    reencryptPlain: needsReencrypt ? sageOauthEnvelope(current) : null,
  };
}

function callbackRedirect(requestUrl: URL, path: string, params: Record<string, string>, secure: boolean): Response {
  const target = new URL(path, requestUrl.origin);
  for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
  const headers = new Headers({
    Location: target.toString(),
    "Cache-Control": "no-store",
    "Set-Cookie": sageOauthSetCookie("", secure, 0),
  });
  return new Response(null, { status: 302, headers });
}

/** Validate state, exchange the code, store ciphertext, redirect with no tokens. */
export async function completeSageOauthCallback(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const secure = url.protocol === "https:";
  const now = Date.now();
  const sealed = sageOauthCookieValue(request.headers.get("cookie"));
  const pending = sealed ? readSageOauthPending(sealed, now) : null;
  const decision = sageOauthCallbackDecision({
    code: url.searchParams.get("code"),
    state: url.searchParams.get("state"),
    oauthError: url.searchParams.get("error"),
    pending,
    now,
  });
  if (!decision.ok) {
    return callbackRedirect(url, decision.returnPath, { sage: "error", reason: decision.reason }, secure);
  }
  try {
    const { id, secret } = oauthClient();
    const tokens = await requestSageToken(
      sageAuthorizationCodeBody({
        clientId: id,
        clientSecret: secret,
        code: decision.code,
        redirectUri: SAGE_OAUTH_REDIRECT_URI,
        codeVerifier: decision.verifier,
      }),
    );
    await storeSageOauthTokens(decision.clientId, tokens);
    return callbackRedirect(url, decision.returnPath, { sage: "connected" }, secure);
  } catch (err) {
    const status = err instanceof Error && /^sage_token_\d+$/.test(err.message) ? err.message : "exchange";
    console.error("[sage] oauth callback failed", status);
    return callbackRedirect(url, decision.returnPath, { sage: "error", reason: "exchange" }, secure);
  }
}
