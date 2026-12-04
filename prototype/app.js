/* Prototipo — comportamiento compartido de index.html y compact.html.
 * Todo el contenido de los widgets se genera desde window.FIXTURES (data.js).
 * Los números son datos de ejemplo, ficticios. Solo demo de diseño.
 */
(function () {
  "use strict";

  var BLOCKS = "▁▂▃▄▅▆▇█";
  var SEGMENTS = 20;

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function fmtGiB(n) { return n == null ? "—" : n.toFixed(1); }

  function fixture(id) {
    return window.FIXTURES[id] || window.FIXTURES.dedicated;
  }

  function totalVram(fx) {
    var known = fx.gpus.filter(function (g) { return g.vramTotalGiB != null; });
    if (!known.length) return null;
    var used = 0, total = 0;
    known.forEach(function (g) { used += g.vramUsedGiB; total += g.vramTotalGiB; });
    return { used: used, total: total };
  }

  // Barra de `size` segmentos; el relleno se calcula sobre ese tamaño real
  // (p. ej. 40 % con size 10 → 4/10 celdas). A2 usa el valor por defecto 20.
  function segBar(pct, size) {
    size = size || SEGMENTS;
    var clamped = Math.max(0, Math.min(100, pct));
    var fill = Math.round((clamped / 100) * size);
    var s = "";
    for (var i = 0; i < size; i++) s += i < fill ? "█" : "░";
    return s;
  }

  function glyphs(values, max) {
    var out = "";
    for (var i = 0; i < values.length; i++) {
      var t = max > 0 ? Math.max(0, Math.min(1, values[i] / max)) : 0;
      out += BLOCKS[Math.round(t * (BLOCKS.length - 1))];
    }
    return out;
  }

  // Historial derivado de utilización para GPU unificada (datos de ejemplo).
  function gpuUtilHist(gpu) {
    var u = gpu.utilPercent || 0;
    var deltas = [-7, -4, -1, 2, 5, 3, 0, -2];
    return deltas.map(function (d) { return Math.max(0, Math.min(100, u + d)); });
  }

  // Métrica de dos líneas: fila 1 = etiqueta + valor; fila 2 = barra o glifos
  // a ancho completo (envuelven si hace falta, sin scroll horizontal).
  function metric2(k, v, second, extra, dim) {
    var html = '<div class="barrow2"><span class="k' + (dim ? " dim" : "") + '">' + k +
      '</span><span class="v' + (dim ? " dim" : "") + '">' + v + "</span>";
    if (second) html += second;
    if (extra) html += '<span class="extra">' + extra + "</span>";
    return html + "</div>";
  }
  function barSpan(pct, size) {
    return '<span class="bar">' + segBar(pct, size) + "</span>";
  }
  function glyphSpan(values, max) {
    return '<span class="glyphs">' + glyphs(values, max) + "</span>";
  }

  /* --- A1: filas numéricas alineadas --- */
  function row2(k, v, dim) {
    return '<div class="row2"><span class="row2-k">' + k + '</span><span class="row2-v' + (dim ? " dim" : "") + '">' + v + "</span></div>";
  }
  function a1(fx) {
    var out = row2("CPU", fx.cpuPercent + "%");
    out += row2("RAM", fmtGiB(fx.ramUsedGiB) + "/" + fmtGiB(fx.ramTotalGiB) + " GiB");
    if (fx.unifiedMemory) {
      out += row2("GPU", "memoria unificada con RAM", true);
    } else if (!fx.gpus.length) {
      out += row2("GPU", "datos no disponibles", true);
    } else {
      fx.gpus.forEach(function (g, i) {
        out += row2("GPU " + i, "VRAM dedicada " + fmtGiB(g.vramUsedGiB) + "/" + fmtGiB(g.vramTotalGiB) + " GiB");
      });
    }
    return out;
  }

  // Redondeo del % de usado/total a un dígito antes del entero final, para
  // evitar artefactos de coma flotante (p. ej. 18.4/32 = 57,5 % → 58, no 57).
  function pctRound(used, total) {
    return Math.round(parseFloat(((used / total) * 100).toFixed(1)));
  }

  // Clases de color por bins sobre el entero redondeado mostrado:
  // 0–49 verde, 50–79 naranja, 80–100 rojo (incluidos los límites).
  function binClass(p) {
    var r = Math.round(p);
    if (r >= 80) return "c-crit";
    if (r >= 50) return "c-warn";
    return "c-ok";
  }

  /* --- A2 (barra lateral, diseño nuevo): porcentaje coloreado + barra.
   * Cada GPU ocupa como máximo 3 líneas:
   *   1) «GPU 0 RTX 4060 Ti» (índice + nombre en la misma línea; el índice
   *      nunca se oculta; el nombre admite elipsis solo con nombres largos)
   *   2) izquierda «3.2–8.0 GiB» (VRAM dedicada usado–total) y a la derecha
   *      «61 %» (utilización del procesador GPU, coloreada); si falta uno,
   *      se omite su span y el valor restante queda en su lado
   *   3) una barra segmentada compacta de media altura que se rellena con la
   *      ACTIVIDAD del procesador GPU (no con la VRAM; ver README).
   * Los campos ausentes se omiten (sin marcadores de posición ni ceros
   * inventados); un 0 numérico válido se muestra. Si la GPU solo tiene
   * utilización (memoria unificada) se muestra la utilización sin cifra de
   * VRAM; si solo tiene cifras de memoria, se muestran sin actividad ni
   * barra; si no tiene nada, se omite el bloque. CPU/RAM se omiten si no
   * hay métricas válidas. El modal B3 conserva el markup anterior (a2). --- */
  // Barra de A2 (barra lateral): caja de una línea a media altura (0.775em)
  // con el texto a tipografía original escalado a la mitad (scaleY), sin
  // recortar segmentos ni cambiar celdas, relleno ni colores.
  function a2sBar(pct) {
    return '<span class="a2s-bar ' + binClass(pct) + '"><span class="a2s-bar-in">' + segBar(pct) + "</span></span>";
  }

  function a2side(fx) {
    var out = '<div class="a2s">';
    if (fx.cpuPercent != null) {
      out += '<div class="a2s-metric"><div class="a2s-top"><span class="a2s-k">CPU</span>' +
        '<span class="a2s-pct ' + binClass(fx.cpuPercent) + '">' + fx.cpuPercent + ' %</span></div>' +
        a2sBar(fx.cpuPercent) + "</div>";
    }
    if (fx.ramUsedGiB != null && fx.ramTotalGiB != null && fx.ramTotalGiB > 0) {
      var rp = (fx.ramUsedGiB / fx.ramTotalGiB) * 100;
      var rpInt = pctRound(fx.ramUsedGiB, fx.ramTotalGiB);
      out += '<div class="a2s-metric"><div class="a2s-top"><span class="a2s-k">RAM</span>' +
        '<span class="a2s-amt">' + fmtGiB(fx.ramUsedGiB) + "/" + fmtGiB(fx.ramTotalGiB) + " GiB</span>" +
        '<span class="a2s-pct ' + binClass(rpInt) + '">' + rpInt + ' %</span></div>' +
        a2sBar(rp) + "</div>";
    }
    fx.gpus.forEach(function (g, i) {
      var hasUtil = g.utilPercent != null;
      var hasVram = g.vramTotalGiB != null && g.vramUsedGiB != null;
      if (!hasUtil && !hasVram) return; // sin métricas válidas: se omite el bloque
      out += '<div class="a2s-gpu">';
      out += '<div class="a2s-name"><span class="a2s-idx">GPU ' + i + "</span>" +
        (g.name ? '<span class="a2s-nm" title="' + g.name + '">' + g.name + "</span>" : "") + "</div>";
      // VRAM a la izquierda; % del procesador a la derecha
      // (margin-inline-start:auto). Si falta uno, se omite su span y el
      // valor restante queda en su lado.
      out += '<div class="a2s-vals">' +
        (hasVram ? '<span class="a2s-vram">' + fmtGiB(g.vramUsedGiB) + "–" + fmtGiB(g.vramTotalGiB) + " GiB</span>" : "") +
        (hasUtil ? '<span class="a2s-util ' + binClass(g.utilPercent) + '" style="margin-inline-start:auto">' + g.utilPercent + " %</span>" : "") +
        "</div>";
      if (hasUtil) {
        out += a2sBar(g.utilPercent);
      }
      out += "</div>";
    });
    out += "</div>";
    return out;
  }

  /* --- A2 (markup anterior, lo conserva el modal B3) --- */
  function a2(fx) {
    var out = metric2("CPU", fx.cpuPercent + "%", barSpan(fx.cpuPercent));
    out += metric2("RAM", fmtGiB(fx.ramUsedGiB) + "/" + fmtGiB(fx.ramTotalGiB) + " GiB",
      barSpan((fx.ramUsedGiB / fx.ramTotalGiB) * 100));
    if (fx.unifiedMemory) {
      var u = fx.gpus[0] || { utilPercent: 0 };
      out += metric2("GPU int.", "RAM unificada", barSpan(u.utilPercent || 0),
        "actividad " + (u.utilPercent != null ? u.utilPercent + " %" : "—"));
    } else if (!fx.gpus.length) {
      out += metric2("GPU", "datos no disponibles", null, null, true);
    } else {
      fx.gpus.forEach(function (g, i) {
        var pct = g.vramTotalGiB ? (g.vramUsedGiB / g.vramTotalGiB) * 100 : 0;
        out += metric2("GPU " + i, "VRAM dedicada " + fmtGiB(g.vramUsedGiB) + "/" + fmtGiB(g.vramTotalGiB) + " GiB",
          barSpan(pct), "actividad " + g.utilPercent + " %");
      });
    }
    return out;
  }

  /* --- A3: glifos de historial reciente + valor actual --- */
  function a3(fx) {
    var h = window.HISTORY[fx.id] || {};
    var out = metric2("CPU", fx.cpuPercent + "%", glyphSpan(h.cpu || [], 100));
    out += metric2("RAM", fmtGiB(fx.ramUsedGiB) + "/" + fmtGiB(fx.ramTotalGiB) + " GiB",
      glyphSpan(h.ram || [], fx.ramTotalGiB));
    if (fx.unifiedMemory) {
      var u = fx.gpus[0] || { utilPercent: 0 };
      out += metric2("GPU int.", "RAM unificada", glyphSpan(gpuUtilHist(u), 100),
        "actividad " + (u.utilPercent != null ? u.utilPercent + " %" : "—"));
    } else if (!fx.gpus.length) {
      out += row2("GPU", "datos no disponibles", true);
    } else {
      fx.gpus.forEach(function (g, i) {
        out += metric2("GPU " + i, "VRAM dedicada " + fmtGiB(g.vramUsedGiB) + "/" + fmtGiB(g.vramTotalGiB) + " GiB",
          glyphSpan(h[g.id] || [], g.vramTotalGiB || 1));
      });
    }
    return out;
  }

  /* --- A4: resumen compacto + detalle por GPU (barra pequeña de 10 celdas) --- */
  function a4(fx) {
    var t = totalVram(fx);
    var overview = "CPU " + fx.cpuPercent + "% · RAM " + fmtGiB(fx.ramUsedGiB) + "/" + fmtGiB(fx.ramTotalGiB) + " GiB";
    if (t) overview += " · VRAM dedicada " + fmtGiB(t.used) + "/" + fmtGiB(t.total) + " GiB";
    if (fx.unifiedMemory) overview += " · GPU integrada (RAM unificada)";
    if (!t && !fx.unifiedMemory) overview += " · GPU: datos no disponibles";
    var out = '<div class="a4-overview">' + overview + "</div>";
    out += '<div class="a4-sep"></div>';
    if (fx.unifiedMemory) {
      var u = fx.gpus[0] || {};
      out += '<div class="a4-gpu">GPU integrada</div>';
      out += metric2("memoria", fmtGiB(fx.ramUsedGiB) + "/" + fmtGiB(fx.ramTotalGiB) + " GiB (RAM del sistema)", null,
        "actividad " + (u.utilPercent != null ? u.utilPercent + " %" : "—"));
    } else if (!fx.gpus.length) {
      out += '<div class="a4-gpu dim">Datos de GPU no disponibles</div>';
    } else {
      fx.gpus.forEach(function (g, i) {
        var pct = g.vramTotalGiB ? (g.vramUsedGiB / g.vramTotalGiB) * 100 : 0;
        out += '<div class="a4-gpu">GPU ' + i + " · " + g.name + "</div>";
        out += metric2("VRAM", fmtGiB(g.vramUsedGiB) + "/" + fmtGiB(g.vramTotalGiB) + " GiB",
          barSpan(pct, 10), "actividad " + g.utilPercent + " %");
      });
    }
    return out;
  }

  /* --- B1: tokens atómicos en una sola línea (CPU, RAM, GPU por índice).
   * Sin iconos, separadores, nombres, unidades ni barras. Cada token es
   * indivisible; la línea tiene la altura exacta de una fila con overflow
   * oculto, así que si no hay sitio se descarta el token final COMPLETO
   * (se envuelve a una segunda línea invisible), nunca a mitad de token.
   * CPU y RAM van primero; los tokens GPU, al final. --- */
  function b1Tokens(fx) {
    function tok(label, p) {
      return '<span class="b1-tok">' + label + " <span class=\"" + binClass(p) + "\">" + Math.round(p) + "%</span></span>";
    }
    var out = "";
    if (fx.cpuPercent != null) out += tok("CPU", fx.cpuPercent);
    if (fx.ramUsedGiB != null && fx.ramTotalGiB != null && fx.ramTotalGiB > 0) {
      out += tok("RAM", pctRound(fx.ramUsedGiB, fx.ramTotalGiB));
    }
    fx.gpus.forEach(function (g, i) {
      if (g.utilPercent != null) out += tok("GPU " + i, g.utilPercent);
    });
    return out;
  }

  /* --- B2: pie de estado --- */
  function summaryText(fx) {
    var s = "CPU " + fx.cpuPercent + "% · RAM " + fmtGiB(fx.ramUsedGiB) + "/" + fmtGiB(fx.ramTotalGiB) + " GiB";
    var t = totalVram(fx);
    if (t) s += " · VRAM dedicada " + fmtGiB(t.used) + "/" + fmtGiB(t.total) + " GiB (" + fx.gpus.length + " GPU)";
    else if (fx.unifiedMemory) s += " · GPU integrada (RAM unificada)";
    else s += " · GPU: datos no disponibles";
    return s;
  }

  function b2Details(fx) { return a1(fx); }

  /* --- B3: modal en vivo / B4: panel de sesión --- */
  function b3Body(fx, live) {
    var out = '<div class="m-fixture">Escenario: ' + fx.label + (live ? " · en vivo" : "") + "</div>";
    out += a2(fx);
    out += '<div class="m-note">Datos de ejemplo (ficticios)</div>';
    return out;
  }
  function b4Body(fx) {
    var out = '<div class="m-fixture">Escenario: ' + fx.label + "</div>";
    out += a4(fx);
    out += '<div class="m-note">Datos de ejemplo (ficticios)</div>';
    return out;
  }

  /* --- Simulación "en vivo" del modal B3 --- */
  function jitter(fx) {
    function j(v, d, min, max) { return Math.max(min, Math.min(max, v + (Math.random() * 2 - 1) * d)); }
    var copy = JSON.parse(JSON.stringify(fx));
    copy.cpuPercent = Math.round(j(copy.cpuPercent, 4, 3, 97));
    copy.ramUsedGiB = Math.round(j(copy.ramUsedGiB, 0.4, 2, copy.ramTotalGiB - 1) * 10) / 10;
    copy.gpus = copy.gpus.map(function (g) {
      if (g.vramTotalGiB != null) {
        g.vramUsedGiB = Math.round(j(g.vramUsedGiB, 0.25, 0.3, g.vramTotalGiB - 0.2) * 10) / 10;
      }
      g.utilPercent = Math.round(j(g.utilPercent || 0, 5, 2, 99));
      return g;
    });
    return copy;
  }

  /* --- Estado y render --- */
  var state = { fixture: "dedicated", b2open: false, b3open: false, b4open: false, liveTimer: null, liveFx: null };

  function renderAll() {
    var fx = fixture(state.fixture);
    $all('[data-widget="a1"]').forEach(function (el) { el.innerHTML = a1(fx); });
    // data-widget="a2" usa el renderizador de barra lateral nuevo; el modal
    // B3 sigue usando el markup anterior (a2) dentro de b3Body.
    $all('[data-widget="a2"]').forEach(function (el) { el.innerHTML = a2side(fx); });
    $all('[data-widget="a3"]').forEach(function (el) { el.innerHTML = a3(fx); });
    $all('[data-widget="a4"]').forEach(function (el) { el.innerHTML = a4(fx); });
    $all('[data-widget="b1"]').forEach(function (el) { el.innerHTML = b1Tokens(fx); });
    var f2t = $('[data-widget="b2-footer-text"]');
    if (f2t) f2t.textContent = summaryText(fx) + (state.b2open ? "  ▾" : "  ▸");
    var f2 = $("#b2-footer");
    if (f2) f2.setAttribute("aria-expanded", state.b2open ? "true" : "false");
    var d2 = $("#b2-details");
    if (d2) {
      d2.hidden = !state.b2open;
      if (state.b2open) d2.innerHTML = b2Details(fx);
    }
    var m3 = $('[data-widget="b3-modal-body"]');
    if (m3) m3.innerHTML = b3Body(state.b3open ? (state.liveFx || fx) : fx, state.b3open);
    var p4 = $('[data-widget="b4-panel-body"]');
    if (p4) p4.innerHTML = b4Body(fx);
  }

  function initFixtures() {
    var btns = $all(".fixture-btn");
    btns.forEach(function (b) {
      b.addEventListener("click", function () {
        state.fixture = b.getAttribute("data-fixture");
        btns.forEach(function (x) {
          var active = x === b;
          x.classList.toggle("is-active", active);
          x.setAttribute("aria-pressed", active ? "true" : "false");
        });
        if (state.b3open) state.liveFx = jitter(fixture(state.fixture));
        renderAll();
      });
    });
  }

  function initB2() {
    var f = $("#b2-footer");
    if (!f) return;
    f.addEventListener("click", function () {
      state.b2open = !state.b2open;
      renderAll();
    });
  }

  // Vista previa B1: limita el ancho libre de la línea de tokens y reserva
  // el ancho restante para un elemento neutro simulado de otro plugin
  // (no forma parte del texto de B1). No afecta a ningún otro widget.
  function initB1Toggle() {
    var t = $("#b1-preview-toggle");
    if (!t) return;
    var mock = $(".b1-mock");
    t.addEventListener("click", function () {
      var on = t.getAttribute("aria-pressed") !== "true";
      t.setAttribute("aria-pressed", on ? "true" : "false");
      if (mock) mock.hidden = !on;
    });
  }

  function startLive() {
    stopLive();
    state.liveTimer = setInterval(function () {
      if (!state.b3open) return;
      state.liveFx = jitter(state.liveFx || fixture(state.fixture));
      var m3 = $('[data-widget="b3-modal-body"]');
      if (m3) m3.innerHTML = b3Body(state.liveFx, true);
    }, 1500);
  }
  function stopLive() {
    if (state.liveTimer) { clearInterval(state.liveTimer); state.liveTimer = null; }
  }

  function openB3() {
    state.b3open = true;
    state.liveFx = jitter(fixture(state.fixture));
    var m = $("#b3-modal");
    if (m) m.hidden = false;
    startLive();
    renderAll();
    var c = $("#b3-close");
    if (c) c.focus();
  }
  function closeB3(returnFocus) {
    if (!state.b3open) return;
    state.b3open = false;
    stopLive();
    var m = $("#b3-modal");
    if (m) m.hidden = true;
    renderAll();
    if (returnFocus) { var o = $("#b3-open"); if (o) o.focus(); }
  }
  function initB3() {
    var o = $("#b3-open");
    if (o) o.addEventListener("click", openB3);
    $all("[data-open-b3]").forEach(function (el) { el.addEventListener("click", openB3); });
    var c = $("#b3-close");
    if (c) c.addEventListener("click", function () { closeB3(true); });
    $all("[data-close-b3]").forEach(function (el) {
      el.addEventListener("click", function () { closeB3(true); });
    });
  }

  function openB4() {
    state.b4open = true;
    var p = $("#b4-panel");
    if (p) p.hidden = false;
    renderAll();
    var c = $("#b4-close");
    if (c) c.focus();
  }
  function closeB4() {
    if (!state.b4open) return;
    state.b4open = false;
    var p = $("#b4-panel");
    if (p) p.hidden = true;
    renderAll();
    var o = $("#b4-open");
    if (o) o.focus();
  }
  function initB4() {
    var o = $("#b4-open");
    if (o) o.addEventListener("click", openB4);
    var c = $("#b4-close");
    if (c) c.addEventListener("click", closeB4);
    $all("[data-close-b4]").forEach(function (el) { el.addEventListener("click", closeB4); });
  }

  // Escape cierra lo que esté abierto (prioridad: B3, luego B4, luego B2).
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    if (state.b3open) closeB3(true);
    else if (state.b4open) closeB4();
    else if (state.b2open) { state.b2open = false; renderAll(); }
  });

  function init() {
    initFixtures();
    initB1Toggle();
    initB2();
    initB3();
    initB4();
    renderAll();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
