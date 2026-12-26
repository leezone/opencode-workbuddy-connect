// Auth-refresh contract test (no network): revoked-session detection must be
// exact, and concurrent refreshes for one store must collapse into a single
// upstream exchange -- refresh tokens look single-use, so a race does not
// just fail, it kills the login session for every holder.
// Run: node test/auth.mjs
import { isRefreshRevoked, sharedRefresh, storeKey } from "../dist/auth.js";

let fail = 0;
const check = (cond, msg) => {
  if (!cond) {
    console.log(`FAIL: ${msg}`);
    fail++;
  }
};

const cred = (marker) => ({
  accessToken: `access-${marker}`,
  refreshToken: `refresh-${marker}`,
  expiresAtMs: Date.now() - 1000,
  uid: "u1",
  domain: "www.workbuddy.cn",
});

// --- revoked detection ------------------------------------------------------

check(
  isRefreshRevoked(
    new Error(
      "12153:refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)",
    ),
  ),
  "observed upstream revocation string is terminal",
);
check(isRefreshRevoked(new Error("invalid_grant")), "bare invalid_grant is terminal");
check(isRefreshRevoked(new Error("code 12153")), "business code 12153 is terminal");
check(
  isRefreshRevoked({ message: "refresh token revoked" }),
  "plain rejection objects classify too",
);
check(!isRefreshRevoked(new Error("fetch failed")), "network failure is not revocation");
check(!isRefreshRevoked(new Error("refresh HTTP 500")), "server error is not revocation");
check(!isRefreshRevoked(undefined), "undefined is not revocation");

// --- storeKey default aligns with the intl store name -----------------------

check(storeKey({}) === "workbuddy-auth.json", "storeKey falls back to the intl store");
check(
  storeKey({ storeName: "workbuddy-cn-auth.json" }) === "workbuddy-cn-auth.json",
  "explicit store wins",
);

// --- single-flight refresh --------------------------------------------------

const base = "https://www.workbuddy.cn";
let calls = [];
let mode = "ok";
globalThis.fetch = async () => {
  calls.push(base + "/v2/plugin/auth/token/refresh");
  if (mode === "down") throw new Error("fetch failed");
  if (mode === "revoked") {
    return {
      ok: false,
      status: 401,
      json: async () => ({
        code: 12153,
        msg: "refresh token failed:idsvc token: invalid_grant: refresh token revoked (http 401)",
      }),
    };
  }
  return {
    ok: true,
    status: 200,
    json: async () => ({
      code: 0,
      data: { accessToken: "fresh.access", refreshToken: "fresh.refresh", expiresIn: 3600 },
    }),
  };
};

// Two concurrent refreshes for the SAME store: one upstream exchange, both
// callers get the same credential.
{
  calls = [];
  const [a, b] = await Promise.all([
    sharedRefresh(cred("A"), base, "store-1"),
    sharedRefresh(cred("B"), base, "store-1"),
  ]);
  check(calls.length === 1, `same-store refresh is single-flight (got ${calls.length} calls)`);
  check(
    a.accessToken === "fresh.access" && b.accessToken === "fresh.access",
    "both callers see the fresh token",
  );
  check(
    b.refreshToken === "fresh.refresh",
    "rotated refresh token is carried to the second caller",
  );
}

// Different stores refresh independently.
{
  calls = [];
  await Promise.all([
    sharedRefresh(cred("A"), base, "store-1"),
    sharedRefresh(cred("B"), base, "store-2"),
  ]);
  check(calls.length === 2, "distinct stores do not share one flight");
}

// A settled failure leaves no stale flight: the next caller retries.
{
  calls = [];
  mode = "revoked";
  const [r1, r2] = await Promise.all([
    sharedRefresh(cred("A"), base, "store-3").catch((e) => e),
    sharedRefresh(cred("A"), base, "store-3").catch((e) => e),
  ]);
  check(r1 instanceof Error && isRefreshRevoked(r1), "revoked failure surfaces as an error");
  check(r2 === r1, "the shared flight settles with the same error for both callers");
  check(calls.length === 1, "a failed flight still only spent one exchange");
  mode = "ok";
  const retry = await sharedRefresh(cred("A"), base, "store-3");
  check(
    calls.length === 2 && retry.accessToken === "fresh.access",
    "failed flights clear for a later retry",
  );
}

// A transport failure is NOT reported as revocation (transient-outage path).
{
  mode = "down";
  const err = await sharedRefresh(cred("A"), base, "store-4").catch((e) => e);
  check(err instanceof Error && !isRefreshRevoked(err), "fetch failure is not terminal");
}

console.log(fail === 0 ? "PASS" : `FAIL (${fail})`);
process.exit(fail === 0 ? 0 : 1);
