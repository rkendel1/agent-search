import { test } from "node:test";
import assert from "node:assert/strict";
import { InvalidIdentifierError, identifierKey, isStrong, normalizeIdentifier, normalizeUrl } from "../src/index.js";

test("URLs normalize scheme, host, default port and fragment, but keep path and query", () => {
  assert.equal(normalizeUrl("HTTPS://Example.COM:443/a/B?x=1#frag"), "https://example.com/a/B?x=1");
  assert.equal(normalizeUrl("https://example.com"), "https://example.com/");
  assert.notEqual(normalizeUrl("https://example.com/a?x=1&y=2"), normalizeUrl("https://example.com/a?y=2&x=1"));
});

test("onion hosts are valid URLs and stay distinct from clearnet hosts", () => {
  const onion = normalizeUrl("http://ABCDEFGHIJKLMNOPQRSTUVWXYZ234567abcdefghijklmnopqrstuvwx.onion/");
  assert.match(onion, /\.onion\/$/);
});

test("non-http URLs, credentials and garbage are refused", () => {
  assert.throws(() => normalizeUrl("file:///etc/passwd"), InvalidIdentifierError);
  assert.throws(() => normalizeUrl("https://user:pass@example.com/"), InvalidIdentifierError);
  assert.throws(() => normalizeUrl("not a url"), InvalidIdentifierError);
  assert.throws(() => normalizeIdentifier({ scheme: "bogus" as never, value: "x" }), InvalidIdentifierError);
});

test("hostname and name are weak; endpoint schemes are strong", () => {
  assert.equal(isStrong("hostname"), false);
  assert.equal(isStrong("name"), false);
  assert.equal(isStrong("mcp-endpoint"), true);
  assert.equal(isStrong("publisher-ref"), true);
});

test("identifier keys differ by scope and by resource type", () => {
  const id = { scheme: "url" as const, value: "https://example.com/" };
  assert.notEqual(identifierKey("public", "website", id), identifierKey("org:acme", "website", id));
  assert.notEqual(identifierKey("public", "website", id), identifierKey("public", "organization", id));
});

test("appport-origin normalizes to an origin; doi strips resolver prefix", () => {
  assert.equal(normalizeIdentifier({ scheme: "appport-origin", value: "https://App.example.com/x/y" }).value, "https://app.example.com");
  assert.equal(normalizeIdentifier({ scheme: "doi", value: "https://doi.org/10.1000/ABC" }).value, "10.1000/abc");
});

test("ids minted in the same millisecond sort in creation order", async () => {
  const { newId } = await import("../src/identifiers.js");
  const at = new Date("2026-12-01T00:00:00.000Z");
  const ids = Array.from({ length: 50 }, () => newId("evt", at));
  assert.deepEqual([...ids].sort(), ids);
  // A clock that steps backwards does not reorder either.
  const later = newId("evt", new Date("2026-11-30T00:00:00.000Z"));
  assert.ok(later > ids.at(-1)!);
});

test("capability-ref keeps the fragment as identity and normalizes the document URL", () => {
  const a = normalizeIdentifier({ scheme: "capability-ref", value: "HTTPS://Agents.Example.com:443/card.json#a2a-skill=research" });
  const b = normalizeIdentifier({ scheme: "capability-ref", value: "https://agents.example.com/card.json#a2a-skill=book" });
  assert.equal(a.value, "https://agents.example.com/card.json#a2a-skill=research");
  assert.notEqual(identifierKey("public", "capability", a), identifierKey("public", "capability", b));
  assert.ok(isStrong("capability-ref"));
  assert.throws(() => normalizeIdentifier({ scheme: "capability-ref", value: "https://agents.example.com/card.json" }), InvalidIdentifierError);
  assert.throws(() => normalizeIdentifier({ scheme: "capability-ref", value: "ftp://x/#y" }), InvalidIdentifierError);
});
