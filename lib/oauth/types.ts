import type { AuthInfo } from "@modelcontextprotocol/server";

export const SCOPES = {
  READ: "cashflow:read",
  WRITE: "cashflow:write",
  LIFEFLOW_READ: "lifeflow:read",
  LIFEFLOW_WRITE: "lifeflow:write",
} as const;

export const SCOPES_SUPPORTED = [SCOPES.READ, SCOPES.WRITE, SCOPES.LIFEFLOW_READ, SCOPES.LIFEFLOW_WRITE];

export const SCOPE_LABELS: Record<string, string> = {
  [SCOPES.READ]: "Read your cashflow entries and analytics",
  [SCOPES.WRITE]: "Create, update, and delete entries",
  [SCOPES.LIFEFLOW_READ]: "Read your schedule and habits",
  [SCOPES.LIFEFLOW_WRITE]: "Create, update, and delete schedule items and habits",
};

export const TOKEN_EXPIRY_SECONDS = 3600;
export const REFRESH_TOKEN_EXPIRY_SECONDS = 30 * 24 * 3600;
export const AUTH_CODE_EXPIRY_SECONDS = 600;

export interface OAuthClientInfo {
  clientId: string;
  clientSecret?: string;
  clientName: string;
  clientUri?: string;
  logoUri?: string;
  redirectUris: string[];
  grantTypes: string[];
  responseTypes: string[];
  scope?: string;
  isPublic: boolean;
}

export interface AuthorizationRequest {
  clientId: string;
  redirectUri: string;
  responseType: string;
  scope?: string;
  state?: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  resource?: string;
}

export interface TokenRequest {
  grantType: "authorization_code" | "refresh_token" | "client_credentials";
  code?: string;
  redirectUri?: string;
  clientId?: string;
  clientSecret?: string;
  codeVerifier?: string;
  refreshToken?: string;
  scope?: string;
  resource?: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token?: string;
  scope?: string;
}

export function isOAuthAccessToken(token: string): boolean {
  return token.startsWith("oat_");
}

export function createAuthInfo(
  userId: string,
  scopes: string[],
  token: string,
  expiresAt?: number,
): AuthInfo {
  return {
    token,
    clientId: userId,
    scopes,
    expiresAt,
  };
}

export function parseScopeString(scope?: string): string[] {
  if (!scope || scope.trim() === "") return [];
  return scope.split(/\s+/).filter(Boolean);
}

/**
 * Scopes a client may ask for. Clients identified by a metadata URL (Claude,
 * ChatGPT) never registered a scope of their own: the stored value only records
 * what the server supported on the day it first saw them, so it is ignored.
 */
export function getAllowedScopes(client: Pick<OAuthClientInfo, "clientId" | "scope">): string[] {
  if (client.clientId.startsWith("https://")) return [...SCOPES_SUPPORTED];
  return parseScopeString(client.scope);
}

export function getRequestedScopes(
  scopeParam: string | undefined,
  client: Pick<OAuthClientInfo, "clientId" | "scope">,
): string[] {
  const allowed = getAllowedScopes(client);
  const requested = parseScopeString(scopeParam);
  if (requested.length === 0) return allowed;
  return requested.filter((s) => allowed.includes(s));
}

/** `expiresAt` on a token row is the access token's expiry; the refresh token outlives it. */
export function isRefreshTokenExpired(issuedAt: Date, now: Date): boolean {
  return issuedAt.getTime() + REFRESH_TOKEN_EXPIRY_SECONDS * 1000 < now.getTime();
}

/**
 * Clients request the scopes named in the 401 challenge. The endpoint only
 * requires the cashflow scopes, so name every supported one there instead.
 */
export function advertiseAllScopes(response: Response): Response {
  const challenge = response.headers.get("WWW-Authenticate");
  if (!challenge) return response;
  const headers = new Headers(response.headers);
  headers.set(
    "WWW-Authenticate",
    challenge.replace(/scope="[^"]*"/, `scope="${SCOPES_SUPPORTED.join(" ")}"`),
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
