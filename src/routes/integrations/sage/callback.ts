/**
 * Sage Account redirect. Registered as
 * https://www.milonfinance.com/integrations/sage/callback
 * Tokens are stored on the server. The browser is redirected without them.
 */
import { createFileRoute } from "@tanstack/react-router";
import { completeSageOauthCallback } from "@/lib/sage-oauth.server";

export const Route = createFileRoute("/integrations/sage/callback")({
  server: {
    handlers: {
      GET: ({ request }) => completeSageOauthCallback(request),
    },
  },
});
