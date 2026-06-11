import assert from "node:assert/strict";
import test from "node:test";

import { InternalTokenService, PrincipalResolver } from "@manasvi/auth";

import { isManagementRoute } from "./management-auth.js";

// SF-002: prove every management route is classified for auth, and that an
// unauthenticated management request is rejected fail-closed.

test("all management routes are classified as requiring auth", () => {
  const managementRoutes = [
    "/plugins/register",
    "/plugins",
    "/plugins/com.example.plugin",
    "/plugins/com.example.plugin/status",
    "/plugins/com.example.plugin/approve",
    "/plugins/com.example.plugin/start",
    "/plugins/com.example.plugin/stop",
    "/plugins/com.example.plugin/revoke",
    "/plugins/com.example.plugin/tools/do-thing",
    "/plugins?filter=enabled"
  ];
  for (const route of managementRoutes) {
    assert.equal(isManagementRoute(route), true, `${route} should require auth`);
  }
});

test("plugin RPC and health routes are NOT treated as management routes", () => {
  const nonManagement = [
    "/internal/plugin-rpc/handshake",
    "/internal/plugin-rpc/status",
    "/internal/plugin-rpc/lifecycle/stopping",
    "/health",
    "/ready",
    "/"
  ];
  for (const route of nonManagement) {
    assert.equal(isManagementRoute(route), false, `${route} should not be a management route`);
  }
});

test("unauthenticated management request is rejected fail-closed", () => {
  const tokenService = new InternalTokenService(
    {
      issuer: "manasvi.internal.auth",
      audience: "manasvi.internal.services",
      keyId: "local-k1",
      secret: "local-dev-secret",
      ttlSeconds: 120
    },
    {
      issuer: "manasvi.internal.auth",
      audience: "manasvi.internal.services",
      secretsByKeyId: { "local-k1": "local-dev-secret" }
    }
  );
  const resolver = new PrincipalResolver(tokenService);

  // No Authorization header — must fail with 401.
  const result = resolver.resolveFromHttpHeaders({}, { requireAuthentication: true });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.statusCode, 401);
    assert.equal(result.errorCode, "AUTHENTICATION_REQUIRED");
  }
});

test("a valid internal token is accepted for management routes", () => {
  const tokenService = new InternalTokenService(
    {
      issuer: "manasvi.internal.auth",
      audience: "manasvi.internal.services",
      keyId: "local-k1",
      secret: "local-dev-secret",
      ttlSeconds: 120
    },
    {
      issuer: "manasvi.internal.auth",
      audience: "manasvi.internal.services",
      secretsByKeyId: { "local-k1": "local-dev-secret" }
    }
  );
  const resolver = new PrincipalResolver(tokenService);
  const token = tokenService.issueToken({
    caller: { principalId: "service:cli", principalType: "service" },
    scopes: ["plugins.manage"]
  });
  const result = resolver.resolveFromHttpHeaders(
    { authorization: `Bearer ${token}` },
    { requireAuthentication: true }
  );
  assert.equal(result.ok, true);
});
