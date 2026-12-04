# Prototipo · «Recursos del sistema» en OpenCode V2

Prototipo **descartable** (throwaway) de alto nivel para comparar dónde y cómo mostraría un plugin de *recursos del sistema* las métricas de CPU, RAM y VRAM en la TUI de OpenCode V2. Es una **maqueta estática** de HTML/CSS/JS puro: sin dependencias, sin build, sin backend.

> **Todos los números son datos de ejemplo, ficticios.** La interfaz lo indica en cada pantalla («datos de ejemplo · ficticios»).

## Cómo abrirlo

- **Directo**: abre `index.html` con doble clic (funciona por `file://`).
- **Por HTTP** (recomendado, desde la raíz del workspace):

  ```sh
  python3 -m http.server 8765 --bind 127.0.0.1 --directory prototype
  ```

  y luego abre <http://127.0.0.1:8765/> en el navegador.

## Pantallas

| Pantalla | Archivos | Contenido |
|---|---|---|
| **Con barra lateral (A1–A4)** | `index.html` | Terminal ancha con barra lateral a la izquierda (MCP ya presente). 4 opciones **simultáneamente visibles** del widget de recursos dentro de la barra lateral. |
| **Terminal compacta (B1–B4)** | `compact.html` | Terminal estrecha **sin barra lateral**. 4 opciones **simultáneamente visibles** para mostrar recursos sin panel lateral permanente. |

Las dos pantallas se enlazan entre sí mediante enlaces reales de navegación (arriba) y pie de página, con estado activo sobre la pantalla actual.

### Opciones con barra lateral (A)

| ID | Opción | Descripción |
|---|---|---|
| A1 | Filas numéricas alineadas | Parejas `etiqueta … valor` estilo nativo de la barra lateral (como el widget MCP de `mcp.tsx`), sin barras. |
| A2 | Barras segmentadas | Porcentaje **coloreado** + barra segmentada de CPU y RAM (la cantidad de RAM se muestra si cabe). Cada GPU ocupa como máximo 3 líneas: 1) «GPU 0 RTX 4060 Ti» (índice y nombre en la misma línea; el índice nunca se oculta; el nombre admite elipsis solo con nombres largos o tarjeta muy estrecha), 2) «3.2–8.0 GiB» (VRAM dedicada usado–total) a la izquierda y «61 %» (utilización del procesador GPU, coloreada) a la derecha (si falta uno, se omite su span y el valor restante queda en su lado), 3) una barra compacta de **media altura** (mitad de la altura de línea; mismas celdas, relleno y colores) que se rellena con la **actividad** del procesador GPU, **no** con la VRAM. Campos ausentes: omitidos (sin marcadores de posición ni ceros inventados; un 0 numérico es válido). GPU solo con utilización (unificada): se muestra la utilización y sin cifra de VRAM. GPU solo con cifras de memoria: cifras sin actividad ni barra. GPU sin nada: bloque omitido. CPU/RAM sin métricas válidas: omitidos. |
| A3 | Historial reciente + valores | Valor actual en la primera línea y glifos compactos (`▁▂▃…▇█`) de las últimas 8 muestras debajo, visualmente distintos de las barras. |
| A4 | Resumen compacto + detalle por GPU | Una línea de resumen; debajo, detalle por GPU con barra pequeña de 10 segmentos (relleno calculado sobre 10). Con el escenario «GPU dedicada» (RTX 4060 Ti 8 GiB y RTX 3060 12 GiB) se ven las 2 GPU por separado, **sin mezclar memoria compartida**. |

En cada marco de terminal, el encabezado **«▼ Recursos del sistema»** empieza **expandido**. Clic en el título en negrita o en la flecha ▼ lo contrae a ▶ y oculta el detalle (solo su bloque; también funciona Enter/Espacio, vía `details`/`summary` nativos).

### Opciones sin barra lateral (B)

Ninguna de B1–B4 muestra un **panel lateral permanente**.

| ID | Opción | Descripción |
|---|---|---|
| B1 | Línea sobre el compositor | Una sola línea de **tokens atómicos** siempre visible sobre el compositor: `CPU 42%` `RAM 58%` `GPU 0 61%` `GPU 1 80%` (la RAM usa el redondeo real de usado/total). Sin iconos, separadores, nombres, unidades, barras ni padding extra. Cada token es indivisible; la línea tiene la altura exacta de una fila con overflow oculto: si falta espacio se descarta el **token final completo** (CPU y RAM van primero; los GPU, al final), nunca a mitad de token. El interruptor «Simular espacio ocupado por otros plugins» (fuera de la terminal, `#b1-preview-toggle`) reserva el ancho restante para un elemento neutro simulado de otro plugin y muestra el recorte por tokens completos sin aumentar la altura. |
| B2 | Estado en el pie | Fila de estado en el pie; **clic** para ver/ocultar el detalle (`aria-expanded`, `Esc` lo cierra). |
| B3 | Modal `/system-resources` | Comando simulado: clic en la línea del compositor o en el botón abre un **modal en vivo** (actualización simulada cada 1,5 s) con el detalle completo (barras + actividad). Cierre: `×`, «Cerrar», clic en el fondo o `Esc` (devuelve el foco al botón). |
| B4 | Panel de sesión | Se abre **explícitamente** con «Panel de sesión ▣» y ocupa toda la terminal (**pantalla completa simulada** a ancho estrecho, como `session.panel`). Cierre/vuelta: `←` «Volver a la sesión», `×` o `Esc`. |

## Interacciones

- **Selector de escenarios (común, en ambas pantallas)**: tres botones — *GPU dedicada*, *Memoria compartida*, *Datos de GPU no disponibles* — que actualizan todas las opciones a la vez.
  - *GPU dedicada*: 2 GPU con VRAM propia (3.2/8.0 y 1.9/12.0 GiB); multi-GPU sin memoria compartida. La VRAM se etiqueta como **«dedicada»**.
  - *Memoria compartida*: GPU integrada con **un único pool de memoria del sistema** (se muestra «memoria unificada» / «RAM unificada», **nunca** un número de VRAM inventado).
  - *Datos de GPU no disponibles*: las lecturas de GPU se muestran como **«datos no disponibles»** en todas las opciones (incluidas B1/B2 y A4). Representa lecturas **no disponibles** (p. ej., sin controlador), **no** una ausencia confirmada de GPU y **no** valores en cero.
- **Etiquetas sin ambigüedad**: la utilización del procesador GPU se muestra como **«actividad N %»** en las opciones de detalle (A2 modal/B3, A4) y como número suelto «N %» en la segunda línea del bloque GPU de A2 y en los tokens de B1; nunca se inventa un valor numérico cuando la lectura falta. La barra del bloque GPU de A2 se rellena con esa **actividad del procesador**, no con la VRAM.
- **Bins de color** (sobre el entero redondeado mostrado, incluidos los límites): **0–49 verde**, **50–79 naranja**, **80–100 rojo**. Se aplican a los números de B1 y a los porcentajes de A2 (las barras usan el mismo color de severidad).
- **Encabezados ▼/▶ (A1–A4)**: cada uno solo afecta a su propio bloque.
- **B1**: el interruptor «Simular espacio ocupado por otros plugins» (`#b1-preview-toggle`) es independiente: solo limita el ancho de la línea B1, oculta tokens GPU **completos** desde el final y no cambia la altura del widget ni afecta a ninguna otra opción.
- **B2**: clic en el pie alterna el detalle; `Esc` lo cierra.
- **B3**: abre con clic (comando simulado o botón); `Esc`, `×`, «Cerrar» o clic fuera lo cierran y devuelven el foco.
- **B4**: abre con el botón; `Esc`, `←` o «Volver a la sesión» cierran y devuelven el foco al botón.
- **Responsive**: las rejillas se reenvuelven (`auto-fit` + `minmax`) para que no haya recortes a anchos de navegador estrechos; los valores largos se envuelven.

## Modo debug (badges numerados)

Dos formas de activarlo:

1. Añadir `?debug=1` a la URL, p. ej. <http://127.0.0.1:8765/index.html?debug=1>
2. Pulsar el botón **«?»** semitransparente de la esquina inferior derecha (lo alterna).

Los números provienen de una lista fija `window.DEBUG_ELEMENTS` en `data.js` (número = posición + 1, **nunca** por orden del DOM).

### Mapa de números (id → número)

| # | id | Elemento |
|---|---|---|
| 1 | `fixture-switch` | Grupo del selector de escenarios |
| 2 | `fixture-btn-dedicated` | Botón de escenario «GPU dedicada» |
| 3 | `fixture-btn-shared` | Botón de escenario «Memoria compartida» |
| 4 | `fixture-btn-nogpu` | Botón de escenario «Datos de GPU no disponibles» |
| 5 | `nav-link-index` | Enlace a la pantalla con barra lateral |
| 6 | `nav-link-compact` | Enlace a la terminal compacta |
| 7 | `option-a1` | Tarjeta A1 (solo `index.html`) |
| 8 | `option-a2` | Tarjeta A2 (solo `index.html`) |
| 9 | `option-a3` | Tarjeta A3 (solo `index.html`) |
| 10 | `option-a4` | Tarjeta A4 (solo `index.html`) |
| 11 | `a1-toggle` | Encabezado ▼/▶ de A1 |
| 12 | `a2-toggle` | Encabezado ▼/▶ de A2 |
| 13 | `a3-toggle` | Encabezado ▼/▶ de A3 |
| 14 | `a4-toggle` | Encabezado ▼/▶ de A4 |
| 15 | `option-b1` | Tarjeta B1 (solo `compact.html`) |
| 16 | `option-b2` | Tarjeta B2 (solo `compact.html`) |
| 17 | `b2-footer` | Pie de estado B2 |
| 18 | `option-b3` | Tarjeta B3 (solo `compact.html`) |
| 19 | `b3-open` | Botón para abrir el modal B3 |
| 20 | `b3-modal` | Modal B3 (overlay) |
| 21 | `b3-close` | Botón × del modal B3 |
| 22 | `option-b4` | Tarjeta B4 (solo `compact.html`) |
| 23 | `b4-open` | Botón para abrir el panel B4 |
| 24 | `b4-panel` | Panel de sesión B4 (overlay) |
| 25 | `b4-close` | Botón ← «Volver a la sesión» B4 |
| 26 | `b1-preview-toggle` | Interruptor «Simular espacio ocupado por otros plugins» (B1) |

Cada pantalla muestra únicamente los badges de los elementos que existen en ella.

## Archivos

```text
prototype/
├── README.md       # este archivo
├── index.html      # pantalla A1–A4 (con barra lateral)
├── compact.html    # pantalla B1–B4 (terminal compacta)
├── styles.css      # estilos compartidos
├── data.js         # escenarios (fixtures), historial y registro de debug
├── app.js          # comportamiento compartido (render, escenarios, B2/B3/B4, Esc)
└── debug.js        # badges numerados opcionales (?debug=1 / botón «?»)
```

## Limites honestos

Al ser estático, **no** demuestra: datos reales, refresco real de métricas, el comportamiento real del plugin (persistencia de estado, montaje en la TUI real) ni la integración con el SDK. El modal B3 «en vivo» es una simulación por temporizador con valores aleatorios alrededor del fixture.
