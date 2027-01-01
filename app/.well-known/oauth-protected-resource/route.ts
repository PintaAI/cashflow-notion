import { protectedResourceHandler } from "mcp-handler";
import { SCOPES_SUPPORTED } from "@/lib/oauth/types";

const baseUrl = process.env.BETTER_AUTH_URL || "http://localhost:3000";

const handler = protectedResourceHandler({
  authServerUrls: [baseUrl],
});

export async function GET(req: Request) {
  const response = handler(req);
  const metadata = await response.json();
  return Response.json(
    { ...metadata, scopes_supported: SCOPES_SUPPORTED },
    { headers: response.headers },
  );
}

export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
    },
  });
}
