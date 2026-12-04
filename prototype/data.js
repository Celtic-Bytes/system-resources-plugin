/* Prototipo — datos de ejemplo (ficticios) para index.html y compact.html.
 * Todos los números son inventados con fines de diseño; la interfaz lo indica.
 */

// Escenarios disponibles en ambas pantallas (selector común).
window.FIXTURES = {
  // Dos GPU dedicadas con VRAM propia (sin memoria compartida mezclada).
  dedicated: {
    id: "dedicated",
    label: "GPU dedicada",
    cpuPercent: 42,
    ramUsedGiB: 18.4,
    ramTotalGiB: 32,
    unifiedMemory: false,
    gpus: [
      { id: "gpu-0", name: "RTX 4060 Ti", vramUsedGiB: 3.2, vramTotalGiB: 8, utilPercent: 61 },
      { id: "gpu-1", name: "RTX 3060", vramUsedGiB: 1.9, vramTotalGiB: 12, utilPercent: 80 }
    ]
  },
  // GPU integrada: un único pool de memoria del sistema. Nunca se inventa
  // un número de VRAM aparte; se reutiliza el valor de RAM.
  shared: {
    id: "shared",
    label: "Memoria compartida",
    cpuPercent: 37,
    ramUsedGiB: 12.6,
    ramTotalGiB: 32,
    unifiedMemory: true,
    gpus: [
      { id: "gpu-0", name: "GPU integrada (unificada)", vramUsedGiB: null, vramTotalGiB: null, utilPercent: 45, unified: true }
    ]
  },
  // Datos de GPU no disponibles: las lecturas de GPU no están disponibles
  // (p. ej. sin controlador). No afirma ausencia confirmada de GPU y no se
  // muestran como cero.
  nogpu: {
    id: "nogpu",
    label: "Datos de GPU no disponibles",
    cpuPercent: 18,
    ramUsedGiB: 9.1,
    ramTotalGiB: 32,
    unifiedMemory: false,
    gpus: []
  }
};

// Historial reciente (8 muestras) para la opción A3.
window.HISTORY = {
  dedicated: {
    cpu: [35, 38, 41, 39, 44, 43, 41, 42],
    ram: [17.8, 18.1, 18.3, 18.2, 18.5, 18.4, 18.6, 18.4],
    "gpu-0": [2.4, 2.8, 3.0, 3.1, 3.4, 3.3, 3.1, 3.2],
    "gpu-1": [1.7, 1.8, 1.8, 1.9, 2.0, 1.9, 1.8, 1.9]
  },
  shared: {
    cpu: [31, 34, 36, 35, 39, 38, 36, 37],
    ram: [12.1, 12.3, 12.4, 12.6, 12.8, 12.7, 12.5, 12.6]
  },
  nogpu: {
    cpu: [15, 16, 17, 16, 19, 18, 17, 18],
    ram: [8.9, 9.0, 9.1, 9.2, 9.1, 9.0, 9.1, 9.1]
  }
};

// Registro FIJO de elementos para los badges numerados de debug (debug.js).
// El número de cada badge es su posición en esta lista + 1; nunca depende
// del orden del DOM, así que insertar elementos no renumera nada.
window.DEBUG_ELEMENTS = [
  { id: "fixture-switch", label: "Selector de escenarios (grupo de botones)" },
  { id: "fixture-btn-dedicated", label: "Botón de escenario: GPU dedicada" },
  { id: "fixture-btn-shared", label: "Botón de escenario: memoria compartida" },
  { id: "fixture-btn-nogpu", label: "Botón de escenario: datos de GPU no disponibles" },
  { id: "nav-link-index", label: "Enlace de navegación: pantalla con barra lateral" },
  { id: "nav-link-compact", label: "Enlace de navegación: terminal compacta" },
  { id: "option-a1", label: "Tarjeta A1 (filas numéricas alineadas)" },
  { id: "option-a2", label: "Tarjeta A2 (barras segmentadas)" },
  { id: "option-a3", label: "Tarjeta A3 (glifos de historial + valores)" },
  { id: "option-a4", label: "Tarjeta A4 (resumen compacto + detalle por GPU)" },
  { id: "a1-toggle", label: "Encabezado ▼/▶ del bloque A1" },
  { id: "a2-toggle", label: "Encabezado ▼/▶ del bloque A2" },
  { id: "a3-toggle", label: "Encabezado ▼/▶ del bloque A3" },
  { id: "a4-toggle", label: "Encabezado ▼/▶ del bloque A4" },
  { id: "option-b1", label: "Tarjeta B1 (línea sobre el compositor)" },
  { id: "option-b2", label: "Tarjeta B2 (estado en el pie)" },
  { id: "b2-footer", label: "Pie de estado B2 (clic para ver u ocultar detalle)" },
  { id: "option-b3", label: "Tarjeta B3 (modal /system-resources)" },
  { id: "b3-open", label: "Botón para abrir el modal B3" },
  { id: "b3-modal", label: "Modal B3 (overlay)" },
  { id: "b3-close", label: "Botón × para cerrar el modal B3" },
  { id: "option-b4", label: "Tarjeta B4 (panel de sesión)" },
  { id: "b4-open", label: "Botón para abrir el panel de sesión B4" },
  { id: "b4-panel", label: "Panel de sesión B4 (overlay a pantalla completa)" },
  { id: "b4-close", label: "Botón ← para volver a la sesión (B4)" },
  { id: "b1-preview-toggle", label: "Interruptor «Simular espacio ocupado por otros plugins» (B1)" }
];
