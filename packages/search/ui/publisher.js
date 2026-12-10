// Publisher dashboard. The key is held in memory only: never stored, never put in a URL.
// Every value from the server is inserted with textContent.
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

  function render(v) {
    var box = el("div", "pub");
    box.appendChild(el("div", "row", v.protocol.toUpperCase() + " · " + v.canonicalUrl + " · " + v.scope));
    var st = el("div", "row"); st.appendChild(el("span", "state", v.state)); st.appendChild(el("span", "muted", (v.stateReason ? " — " + v.stateReason : "") + (v.refresh.inProgress ? " (Search is reading it now)" : ""))); box.appendChild(st);
    box.appendChild(el("div", "row", "Ownership: " + v.ownership.status + (v.ownership.method ? " via " + v.ownership.method : "") + (v.ownership.expiresAt ? ", until " + v.ownership.expiresAt : "") + (v.ownership.reason ? " (" + v.ownership.reason + ")" : "")));
    box.appendChild(el("div", "row muted", v.ownership.note));
    (v.challenges || []).forEach(function (c) {
      var i = c.instructions;
      box.appendChild(el("div", "row", "Open " + c.method + " challenge, expires " + c.expiresAt + (c.lastFailure ? " · last check failed: " + c.lastFailure.reason : "")));
      box.appendChild(el("pre", null, c.method === "http" ? i.url + "\n" + i.content : i.name + "  TXT  \"" + i.value + "\""));
      var a = el("div", "actions"); a.appendChild(button("Check challenge now", function () { return api("POST", "/v1/publications/" + v.id + "/challenges/" + c.id + "/verify").then(function (r) { if (r.outcome !== "verified") msg("Not verified: " + r.reason); }); })); box.appendChild(a);
    });
    if (v.resource) box.appendChild(el("div", "row", "Resource " + v.resource.id + (v.resource.name ? " · " + v.resource.name : "") + " [" + v.resource.status + "]"));
    if (v.capabilities.length) box.appendChild(el("div", "row", "Capabilities (" + v.capabilities.length + "): " + v.capabilities.map(function (c) { return c.name + (c.status === "active" ? "" : " [" + c.status + "]"); }).join(", ")));
    if (v.refresh.applies) box.appendChild(el("div", "row muted", "Refresh every " + v.refresh.intervalHours + " h · last: " + (v.refresh.lastRunAt ? v.refresh.lastOutcome + " at " + v.refresh.lastRunAt : "never") + (v.refresh.nextAt ? " · next " + v.refresh.nextAt : "") + (v.refresh.consecutiveFailures ? " · " + v.refresh.consecutiveFailures + " failed in a row" : "")));
    if (v.lastError) box.appendChild(el("div", "row err", "Last error (" + v.lastError.at + "): " + v.lastError.message));
    (v.next || []).forEach(function (n) { box.appendChild(el("div", "row", "Next: " + n)); });
    var a = el("div", "actions");
    if (v.state === "draft" || v.state === "pending-verification" || v.state === "verification-expired") {
      a.appendChild(button("HTTPS challenge", function () { return api("POST", "/v1/publications/" + v.id + "/challenges", { method: "http" }); }));
      a.appendChild(button("DNS challenge", function () { return api("POST", "/v1/publications/" + v.id + "/challenges", { method: "dns" }); }));
    }
    if ((v.state === "draft" || v.state === "pending-verification") && v.ownership.status === "verified") a.appendChild(button("Publish", function () { return api("POST", "/v1/publications/" + v.id + "/publish"); }));
    if (v.state === "published" && v.refresh.applies) a.appendChild(button("Refresh now", function () { return api("POST", "/v1/publications/" + v.id + "/refresh"); }));
    if (v.state === "published" || v.state === "verification-expired") a.appendChild(button("Withdraw", function () { return api("POST", "/v1/publications/" + v.id + "/retire", {}); }));
    if (v.state === "retired") a.appendChild(button("Reactivate", function () { return api("POST", "/v1/publications/" + v.id + "/reactivate", {}); }));
    a.appendChild(button("History", function () { return api("GET", "/v1/publications/" + v.id + "/history").then(function (h) { var p = el("pre", null, JSON.stringify(h, null, 2)); box.appendChild(p); return Promise.reject(new Error("")); }).catch(function (e) { if (e.message) throw e; }); }));
    box.appendChild(a);
    return box;
  }

  function load() {
    return Promise.all([api("GET", "/v1/publisher"), api("GET", "/v1/publications")]).then(function (r) {
      var me = r[0];
      $("who").textContent = me.publisher.name + " (" + me.publisher.kind + ", " + me.publisher.id + ") · may publish into " + me.scopes.join(", ");
      $("app").hidden = false;
      var list = $("list"); list.textContent = "";
      if (!r[1].publications.length) list.appendChild(el("div", "muted", "No publications yet."));
      r[1].publications.forEach(function (v) { list.appendChild(render(v)); });
      var keys = $("keys"); keys.textContent = "";
      me.keys.forEach(function (k) { keys.appendChild(el("div", "row", k.id + " · " + k.keyPrefix + " · " + k.status + " · " + k.name + (k.lastUsedAt ? " · last used " + k.lastUsedAt : ""))); });
    }, function (e) { msg(e.message); });
  }

  $("key-form").addEventListener("submit", function (ev) { ev.preventDefault(); key = $("key").value.trim(); $("key").value = ""; if (key) { msg(""); load(); } });
  $("create-form").addEventListener("submit", function (ev) {
    ev.preventDefault(); msg("");
    api("POST", "/v1/publications", { protocol: $("protocol").value, url: $("url").value.trim() }).then(load, function (e) { msg(e.message); });
  });
})();
