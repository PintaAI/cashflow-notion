import { expect, test } from "bun:test";
import {
  SCOPES_SUPPORTED,
  SCOPE_LABELS,
  advertiseAllScopes,
  getRequestedScopes,
  isRefreshTokenExpired,
} from "./types";

const cashflowOnly = "cashflow:read cashflow:write";
const claude = { clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata", scope: cashflowOnly };
const registered = { clientId: "mcp_123", scope: cashflowOnly };

test("a metadata URL client stored before LifeFlow can request every supported scope", () => {
  expect(getRequestedScopes(SCOPES_SUPPORTED.join(" "), claude)).toEqual(SCOPES_SUPPORTED);
  expect(getRequestedScopes(undefined, claude)).toEqual(SCOPES_SUPPORTED);
});

test("clients only get what they request, and never an unknown scope", () => {
  expect(getRequestedScopes("cashflow:read", claude)).toEqual(["cashflow:read"]);
  expect(getRequestedScopes("lifeflow:read admin", claude)).toEqual(["lifeflow:read"]);
});

test("a registered client keeps the scope it registered with", () => {
  expect(getRequestedScopes(SCOPES_SUPPORTED.join(" "), registered)).toEqual(["cashflow:read", "cashflow:write"]);
});

test("every supported scope has a label on the consent screen", () => {
  for (const scope of SCOPES_SUPPORTED) expect(SCOPE_LABELS[scope]).toBeTruthy();
});

test("refresh tokens last 30 days, not as long as the access token", () => {
  const issued = new Date("2026-12-01T00:00:00Z");
  expect(isRefreshTokenExpired(issued, new Date("2026-12-01T02:00:00Z"))).toBe(false);
  expect(isRefreshTokenExpired(issued, new Date("2026-12-30T23:59:59Z"))).toBe(false);
  expect(isRefreshTokenExpired(issued, new Date("2026-12-31T00:00:01Z"))).toBe(true);
});

test("the 401 challenge names every scope and keeps the rest of the response", async () => {
  const response = advertiseAllScopes(new Response("denied", {
    status: 401,
    headers: { "WWW-Authenticate": `Bearer error="invalid_token", scope="${cashflowOnly}", resource_metadata="https://x.test/meta"` },
  }));
  expect(response.status).toBe(401);
  expect(response.headers.get("WWW-Authenticate")).toBe(
    `Bearer error="invalid_token", scope="${SCOPES_SUPPORTED.join(" ")}", resource_metadata="https://x.test/meta"`,
  );
  expect(await response.text()).toBe("denied");
  const ok = new Response("ok");
  expect(advertiseAllScopes(ok)).toBe(ok);
});
