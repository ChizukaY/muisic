// Barre de titre Mewzic, injectée dans la page (la fenêtre n'a pas de bordure Windows)
(function () {
  if (window.__muisicTitlebar) return;
  window.__muisicTitlebar = true;
  var H = 36;

  function win() {
    return window.__TAURI__ && window.__TAURI__.window.getCurrentWindow();
  }

  function build() {
    if (document.getElementById("muisic-titlebar")) return;
    var style = document.createElement("style");
    style.textContent =
      "#muisic-titlebar{position:fixed;top:0;left:0;right:0;height:" + H + "px;z-index:2147483647;display:flex;align-items:center;" +
      "background:rgba(15,15,20,.92);backdrop-filter:blur(12px);border-bottom:1px solid #22222c;user-select:none;-webkit-user-select:none;" +
      "font:600 13px system-ui,'Segoe UI',sans-serif;color:#f2f2f5}" +
      "#muisic-titlebar .mt-drag{flex:1;height:100%;display:flex;align-items:center;gap:8px;padding-left:12px}" +
      "#muisic-titlebar .mt-dot{width:16px;height:16px;border-radius:5px;background:linear-gradient(135deg,#ff5c8a,#b23cff);display:grid;place-items:center;font-size:10px;color:#fff}" +
      "#muisic-titlebar button{width:46px;height:100%;border:0;background:none;color:#8b8b99;font:400 15px 'Segoe UI Symbol',system-ui;cursor:default;display:grid;place-items:center}" +
      "#muisic-titlebar button:hover{background:#2a2a35;color:#fff}" +
      "#muisic-titlebar button.mt-close:hover{background:#e81123;color:#fff}" +
      "html{padding-top:" + H + "px!important;box-sizing:border-box}" +
      ".sheet-backdrop{top:" + H + "px!important}";
    document.head.appendChild(style);

    var bar = document.createElement("div");
    bar.id = "muisic-titlebar";
    bar.innerHTML =
      '<div class="mt-drag" data-tauri-drag-region><span class="mt-dot" data-tauri-drag-region>♪</span><span data-tauri-drag-region>Mewzic</span></div>' +
      '<button class="mt-min" title="Réduire">&#xE921;</button>' +
      '<button class="mt-max" title="Agrandir">&#xE922;</button>' +
      '<button class="mt-close" title="Fermer (Mewzic continue en arrière-plan)">&#xE8BB;</button>';
    document.body.appendChild(bar);

    // Les icônes Segoe MDL2 existent sur Windows 10/11 ; sinon on garde des caractères simples
    var mdl = document.fonts && document.fonts.check && document.fonts.check("12px 'Segoe MDL2 Assets'");
    bar.querySelectorAll("button").forEach(function (b) {
      b.style.fontFamily = mdl ? "'Segoe MDL2 Assets'" : "system-ui";
      if (!mdl) b.textContent = b.classList.contains("mt-min") ? "–" : b.classList.contains("mt-max") ? "□" : "✕";
      b.style.fontSize = mdl ? "10px" : "15px";
    });

    bar.querySelector(".mt-min").addEventListener("click", function () { var w = win(); w && w.minimize(); });
    bar.querySelector(".mt-max").addEventListener("click", function () { var w = win(); w && w.toggleMaximize(); });
    bar.querySelector(".mt-close").addEventListener("click", function () { var w = win(); w && w.close(); });
    bar.querySelector(".mt-drag").addEventListener("dblclick", function () { var w = win(); w && w.toggleMaximize(); });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build);
  else build();
})();
