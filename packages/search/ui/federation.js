// Federation operator page. The key is held in memory only: never stored, never put in a URL.
// Every value from the server (including anything a peer sent) is inserted with textContent.
(function () {
  "use strict";
  var key = null;
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
  function api(method, path, body) {
    return fetch(path, { method: method, headers: Object.assign({ authorization: "Bearer " + key }, body ? { "content-type": "application/json" } : {}), body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error((j.error && j.error.message) || r.statusText); return j; }); });
  }
  function msg(t) { $("msg").textContent = t || ""; }
  function button(label, fn) { var b = el("button", null, label); b.type = "button"; b.addEventListener("click", function () { msg(""); fn().then(load, function (e) { msg(e.message); }); }); return b; }
  function select(options, value, onchange) {
    var s = el("select"); options.forEach(function (o) { var op = el("option", null, o); op.value = o; if (o === value) op.selected = true; s.appendChild(op); });
    s.addEventListener("change", function () { msg(""); onchange(s.value).then(load, function (e) { msg(e.message); }); }); return s;
  }
  function path(id, rest) { return "/v1/admin/peers/" + encodeURIComponent(id) + (rest || ""); }

  function renderIdentity(st) {
    var t = $("identity"); t.textContent = "";
    var id = st.identity;
    t.appendChild(el("div", "row", "Identity document seq " + id.seq + " · issued " + id.issuedAt + " · current key " + id.currentKid));
    t.appendChild(el("div", "row " + (st.custody.holdsCurrent ? "muted" : "err"), "Key custody: " + st.custody.kind + (st.custody.holdsCurrent ? " holds the current key." : " does NOT hold the current key: signing is unavailable and peers will refuse to sync. Restore the key file or use Recover.")));
    id.keys.forEach(function (k) {
      t.appendChild(el("div", "row", k.kid + " · " + k.status + " · " + k.fingerprint + " · active " + k.activatedAt + (k.retiredAt ? " · retired " + k.retiredAt : "") + (k.lostAt ? " · lost " + k.lostAt : "") + (k.compromisedAt ? " · compromised " + k.compromisedAt : "") + (k.link ? " · linked from " + k.link.from : "")));
    });
    t.appendChild(el("div", "row muted", "Give the current fingerprint to each peer's operator over a channel you trust. Private keys are never shown."));
    var a = el("div", "actions");
    a.appendChild(button("Rotate (planned)", function () { if (!window.confirm("Create a new signing key linked from the current one? The current key is retired; its past signatures stay valid.")) return Promise.resolve(); return api("POST", "/v1/admin/federation/signing/rotate", { confirm: true }); }));
    id.keys.filter(function (k) { return k.status === "active" && k.kid !== id.currentKid; }).forEach(function (k) {
      a.appendChild(button("Retire " + k.kid, function () { return api("POST", "/v1/admin/federation/signing/retire", { kid: k.kid }); }));
    });
    a.appendChild(button("Declare current key compromised", function () {
      var r = window.prompt("EMERGENCY. The current key will be marked compromised and replaced by a key it does NOT link to; every peer must approve the new fingerprint out of band. Reason:");
      if (r === null) return Promise.resolve();
      return api("POST", "/v1/admin/federation/signing/compromise", { kid: id.currentKid, confirm: true, reason: r || undefined });
    }));
    a.appendChild(button("Recover lost key", function () {
      var r = window.prompt("Only if the current private key is lost (not disclosed). A new unlinked key replaces it; every peer must re-approve. Reason:");
      if (r === null) return Promise.resolve();
      return api("POST", "/v1/admin/federation/signing/recover", { confirm: true, reason: r || undefined });
    }));
    t.appendChild(a);
    t.appendChild(toggleIn("Key history", function () { return Promise.resolve(el("pre", null, JSON.stringify(st.events, null, 2))); }, t));
  }

  function renderTrust(p, box) {
    var t = p.trust; if (!t) return;
    var d = el("div", "row");
    d.appendChild(el("span", null, "Trust: "));
    d.appendChild(el("span", "state" + (t.state === "trusted" ? "" : " warn"), t.state));
    d.appendChild(el("span", "muted", (t.pinnedFingerprint ? " · pinned " + t.pinnedFingerprint : " · no fingerprint pinned") + (t.signedSince ? " · signed since " + t.signedSince : " · never seen signing") + (p.status.protocolVersion ? " · protocol v" + p.status.protocolVersion : "")));
    box.appendChild(d);
    t.keys.forEach(function (k) { box.appendChild(el("div", "row muted", "  key " + k.kid + " · " + k.status + " · " + k.fingerprint + " · " + k.source + (k.compromisedAt ? " · compromised from " + k.compromisedAt : ""))); });
    if (t.candidate) {
      var c = el("div", "row warn", "Key awaiting your decision: " + t.candidate.kid + " · " + t.candidate.fingerprint + " · " + (t.candidate.linked ? "linked from a key you trust" : "NOT linked from any key you trust") + " — " + t.candidate.reason + ". Confirm the fingerprint with the peer's operator out of band before approving.");
      box.appendChild(c);
    }
    if (p.removedAt) return;
    var a = el("div", "actions");
    if (t.candidate) {
      a.appendChild(button("Approve key…", function () {
        var fp = window.prompt("Type or paste the fingerprint the peer's operator gave you (it must equal the candidate's):");
        if (!fp) return Promise.resolve();
        return api("POST", path(p.id, "/trust"), { action: "approve", fingerprint: fp.trim() });
      }));
      a.appendChild(button("Reject key", function () { return api("POST", path(p.id, "/trust"), { action: "reject" }); }));
    }
    if (t.state === "trusted") a.appendChild(button("Suspend trust", function () { return api("POST", path(p.id, "/trust"), { action: "suspend" }); }));
    if (t.state === "suspended") a.appendChild(button("Resume trust", function () { return api("POST", path(p.id, "/trust"), { action: "resume" }); }));
    if (t.state !== "revoked") a.appendChild(button("Revoke trust", function () { if (!window.confirm("Revoke trust in every key of " + p.name + "? Everything they signed is withheld from search.")) return Promise.resolve(); return api("POST", path(p.id, "/trust"), { action: "revoke" }); }));
    t.keys.filter(function (k) { return k.status === "trusted" || k.status === "retired"; }).forEach(function (k) {
      a.appendChild(button("Key " + k.kid + " compromised…", function () {
        var since = window.prompt("Treat records received from this time on as signed after compromise (ISO time; empty = now):");
        if (since === null) return Promise.resolve();
        return api("POST", path(p.id, "/trust"), since ? { action: "compromise", kid: k.kid, since: since } : { action: "compromise", kid: k.kid });
      }));
    });
    box.appendChild(a);
  }

  function renderPeer(p) {
    var box = el("div", "pub");
    box.appendChild(el("div", "row", p.name + " · " + p.baseUrl + " · " + p.networkId + (p.networkName ? " (" + p.networkName + ")" : "")));
    var st = el("div", "row"); st.appendChild(el("span", "state", p.removedAt ? "removed" : p.enabled ? p.status.state : "disabled"));
    st.appendChild(el("span", "muted", (p.status.detail ? " — " + p.status.detail : "") + (p.status.consecutiveFailures ? " · " + p.status.consecutiveFailures + " failed in a row" : ""))); box.appendChild(st);
    box.appendChild(el("div", "row muted", "Last attempt " + (p.status.lastAttemptAt || "never") + " · last success " + (p.status.lastSuccessAt || "never") + (p.dueAt ? " · next " + p.dueAt : "") + " · every " + Math.round(p.intervalMs / 60000) + " min · cursor " + (p.cursor ? "held" : "none") + (p.credentialEnv ? " · credential from $" + p.credentialEnv : " · no credential")));
    var pol = el("div", "row"); pol.appendChild(el("span", null, "Policy: new "));
    if (p.removedAt) { pol.appendChild(el("span", null, p.policy.newPublications + ", updates " + p.policy.updates + ", " + (p.policy.visible ? "visible" : "hidden") + (p.policy.requireLocalVerification ? ", local verification required" : ""))); }
    else {
      pol.appendChild(select(["ignore", "review", "automatic"], p.policy.newPublications, function (v) { return api("POST", path(p.id), { policy: { newPublications: v } }); }));
      pol.appendChild(el("span", null, " updates "));
      pol.appendChild(select(["review", "automatic"], p.policy.updates, function (v) { return api("POST", path(p.id), { policy: { updates: v } }); }));
      pol.appendChild(el("span", null, " in search "));
      pol.appendChild(select(["hidden", "visible"], p.policy.visible ? "visible" : "hidden", function (v) { return api("POST", path(p.id), { policy: { visible: v === "visible" } }); }));
      pol.appendChild(el("span", null, " local verification "));
      pol.appendChild(select(["required", "not required"], p.policy.requireLocalVerification ? "required" : "not required", function (v) { return api("POST", path(p.id), { policy: { requireLocalVerification: v === "required" } }); }));
    }
    box.appendChild(pol);
    var leg = el("div", "row"); leg.appendChild(el("span", null, "Unsigned (protocol v1) records "));
    if (p.removedAt) leg.appendChild(el("span", null, p.policy.legacyUnsigned));
    else {
      leg.appendChild(select(["refuse", "quarantine", "permit"], p.policy.legacyUnsigned, function (v) {
        if (v !== "refuse" && !window.confirm("Accept unsigned records from " + p.name + "? Nothing will prove which network published them. This is recorded in the peer's trust history.")) return Promise.resolve();
        return api("POST", path(p.id), { policy: { legacyUnsigned: v } });
      }));
      leg.appendChild(el("span", null, " linked rotations "));
      leg.appendChild(select(["approve each", "accept automatically"], p.policy.acceptLinkedRotations ? "accept automatically" : "approve each", function (v) { return api("POST", path(p.id), { policy: { acceptLinkedRotations: v === "accept automatically" } }); }));
    }
    box.appendChild(leg);
    renderTrust(p, box);
    var a = el("div", "actions");
    if (!p.removedAt) {
      a.appendChild(button(p.enabled ? "Disable" : "Enable", function () { return api("POST", path(p.id), { enabled: !p.enabled }); }));
      if (p.enabled) a.appendChild(button("Sync now", function () { return api("POST", path(p.id, "/sync")).then(function (r) { msg("Sync " + r.sync.outcome + (r.sync.error ? ": " + r.sync.error.detail : "")); }); }));
      a.appendChild(button("Remove", function () { if (!window.confirm("Stop federating with " + p.name + "? Its history and provenance are kept; its imports are withheld from search.")) return Promise.resolve(); return api("POST", path(p.id, "/remove"), {}); }));
    }
    a.appendChild(toggle("Syncs", function () { return api("GET", path(p.id, "/syncs?limit=20")).then(function (r) {
      var d = el("div"); if (!r.syncs.length) d.appendChild(el("div", "muted", "No syncs yet."));
      r.syncs.forEach(function (s) { var c = s.counts; d.appendChild(el("div", "row muted", s.startedAt + " · " + s.trigger + " · " + s.outcome + " · " + s.pages + " page(s) · received " + c.received + ", applied " + c.applied + ", unchanged " + c.unchanged + ", held " + c.held + ", ignored " + c.ignored + ", rejected " + c.rejected + ", lifecycle " + c.lifecycle + (s.cursorReset ? " · cursor reset: " + s.cursorReset : "") + (s.error ? " · " + s.error.state + ": " + s.error.detail : ""))); });
      return d; }); }, box));
    a.appendChild(toggle("Imports", function () { return api("GET", path(p.id, "/imports")).then(function (r) {
      var d = el("div"); if (!r.imports.length) d.appendChild(el("div", "muted", "Nothing received yet."));
      r.imports.forEach(function (i) { d.appendChild(renderImport(i, false)); }); return d; }); }, box));
    a.appendChild(toggle("Configuration history", function () { var d = el("pre", null, JSON.stringify(p.history, null, 2)); return Promise.resolve(d); }, box));
    box.appendChild(a);
    return box;
  }

  function toggleIn(label, make, box) { var a = el("div", "actions"); a.appendChild(toggle(label, make, box)); return a; }
  function toggle(label, make, box) {
    var shown = null; var b = el("button", null, label); b.type = "button";
    b.addEventListener("click", function () { msg(""); if (shown) { box.removeChild(shown); shown = null; return; } make().then(function (d) { shown = d; box.appendChild(d); }, function (e) { msg(e.message); }); });
    return b;
  }

  function renderImport(i, actions) {
    var rec = i.pending || i.applied || {};
    var d = el("div", "pub");
    d.appendChild(el("div", "row", ((rec.resource && rec.resource.claims && rec.resource.claims.name) || i.remotePublicationId) + " · " + ((rec.resource && rec.resource.canonicalUrl) || "") + " · from " + i.networkId));
    d.appendChild(el("div", "row", "Status: " + i.status + (i.lifecycle ? " · remote lifecycle " + i.lifecycle : "") + (i.localHold ? " · withheld here: " + i.localHold.reason : "") + (i.resourceId ? " · local resource " + i.resourceId : "")));
    if (rec.publisher) d.appendChild(el("div", "row muted", "Publisher (as the peer reports it): " + rec.publisher.name + " (" + rec.publisher.id + ", ownership " + rec.publisher.ownership.status + " at " + rec.network.name + ")"));
    if (i.signature) d.appendChild(el("div", "row muted", "Signature: verified by this installation with key " + i.signature.kid + " (" + i.signature.fingerprint + ") at " + i.signature.receivedAt + ". This proves the sending network, not the content's truth."));
    else if (i.legacy) d.appendChild(el("div", "row warn", "UNSIGNED: received " + i.legacy.receivedAt + " under legacy policy " + i.legacy.policy + ". Nothing proves which network published it."));
    if (i.pendingSignature) d.appendChild(el("div", "row muted", "Held revision is signed with key " + i.pendingSignature.kid + "."));
    if (i.rejection) d.appendChild(el("div", "row err", "Rejected " + i.rejection.at + " [" + (i.rejection.code || "?") + "]: " + i.rejection.reason + (i.rejection.kid ? " · key " + i.rejection.kid : "") + ". Accepted state was not changed."));
    if (i.pending) d.appendChild(el("div", "row muted", "Waiting for review: revision " + i.pending.revision + (i.applied ? " (an update; revision " + i.applied.revision + " stays recorded meanwhile)" : " (new)")));
    if (actions && i.pending) {
      var a = el("div", "actions");
      a.appendChild(button("Approve", function () { return api("POST", "/v1/admin/imports/" + encodeURIComponent(i.id) + "/review", { decision: "approve" }); }));
      a.appendChild(button("Reject", function () { var r = window.prompt("Reason (optional)") || undefined; return api("POST", "/v1/admin/imports/" + encodeURIComponent(i.id) + "/review", r ? { decision: "reject", reason: r } : { decision: "reject" }); }));
      d.appendChild(a);
    }
    return d;
  }

  function list(target, items, empty, actions) {
    var t = $(target); t.textContent = "";
    if (!items.length) t.appendChild(el("div", "muted", empty));
    items.forEach(function (i) { t.appendChild(renderImport(i, actions)); });
  }

  function load() {
    return Promise.all([api("GET", "/v1/admin/federation"), api("GET", "/v1/admin/peers"), api("GET", "/v1/admin/imports?status=pending-review"), api("GET", "/v1/admin/imports?status=rejected"), api("GET", "/v1/admin/federation/signing")]).then(function (r) {
      var n = r[0];
      renderIdentity(r[4]);
      $("who").textContent = "This installation: " + n.network.name + " · " + n.network.id + " · protocol " + n.protocol + " v" + n.version + " · " + n.publications + " public publication(s) exported (give the network id to a peer's operator out of band)";
      $("app").hidden = false;
      var peers = $("peers"); peers.textContent = "";
      if (!r[1].peers.length) peers.appendChild(el("div", "muted", "No peers configured."));
      r[1].peers.forEach(function (p) { peers.appendChild(renderPeer(p)); });
      list("review", r[2].imports, "Nothing held for review.", true);
      list("rejected", r[3].imports, "No rejected records.", false);
      // A render counter, so automated tests can wait for a re-render instead of guessing.
      document.body.setAttribute("data-renders", String(Number(document.body.getAttribute("data-renders") || 0) + 1));
    }, function (e) { msg(e.message); });
  }

  $("key-form").addEventListener("submit", function (ev) { ev.preventDefault(); key = $("key").value.trim(); $("key").value = ""; if (key) { msg(""); load(); } });
  $("add-form").addEventListener("submit", function (ev) {
    ev.preventDefault(); msg("");
    var body = { name: $("p-name").value.trim(), baseUrl: $("p-url").value.trim(), networkId: $("p-net").value.trim() };
    var env = $("p-env").value.trim(); if (env) body.credentialEnv = env;
    var fp = $("p-fp").value.trim(); if (fp) body.fingerprint = fp;
    api("POST", "/v1/admin/peers", body).then(load, function (e) { msg(e.message); });
  });
})();
