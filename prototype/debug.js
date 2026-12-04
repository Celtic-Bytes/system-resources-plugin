/* Prototipo — badges numerados de debug (opcional).
 *
 * Dos formas de activarlo:
 *   1. Añadir ?debug=1 a la URL.
 *   2. Pulsar el botón "?" semitransparente de la esquina inferior derecha.
 *
 * El número de cada badge = posición del elemento en window.DEBUG_ELEMENTS
 * (data.js) + 1. Nunca se calcula por orden del DOM, así que añadir o mover
 * elementos no renumera los ya referenciados.
 */
(function () {
  "use strict";

  var on = false;
  var badges = [];
  var toggle = null;

  function setOn(next) {
    on = next;
    if (on) {
      (window.DEBUG_ELEMENTS || []).forEach(function (item, i) {
        var el = document.getElementById(item.id);
        if (!el || el.querySelector(":scope > .dbg-badge")) return;
        if (window.getComputedStyle(el).position === "static") el.style.position = "relative";
        var s = document.createElement("span");
        s.className = "dbg-badge";
        s.textContent = String(i + 1);
        s.setAttribute("aria-hidden", "true");
        el.appendChild(s);
        badges.push(s);
      });
    } else {
      badges.forEach(function (s) { if (s.parentNode) s.parentNode.removeChild(s); });
      badges = [];
    }
    if (toggle) toggle.classList.toggle("is-on", on);
  }

  function init() {
    toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "debug-toggle";
    toggle.textContent = "?";
    toggle.setAttribute("aria-label", "Mostrar u ocultar los badges numerados de debug");
    toggle.addEventListener("click", function () { setOn(!on); });
    document.body.appendChild(toggle);

    var p = null;
    try { p = new URLSearchParams(window.location.search); } catch (e) { p = null; }
    if (p && p.get("debug") === "1") setOn(true);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
