/*!
 * AppPort Search UI: a dependency-free search box for any page.
 *
 *   <div id="search"></div>
 *   <script src="http://127.0.0.1:8787/ui/appport-search.js"></script>
 *   <script>
 *     AppPortSearch.mount("#search", { baseUrl: "http://127.0.0.1:8787", apiKey: "app_live_..." });
 *   </script>
 *
 * Use a key created for this page's origin with search.read only
 * (`appport-search key create --name web --origin https://your.site`): it is visible to
 * anyone who loads the page. All result text is inserted as text, never as HTML.
 *
 * Options: baseUrl, apiKey, limit, types, sources (["index"], ["web"] or both; web needs a
 * key with search.web), placeholder, onResults, mode ("search", the default, or
 * "capabilities": intent discovery of capabilities, with a detail view that walks through
 * Discover, Inspect, Connect, Authorize and Use). The widget never connects to or invokes a
 * discovered capability: Connect and Use are shown as code for the developer to run.
 */
(function (root) {
  "use strict";

  var STYLE =
    ".aps{font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;color:#1d2433;max-width:760px}" +
    ".aps form{display:flex;gap:8px;margin:0 0 12px}" +
    ".aps input[type=search]{flex:1;padding:8px 10px;border:1px solid #c5cbd6;border-radius:6px;font:inherit}" +
    ".aps button{padding:8px 14px;border:1px solid #2f5bd3;background:#2f5bd3;color:#fff;border-radius:6px;font:inherit;cursor:pointer}" +
    ".aps button[disabled]{opacity:.6;cursor:default}" +
    ".aps .aps-more{background:#fff;color:#2f5bd3;margin-top:8px}" +
    ".aps ol{list-style:none;margin:0;padding:0}" +
    ".aps li{padding:10px 0;border-top:1px solid #e6e9ef}" +
    ".aps .aps-title{font-weight:600;font-size:15px}" +
    ".aps .aps-url{color:#3b6e3b;font-size:12px;word-break:break-all}" +
    ".aps .aps-desc{margin:2px 0}" +
    ".aps .aps-meta{font-size:12px;color:#5b6475;display:flex;flex-wrap:wrap;gap:6px}" +
    ".aps .aps-chip{border:1px solid #d5dae3;border-radius:10px;padding:0 7px}" +
    ".aps .aps-chip.v{border-color:#2e8b57;color:#2e8b57}" +
    ".aps .aps-status{font-size:13px;color:#5b6475;margin:6px 0}" +
    ".aps .aps-error{color:#b3261e}" +
    ".aps .aps-note{font-size:12px;color:#7a8191;margin-top:10px}" +
    ".aps .aps-chip.x{border-color:#b26a00;color:#b26a00}" +
    ".aps .aps-inputs{font-size:12px;color:#36405a;margin:2px 0}" +
    ".aps .aps-details{background:#fff;color:#2f5bd3;padding:2px 10px;margin-top:4px;font-size:12px}" +
    ".aps .aps-panel{border:1px solid #d5dae3;border-radius:6px;padding:8px 12px;margin-top:6px;font-size:13px}" +
    ".aps .aps-step{margin:8px 0}" +
    ".aps .aps-step h4{margin:0 0 2px;font-size:13px}" +
    ".aps .aps-step.off h4{color:#7a8191}" +
    ".aps pre{background:#f5f7fa;border-radius:4px;padding:6px;overflow:auto;font-size:12px;margin:4px 0;white-space:pre-wrap}" +
    ".aps ul{margin:2px 0;padding-left:18px}" +
    ".aps .aps-verify{border-top:1px dashed #d5dae3;margin-top:6px;padding-top:4px}" +
    ".aps .aps-verify h4{margin:0 0 2px;font-size:13px}";

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }

  function safeHref(url) {
    try {
      var u = new URL(url);
      return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
    } catch (e) {
      return null;
    }
  }

  function ensureStyle() {
    if (document.getElementById("aps-style")) return;
    var s = document.createElement("style");
    s.id = "aps-style";
    s.textContent = STYLE;
    document.head.appendChild(s);
  }

  function provenance(r) {
    var chips = [];
    var ev = r.evidence || {};
    if (r.source === "web") {
      var p = r.provider || {};
      chips.push({ text: "web result · " + (p.name || p.id || "provider") + " #" + p.rank });
      if (r.published && r.published.value) chips.push({ text: "published " + r.published.value });
      if (r.possibleDuplicateOf) chips.push({ text: "possible duplicate" });
      chips.push({ text: "unverified" });
      return chips;
    }
    (ev.verified || []).forEach(function (l) {
      chips.push({ text: l, verified: true });
    });
    if (ev.publisherClaimed) chips.push({ text: "publisher-claimed" });
    var methods = (ev.retrieved && ev.retrieved.methods) || [];
    if (methods.indexOf("browser") >= 0) chips.push({ text: "browser-rendered" });
    if (methods.indexOf("http") >= 0) chips.push({ text: "retrieved" });
    (ev.sourceKinds || []).forEach(function (k) {
      chips.push({ text: "source: " + k });
    });
    (ev.expired || []).forEach(function (l) {
      chips.push({ text: l.replace("-verified", "") + " check expired", expired: true });
    });
    if (!(ev.verified || []).length) chips.push({ text: "unverified" });
    return chips;
  }

  function pre(value) {
    return el("pre", null, JSON.stringify(value, null, 2));
  }

  function list(items) {
    var ul = el("ul");
    items.forEach(function (t) {
      ul.appendChild(el("li", null, t));
    });
    return ul;
  }

  function step(n, title, on) {
    var d = el("div", "aps-step" + (on ? "" : " off"));
    d.appendChild(el("h4", null, n + ". " + title));
    return d;
  }

  var PROTOCOL_NAMES = { appport: "AppPort", a2a: "A2A", mcp: "MCP", openapi: "OpenAPI" };

  function nativeLine(nat) {
    if (!nat) return "Native identity: not stated";
    var parts = [(PROTOCOL_NAMES[nat.protocol] || nat.protocol) + (nat.protocolVersion ? " " + nat.protocolVersion : "")];
    if (nat.kind) parts.push(nat.kind);
    if (nat.id) parts.push("id " + nat.id);
    if (nat.method || nat.path) parts.push([nat.method, nat.path].filter(Boolean).join(" "));
    if (nat.version !== undefined && nat.version !== null) parts.push("version " + nat.version);
    if (nat.document) parts.push("from " + nat.document + (nat.documentVersion ? " (document version " + nat.documentVersion + ")" : ""));
    if (nat.derived) parts.push("derived: " + nat.derived);
    return "Native identity: " + parts.join(" · ");
  }

  function sourced(label, v) {
    if (!v) return label + ": not stated";
    if (v.value === null && v.note) return label + ": " + v.note;
    return label + ": " + JSON.stringify(v.value) + (v.source ? " (stated by " + v.source.kind + " " + v.source.id + ")" : "");
  }

  /** The capability detail view. Text only; every value is inserted with textContent. */
  var ASSURANCE_TEXT = {
    "independently-verified": "Independently verified: Search retrieved the description and it held up when checked.",
    "independently-observed": "Independently observed: Search recorded this itself, but no check of its description has passed.",
    "publisher-asserted": "Publisher-asserted only: a registered publisher says so; Search has not independently observed or verified it.",
    "peer-asserted": "Peer-asserted only: another Search installation listed it; this installation has not independently observed or verified it.",
    unknown: "Unknown: nothing is recorded beyond its identity.",
  };
  var RESULT_TEXT = {
    passed: "passed",
    failed: "failed: the description was retrieved and did not hold up",
    inconclusive: "inconclusive: the check could not decide (for example robots.txt refused it, or sources conflict)",
    unavailable: "unavailable: Search could not reach the description; this is not a withdrawal",
    unverifiable: "unverifiable: Search has no safe check for this protocol",
    expired: "expired: it passed, but the result is older than this instance's freshness window",
  };

  function checkLine(x) {
    var r = x.result || x.state;
    return x.target + " · " + (RESULT_TEXT[r] || r) + " · " + x.checkedAt + (x.failure ? " · " + x.failure.category + (x.failure.detail ? ": " + x.failure.detail : "") : "") + (x.lastPassedAt && r !== "passed" ? " · last passed " + x.lastPassedAt : "") + (x.lastVerifiedAt && r !== "verified" ? " · last passed " + x.lastVerifiedAt : "");
  }

  /** Verification: summary from the capability view, details fetched on request. */
  function renderVerification(c, request) {
    var box = el("div", "aps-verify");
    box.appendChild(el("h4", null, "Verification"));
    var a = c.assurance;
    if (a) {
      box.appendChild(el("div", "aps-assurance", ASSURANCE_TEXT[a.state] || a.state));
      var flags = [];
      if (a.latestCheckFailed) flags.push("the latest check failed");
      if (a.stale) flags.push("stale");
      if (a.conflicting) flags.push("sources or declarations conflict");
      if (a.unavailable) flags.push("unavailable when last checked");
      if (flags.length) box.appendChild(el("div", "aps-flags", "Also: " + flags.join("; ") + "."));
      box.appendChild(el("div", "aps-note", a.note));
    }
    c.providers.forEach(function (p) {
      var v = p.verification || [];
      box.appendChild(el("div", null, p.title + " — protocol checks: " + (v.length ? "" : "none recorded")));
      if (v.length) box.appendChild(list(v.map(checkLine)));
    });
    var more = el("button", "aps-details", "Verification details");
    more.type = "button";
    var out = el("div", "aps-vdetail");
    more.addEventListener("click", function () {
      if (out.childNodes.length) {
        out.textContent = "";
        return;
      }
      more.disabled = true;
      var id = encodeURIComponent(c.id);
      Promise.all([
        request("GET", "/v1/resources/" + id + "/verification"),
        request("GET", "/v1/resources/" + id + "/verification/changes"),
        request("GET", "/v1/resources/" + id + "/verification/availability"),
        request("GET", "/v1/resources/" + id + "/relationships"),
      ])
        .then(function (rs) {
          var st = rs[0], ch = rs[1], av = rs[2], rel = rs[3];
          out.appendChild(el("div", null, "Checked: " + (st.checkedThrough ? "through its provider " + st.checkedThrough.provider : st.resourceId) + " · protocol " + st.protocol + (st.support.supported ? "" : " · not checkable: " + (st.support.reason || "unsupported"))));
          out.appendChild(el("div", null, "Latest results:"));
          out.appendChild(list(st.checks.length ? st.checks.map(checkLine) : ["no verification has run"]));
          var sc = st.schedule;
          out.appendChild(el("div", null, sc.enrolled ? "Re-verification: " + sc.state + (sc.nextAt ? ", next " + sc.nextAt : "") + (sc.consecutiveFailures ? ", " + sc.consecutiveFailures + " consecutive failures" : "") : "Re-verification: not scheduled"));
          out.appendChild(el("div", null, st.ownership.note + " (" + st.ownership.records + " ownership records)"));
          out.appendChild(el("div", null, "Contract versions observed: " + ch.versions.length));
          if (ch.changes.length) out.appendChild(list(ch.changes.map(function (x) { return x.at + " changed: " + [x.added.length ? "added " + x.added.join(", ") : "", x.removed.length ? "removed " + x.removed.join(", ") : "", x.changed.length ? "changed " + x.changed.join(", ") : ""].filter(Boolean).join("; "); })));
          out.appendChild(el("div", null, "Availability: " + av.current + (av.withdrawn ? " · withdrawn by its publisher or an operator" : "") + " · " + av.summary.reachable + " reachable, " + av.summary.unreachable + " unreachable, " + av.summary.undecided + " undecided of " + av.summary.attempts + " checks"));
          if (av.attempts.length) out.appendChild(list(av.attempts.slice(0, 10).map(function (x) { return x.at + " " + x.result + (x.category ? " (" + x.category + ")" : ""); })));
          out.appendChild(el("div", "aps-note", av.note));
          var assoc = rel.associations.concat(rel.duplicateCandidates);
          out.appendChild(el("div", null, "Relationships found by Search: " + (assoc.length ? "" : "none")));
          if (assoc.length) out.appendChild(list(assoc.map(function (x) { return x.kind + " · " + x.other + " · " + x.strength + " · " + x.status + " · " + x.method; })));
          out.appendChild(el("div", "aps-note", rel.semantics.note));
          out.appendChild(el("div", "aps-note", st.note));
        })
        .catch(function (e) {
          out.appendChild(el("div", "aps-error", "Could not load verification: " + e.message));
        })
        .then(function () {
          more.disabled = false;
        });
    });
    box.appendChild(more);
    box.appendChild(out);
    return box;
  }

  function renderCapability(c, request) {
    var panel = el("div", "aps-panel");
    var s1 = step(1, "Discover", true);
    s1.appendChild(el("div", null, "Found by Search in " + (c.providers.length ? c.providers.map(function (p) { return p.title + " (" + p.type + ")"; }).join(", ") : "no visible provider") + ". Discovery does not establish trust."));
    c.providers.forEach(function (p) {
      if (!p.publisher) return;
      var pb = p.publisher, o = pb.ownership;
      var who = pb.registered ? "Registered by publisher " + ((pb.identity && pb.identity.name) || (pb.identity && pb.identity.id) || "unknown") + " (a claim)" : "Not registered by a publisher";
      var own = o.state === "not-checked" ? "ownership not checked" : "ownership check " + o.state + (o.method ? " (" + o.method + ", " + o.checkedAt + ")" : "");
      s1.appendChild(el("div", "aps-publisher", p.title + ": " + who + "; " + own + ". " + pb.note));
    });
    var f = c.federation;
    if (f && f.origin === "federated") {
      var lv = f.localVerification || {};
      var rv = f.remoteVerification;
      var ra = f.remoteAvailable || {};
      s1.appendChild(el("div", "aps-publisher", "Published by " + ((f.publishedBy && (f.publishedBy.name || f.publishedBy.id)) || "unknown") + ", as stated by " + ((f.firstRecordedBy && (f.firstRecordedBy.networkName || f.firstRecordedBy.networkId)) || "the originating network") + " (not verified here)."));
      s1.appendChild(el("div", "aps-publisher", "First recorded by " + ((f.firstRecordedBy && (f.firstRecordedBy.networkName || f.firstRecordedBy.networkId)) || "unknown") + "; introduced by peer " + ((f.introducedBy && (f.introducedBy.peerName || f.introducedBy.peerId)) || "unknown") + "."));
      s1.appendChild(el("div", "aps-publisher", "Checked here: " + (lv.state || "not-checked") + (lv.checkedAt ? " (" + lv.checkedAt + ")" : "") + (lv.matchesRemoteReport === false ? "; differs from what the peer described" : lv.matchesRemoteReport === true ? "; matches what the peer described" : "") + "."));
      if (rv) s1.appendChild(el("div", "aps-publisher", "The originating network reports: " + ((rv.protocol && rv.protocol.outcome) || "no check") + (rv.protocol && rv.protocol.checkedAt ? " (" + rv.protocol.checkedAt + ")" : "") + " — its claim, not verification here."));
      var sg = f.signature;
      if (sg) s1.appendChild(el("div", "aps-publisher", "Signature: " + sg.state + (sg.kid ? " (key " + sg.kid + (sg.peerTrust ? "; peer trust " + sg.peerTrust : "") + ")" : "") + ". " + (sg.explanation || "") + " " + (sg.note || "")));
      s1.appendChild(el("div", "aps-publisher", "Peer: " + (ra.peerState || "unknown") + (ra.lastSuccessfulSync ? ", last synced " + ra.lastSuccessfulSync : "") + "."));
    }
    s1.appendChild(el("div", "aps-native", nativeLine(c.native)));
    panel.appendChild(s1);

    var s2 = step(2, "Inspect", true);
    if (c.description) s2.appendChild(el("div", null, (c.federation && c.federation.origin === "federated" ? "Description, as the originating network lists it: " : "Publisher's description: ") + c.description));
    var inputs = c.contract.inputs || [];
    s2.appendChild(el("div", null, inputs.length ? "Inputs: " + inputs.map(function (f) { return f.name + (f.required ? " (required)" : "") + (f.type ? ": " + f.type : ""); }).join(", ") : "Inputs: not stated"));
    var outputs = c.contract.outputs || [];
    if (outputs.length) s2.appendChild(el("div", null, "Outputs: " + outputs.map(function (f) { return f.name + (f.type ? ": " + f.type : ""); }).join(", ")));
    s2.appendChild(el("div", null, "Input schema" + (c.contract.inputSchema ? " (from " + c.contract.inputSchema.source.adapter + ")" : ": not stated")));
    if (c.contract.inputSchema) s2.appendChild(pre(c.contract.inputSchema.value));
    s2.appendChild(el("div", null, "Output schema" + (c.contract.outputSchema ? " (from " + c.contract.outputSchema.source.adapter + ")" : ": not stated")));
    if (c.contract.outputSchema) s2.appendChild(pre(c.contract.outputSchema.value));
    (c.contract.conflicts || []).forEach(function (k) {
      s2.appendChild(el("div", "aps-conflict", "Sources disagree on " + k.predicate + ": " + k.values.map(function (v) { return v.source + " (" + v.observedAt + ")"; }).join(" vs ") + ". Shown: " + k.selected.source + "."));
    });
    var hist = c.contract.history || [];
    if (hist.length > 1) {
      s2.appendChild(el("div", null, "Contract history:"));
      s2.appendChild(list(hist.map(function (h) { return (h.current ? "current · " : "earlier · ") + h.source + " · " + h.firstObservedAt + " to " + h.lastObservedAt + " · " + h.digest.slice(0, 12); })));
    }
    if (c.freshness) s2.appendChild(el("div", "aps-fresh", (c.freshness.stale ? "Stale: " : "Last observed: ") + (c.freshness.lastObservedAt || "never") + (c.freshness.ageDays !== null && c.freshness.ageDays !== undefined ? " (" + c.freshness.ageDays + " days ago)" : "")));
    s2.appendChild(el("div", null, "Checked:"));
    s2.appendChild(list(c.evidence.checked.length ? c.evidence.checked : ["nothing has been checked independently"]));
    s2.appendChild(el("div", null, "Not checked:"));
    s2.appendChild(list(c.evidence.notChecked));
    if (c.unknown && c.unknown.length) {
      s2.appendChild(el("div", null, "Unknown:"));
      s2.appendChild(list(c.unknown));
    }
    if (c.history.events.length) {
      s2.appendChild(el("div", null, "History:"));
      s2.appendChild(list(c.history.events.map(function (e) { return e.at + " " + e.kind + (e.reason ? ": " + e.reason : ""); })));
    }
    s2.appendChild(renderVerification(c, request));
    panel.appendChild(s2);

    var n = c.next || {};
    var viaAppPort = n.via === "appport" && n.available;
    var native = n.path === "native";
    var protocol = PROTOCOL_NAMES[n.via] || n.via;
    // Native paths are described as text: what a developer would do in their own code.
    // Search has not connected, and the page offers nothing to press.
    var nativeSteps = function (kind) {
      return (n.steps || []).filter(function (x) { return kind.indexOf(x.step) >= 0; }).map(function (x) { return x.action + (x.target ? " (" + (typeof x.target === "string" ? x.target : JSON.stringify(x.target)) + ")" : ""); });
    };
    var s3 = step(3, "Connect", viaAppPort);
    if (viaAppPort) {
      s3.appendChild(el("div", null, "Run in your code with AppPort (this page does not connect):"));
      s3.appendChild(el("pre", null, 'import { AppPort } from "@appport/client";\nimport { createHttpTransport } from "@appport/transport-http";\nconst app = await AppPort.discover({ origin: ' + JSON.stringify(n.target.origin) + ", transports: { http: createHttpTransport } });\nconst manifest = await app.load(); // compare with compareContract() from @appport/search/appport"));
    } else if (native) {
      s3.appendChild(el("div", null, "Not available through AppPort. Native " + protocol + " path — Search has not connected to it" + (n.available ? "" : " (" + (n.reason || "not usable") + ")") + ":"));
      s3.appendChild(list(nativeSteps(["inspect", "connect"])));
      var reqs = n.requirements || {};
      var reqKeys = Object.keys(reqs);
      if (reqKeys.length) {
        s3.appendChild(el("div", null, "What its source states:"));
        s3.appendChild(list(reqKeys.map(function (k) { return k + ": " + (typeof reqs[k] === "string" ? reqs[k] : JSON.stringify(reqs[k])); })));
      }
    } else {
      s3.appendChild(el("div", null, "Not available through AppPort: " + (n.reason || "unknown")));
    }
    panel.appendChild(s3);

    var s4 = step(4, "Authorize", viaAppPort);
    var perms = c.requirements.permissions ? c.requirements.permissions.value : null;
    s4.appendChild(el("div", null, perms && perms.length ? "Required permissions (stated by the application): " + perms.join(", ") : "Required permissions: not stated"));
    if (native) {
      s4.appendChild(el("div", null, sourced("Authentication required (as stated)", c.requirements.authentication)));
      if (c.requirements.securityRequirements) s4.appendChild(el("div", null, sourced("Security requirements (as stated)", c.requirements.securityRequirements)));
      s4.appendChild(list(nativeSteps(["authorize", "authenticate"])));
    }
    s4.appendChild(el("div", null, c.requirements.authority));
    panel.appendChild(s4);

    var s5 = step(5, "Use", viaAppPort);
    if (viaAppPort) {
      s5.appendChild(el("pre", null, "await app.call(" + JSON.stringify(n.target.capability) + ", input, { invocation: { grantRef } });"));
      s5.appendChild(el("div", null, "An explicit call from your code. Search never invokes capabilities."));
    } else if (native) {
      s5.appendChild(list(nativeSteps(["use", "invoke", "call"])));
      s5.appendChild(el("div", null, "From your own " + protocol + " client. Search never invokes capabilities."));
    } else {
      s5.appendChild(el("div", null, "No AppPort invocation path: " + (n.reason || "unknown")));
    }
    panel.appendChild(s5);
    return panel;
  }

  function mount(target, options) {
    var host = typeof target === "string" ? document.querySelector(target) : target;
    if (!host) throw new Error("AppPortSearch.mount: target not found");
    options = options || {};
    if (!options.baseUrl) throw new Error("AppPortSearch.mount: baseUrl is required");
    if (!options.apiKey) throw new Error("AppPortSearch.mount: apiKey is required");
    var base = String(options.baseUrl).replace(/\/+$/, "");
    var limit = Math.max(1, Math.min(50, options.limit || 10));
    ensureStyle();

    var rootEl = el("div", "aps");
    var form = el("form");
    form.setAttribute("role", "search");
    var input = el("input");
    input.type = "search";
    input.name = "q";
    var capabilityMode = options.mode === "capabilities";
    input.placeholder = options.placeholder || (capabilityMode ? "What do you need to do? e.g. Send an invoice" : "Search agents, APIs, MCP servers, documents…");
    input.setAttribute("aria-label", "Search");
    input.maxLength = 512;
    var button = el("button", null, "Search");
    button.type = "submit";
    form.appendChild(input);
    form.appendChild(button);
    var status = el("div", "aps-status");
    status.setAttribute("aria-live", "polite");
    var list = el("ol");
    var more = el("button", "aps-more", "More results");
    more.type = "button";
    more.hidden = true;
    var note = el("div", "aps-note");
    rootEl.appendChild(form);
    rootEl.appendChild(status);
    rootEl.appendChild(list);
    rootEl.appendChild(more);
    rootEl.appendChild(note);
    host.appendChild(rootEl);

    var state = { q: "", cursor: null, shown: 0, controller: null };

    function setBusy(busy) {
      button.disabled = busy;
      more.disabled = busy;
      if (busy) {
        status.className = "aps-status";
        status.textContent = "Searching…";
      }
    }

    function request(method, path, body, signal) {
      return fetch(base + path, {
        method: method,
        headers: Object.assign({ authorization: "Bearer " + options.apiKey }, body ? { "content-type": "application/json" } : {}),
        body: body ? JSON.stringify(body) : undefined,
        signal: signal,
      }).then(function (res) {
        return res.text().then(function (text) {
          var json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch (e) {}
          if (!res.ok) {
            var err = new Error((json && json.error && json.error.message) || "HTTP " + res.status);
            err.code = json && json.error && json.error.code;
            throw err;
          }
          return json;
        });
      });
    }

    function render(r) {
      var li = el("li");
      var href = safeHref(r.url);
      var title = el(href ? "a" : "span", "aps-title", r.title || r.id);
      if (href) {
        title.href = href;
        title.target = "_blank";
        title.rel = "noopener noreferrer nofollow";
      }
      li.appendChild(title);
      if (href) li.appendChild(el("div", "aps-url", href));
      if (r.description) li.appendChild(el("div", "aps-desc", r.description));
      var meta = el("div", "aps-meta");
      meta.appendChild(el("span", "aps-chip", r.type));
      (r.protocols || []).forEach(function (p) {
        meta.appendChild(el("span", "aps-chip", p));
      });
      provenance(r).forEach(function (c) {
        meta.appendChild(el("span", "aps-chip" + (c.verified ? " v" : c.expired ? " x" : ""), c.text));
      });
      if (r.status && r.status !== "active") meta.appendChild(el("span", "aps-chip", r.status));
      if (r.evidence && r.evidence.observed && r.evidence.observed.availability !== "unknown") meta.appendChild(el("span", "aps-chip", r.evidence.observed.availability));
      if (r.origin === "federated") meta.appendChild(el("span", "aps-chip", "federated"));
      if (r.match) meta.appendChild(el("span", "aps-chip", "match: " + r.match.kind + " · " + Math.round(r.match.coverage * 100) + "% of terms"));
      li.appendChild(meta);
      if (r.origin === "federated" && r.federation) li.appendChild(el("div", "aps-inputs", "Listed by another Search installation: " + (r.federation.networkName || r.federation.networkId) + (r.federation.peerName ? ", via peer " + r.federation.peerName : "") + ". Its claims are not verification here." + (r.federation.signature ? " Signature: " + r.federation.signature.state + " (proves the sending network, not safety)." : "")));
      if (r.type === "capability") {
        if (r.providers && r.providers.length) li.appendChild(el("div", "aps-inputs", "Provided by " + r.providers.map(function (p) { return p.title; }).join(", ")));
        var req = ((r.capability && r.capability.inputs) || []).filter(function (f) { return f.required; });
        li.appendChild(el("div", "aps-inputs", r.capability && r.capability.hasInputSchema ? (req.length ? "Required inputs: " + req.map(function (f) { return f.name; }).join(", ") : "No required inputs") : "Inputs: not stated"));
        var details = el("button", "aps-details", "Details");
        details.type = "button";
        details.addEventListener("click", function () {
          var open = li.querySelector(".aps-panel");
          if (open) return li.removeChild(open);
          details.disabled = true;
          request("GET", "/v1/capabilities/" + encodeURIComponent(r.id))
            .then(function (c) {
              li.appendChild(renderCapability(c, request));
            })
            .catch(function (e) {
              li.appendChild(el("div", "aps-panel aps-error", "Could not load details: " + e.message));
            })
            .then(function () {
              details.disabled = false;
            });
        });
        li.appendChild(details);
      }
      list.appendChild(li);
    }

    function run(append) {
      if (state.controller) state.controller.abort();
      var controller = typeof AbortController === "function" ? new AbortController() : null;
      state.controller = controller;
      setBusy(true);
      var body = capabilityMode ? { intent: state.q || " ", limit: limit, types: options.types || ["capability"] } : { q: state.q, limit: limit };
      if (!capabilityMode && options.types) body.types = options.types;
      if (!capabilityMode && options.sources) body.sources = options.sources;
      if (capabilityMode && options.filters) body.filters = options.filters;
      if (append && state.cursor) body.cursor = state.cursor;
      return request("POST", capabilityMode ? "/v1/discover" : "/v1/search", body, controller ? controller.signal : undefined)
        .then(function (data) {
          if (!append) {
            list.textContent = "";
            state.shown = 0;
          }
          data.results.forEach(render);
          state.shown += data.results.length;
          state.cursor = data.nextCursor || null;
          more.hidden = !state.cursor;
          status.className = "aps-status";
          var failed = [];
          var srcs = data.sources || {};
          Object.keys(srcs).forEach(function (k) {
            if (srcs[k] && srcs[k].status === "failed") failed.push(k + " search unavailable: " + ((srcs[k].error && srcs[k].error.message) || "failed"));
          });
          if (typeof data.total === "number") {
            status.textContent = data.total === 0 ? "No results." : "Showing " + state.shown + " of " + data.total + (state.cursor ? "" : " (all results)");
          } else {
            // Web and combined searches have no total: providers return a window, not a count.
            status.textContent = state.shown === 0 ? "No results." : "Showing " + state.shown + " results" + (state.cursor ? "" : " (no more)");
          }
          if (failed.length) status.textContent += " · " + failed.join("; ");
          var notes = [];
          if (data.coverage && data.coverage.note) notes.push(data.coverage.note);
          if (data.notice) notes.push(data.notice);
          note.textContent = notes.join(" ");
          if (typeof options.onResults === "function") options.onResults(data);
        })
        .catch(function (e) {
          if (e && e.name === "AbortError") return;
          status.className = "aps-status aps-error";
          status.textContent = "Search failed: " + (e && e.message ? e.message : "network error");
          if (e && e.code === "search.CURSOR_STALE") {
            state.cursor = null;
            more.hidden = true;
          }
        })
        .then(function () {
          if (state.controller === controller) setBusy(false);
        });
    }

    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      state.q = input.value.trim();
      state.cursor = null;
      run(false);
    });
    more.addEventListener("click", function () {
      run(true);
    });

    return {
      search: function (q) {
        input.value = q == null ? "" : String(q);
        state.q = input.value.trim();
        state.cursor = null;
        return run(false);
      },
      destroy: function () {
        if (state.controller) state.controller.abort();
        host.removeChild(rootEl);
      },
    };
  }

  root.AppPortSearch = { mount: mount, version: "0.1.0" };
})(typeof window !== "undefined" ? window : this);
