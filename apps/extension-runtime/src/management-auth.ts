/**
 * SF-002: management-route classification for the extension-runtime.
 *
 * Every management route ("/plugins/*") must be authenticated. Plugin RPC
 * routes ("/internal/plugin-rpc/*") are intentionally excluded here — they are
 * authenticated separately via launch/session tokens.
 */
export function isManagementRoute(url: string): boolean {
  const path = url.split("?")[0] ?? "";
  if (path === "/plugins/register" || path === "/plugins") {
    return true;
  }
  return /^\/plugins\/[^/]+/.test(path);
}
