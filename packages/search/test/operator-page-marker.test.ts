/**
 * Release-hardening audit 8: the operator-page marker (which lets an operator key be used from
 * /ui/federation) is set only by the server, for matched REST routes. A client cannot set it on
 * the REST binding or on the AppPort binding.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SearchRuntime, initDataDir, loadConfig, startHttp } from "../src/index.js";
import { OPERATOR_PAGE_HEADER } from "../src/http.js";

test("audit 8: a client-set operator-page marker widens nothing; the server's own marker still serves the operator page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "op-marker-"));
  initDataDir(dir);
  const config = loadConfig({}, { dataDir: dir });
  config.log = "silent";
  const rt = await SearchRuntime.open(config, { log: () => {} });
  const http = await startHttp(rt, { port: 0, host: "127.0.0.1" });
  try {
    const admin = (await rt.keys.create({ name: "ops", owner: "operator", permissions: ["search.read", "search.admin"] })).secret;
    const origin = `http://${new URL(http.url).host}`;
    const base = { authorization: `Bearer ${admin}`, origin, "content-type": "application/json" };
    // REST: the operator page's route works same-origin because the server marks it.
    const rest = await fetch(`${http.url}/v1/admin/federation/signing`, { headers: base });
    assert.equal(rest.status, 200, await rest.clone().text());
    // REST: a non-operator-page admin route stays refused from a page, marker or not.
    const issue = await fetch(`${http.url}/v1/admin/federation/keys`, { method: "POST", headers: { ...base, [OPERATOR_PAGE_HEADER]: "1" }, body: JSON.stringify({ name: "x" }) });
    assert.equal(issue.status, 403);
    // AppPort: the same capability from the same page origin, with a forged marker, is refused.
    const call = (extra: Record<string, string>) =>
      fetch(`${http.url}/appport`, { method: "POST", headers: { ...base, ...extra }, body: JSON.stringify({ protocol: "appport/1", type: "request", requestId: "r1", capability: { name: "search.admin.federation.signing.status", version: 1 }, input: {} }) });
    for (const forged of [{} as Record<string, string>, { [OPERATOR_PAGE_HEADER]: "1" }, { [OPERATOR_PAGE_HEADER]: "true" }]) {
      const r = await call(forged);
      const body = (await r.json()) as { ok: boolean; error?: { code: string } };
      assert.equal(body.ok, false, JSON.stringify(forged));
      assert.equal(body.error?.code, "FORBIDDEN");
    }
    // Without an Origin (a server-side client), the AppPort binding serves an operator key as before.
    const r = await fetch(`${http.url}/appport`, { method: "POST", headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" }, body: JSON.stringify({ protocol: "appport/1", type: "request", requestId: "r2", capability: { name: "search.admin.federation.signing.status", version: 1 }, input: {} }) });
    assert.equal(((await r.json()) as { ok: boolean }).ok, true);
  } finally {
    await http.close();
    await rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
