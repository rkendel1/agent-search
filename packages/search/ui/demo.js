// Demo page wiring. The key is held in memory only: never stored, never put in a URL.
(function () {
  "use strict";
  var widget = null;
  document.getElementById("key-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var key = document.getElementById("key").value.trim();
    if (!key) return;
    if (widget) widget.destroy();
    var mode = document.getElementById("mode").value;
    widget = window.AppPortSearch.mount("#search", mode === "capabilities" ? { baseUrl: window.location.origin, apiKey: key, mode: "capabilities", types: ["capability"] } : { baseUrl: window.location.origin, apiKey: key });
    document.getElementById("key").value = "";
  });
})();
