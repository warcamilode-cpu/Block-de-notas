# CLAUDE.md — GESTOR DE NOTAS

> **Estado:** Aplicación completamente implementada y funcional.
> Este archivo documenta el estado real del código, no el diseño original.
> Usar como referencia única para continuar el desarrollo en nuevas conversaciones.

Aplicación web ligera de uso personal: bloc de notas multidisciplinar con 5 tipos de pestañas (pseudocódigo, diagramas Mermaid, código fuente con resaltado, notas Markdown, SQL), persistencia en JSON local, asistente Gemini y agente Claude con Tool Use.

---

## Stack real (implementado)

- **Backend:** FastAPI + Python 3.11+, `main.py` en la raíz del proyecto.
- **Frontend:** HTML5 + CSS3 (tema oscuro) + JS vanilla ES modules. Sin frameworks.
- **Editor:** CodeMirror 6 — **bundle local** `static/lib/codemirror-bundle.js` (676 KB, generado con esbuild). **NO usar CDN** — probado y descartado por inestabilidad.
- **Diagramas:** Mermaid.js — **archivo local** `static/lib/mermaid.min.js` cargado como `<script>` UMD en `<head>`. Expone `window.mermaid`.
- **Markdown:** renderer **propio** `md_render()` en `editor.js`. **NO usar marked.js** (tiene API rota en v9). El `marked.min.js` está en `static/lib/` pero no se usa activamente.
- **IA Gemini:** SDK `google-genai` (paquete `google-genai>=1.0.0`). **NO usar** el deprecated `google-generativeai`.
- **Agente Claude:** SDK `anthropic>=0.40.0` con Tool Use loop completo.
- **Puerto:** `8069` (cambiado de 8000 para evitar conflicto con otro servidor en la misma máquina).

---

## Estructura de carpetas real

```
Editor de notas/
├── CLAUDE.md               ← este archivo
├── .env                    ← NO subir a git
├── .gitignore
├── requirements.txt
├── main.py                 ← entrada FastAPI, todos los endpoints
├── bundle-entry.js         ← entrada de esbuild para regenerar el bundle CM6
├── static/
│   ├── index.html          ← SPA completa
│   ├── estilo.css          ← tema oscuro, variables CSS
│   ├── editor.js           ← toda la lógica frontend (~1300 líneas)
│   └── lib/
│       ├── codemirror-bundle.js  ← bundle local CM6 (NO tocar, regenerar con esbuild)
│       ├── mermaid.min.js        ← Mermaid UMD local
│       └── marked.min.js         ← marked (en lib pero no se usa activamente)
└── notas/                  ← creada automáticamente, NO subir a git
```

**`.gitignore` mínimo:**
```
.env
notas/
__pycache__/
*.pyc
.venv/
```

---

## Variables de entorno (`.env`)

```env
APP_USER=admin
APP_PASSWORD=admin123
GEMINI_API_KEY=AIzaSyDXuBIqbrJL_muxYDMSxSY29hZEsAQBX7A
GEMINI_MODEL=gemini-2.5-flash
TOKEN_EXPIRY_HOURS=24
ANTHROPIC_API_KEY=                    # completar para usar el Agente Claude
ANTHROPIC_MODEL=claude-sonnet-4-6
```

> **Crítico:** El backend usa `BASE_DIR = Path(__file__).parent` y `load_dotenv(BASE_DIR / '.env', override=True)` para leer el `.env` independientemente del directorio de trabajo desde donde se lanza uvicorn.

---

## Cómo correr

```bash
# Instalar dependencias
pip install -r requirements.txt

# Desarrollo (desde la carpeta del proyecto)
uvicorn main:app --reload --port 8069

# Producción
uvicorn main:app --host 0.0.0.0 --port 8069
```

Acceder en: `http://127.0.0.1:8069`

---

## Modelo de datos — Nota (JSON)

Cada nota es un archivo `.json` en `notas/`. Estructura completa:

```json
{
  "id": "uuid-v4",
  "titulo": "string",
  "area": "SoiTTech | U. Libre | Derecho | Python | Homelab | Personal | string libre",
  "tags": ["tag1", "tag2"],
  "creado": "2025-01-01T10:00:00",
  "modificado": "2025-01-01T12:00:00",
  "pestanas": [
    {
      "tipo": "pseudocodigo | diagrama | codigo | nota | sql",
      "lenguaje": "python | javascript | sql | null",
      "contenido": "string",
      "nombre": "Nombre personalizado de la pestaña (opcional)"
    }
  ],
  "historial": [
    {
      "timestamp": "2025-01-01T11:00:00",
      "snapshot": "contenido completo serializado"
    }
  ]
}
```

Todos los campos de `pestanas` son opcionales excepto `tipo`. El campo `nombre` permite renombrar pestañas (doble clic en la pestaña).

---

## Backend — `main.py`

### Patrón crítico de inicialización

```python
BASE_DIR = Path(__file__).parent
load_dotenv(BASE_DIR / '.env', override=True)
NOTAS_DIR = BASE_DIR / 'notas'
NOTAS_DIR.mkdir(exist_ok=True)
```

Todas las rutas de archivo usan `BASE_DIR`, nunca rutas relativas al CWD.

### Autenticación

- Tokens UUID almacenados en diccionario en memoria: `sesiones: dict[str, datetime]`
- `POST /auth/login` → verifica `APP_USER`/`APP_PASSWORD` del `.env`, devuelve `{"token": "uuid"}`
- `POST /auth/logout` → invalida el token
- Función `verificar_token(authorization: str = Header(...))` como dependencia FastAPI
- Expiración configurable con `TOKEN_EXPIRY_HOURS` (default 24h)

### Endpoints completos

| Método | Ruta | Descripción |
|--------|------|-------------|
| `POST` | `/auth/login` | Login, devuelve token |
| `POST` | `/auth/logout` | Logout, invalida token |
| `GET` | `/notas` | Lista notas. Query params: `q` (búsqueda full-text en título+contenido), `area`, `tag` |
| `GET` | `/notas/{id}` | Nota completa con historial |
| `POST` | `/notas` | Crear nota |
| `PUT` | `/notas/{id}` | Actualizar nota (agrega snapshot al historial, límite 20) |
| `DELETE` | `/notas/{id}` | Eliminar nota |
| `GET` | `/notas-areas` | Lista de áreas únicas usadas en las notas |
| `GET` | `/notas-tags` | Lista de tags únicos usados en las notas |
| `POST` | `/ia/consulta` | Consulta a Gemini con contexto |
| `POST` | `/ia/corregir` | Corrección ortográfica/redacción |
| `POST` | `/ia/autocompletar` | Sugerencia de autocompletado inline |
| `POST` | `/chat` | Agente Claude con Tool Use |

### SDK de Gemini (uso correcto)

```python
from google import genai

client = genai.Client(api_key=GEMINI_API_KEY)
response = client.models.generate_content(
    model=GEMINI_MODEL,
    contents=prompt
)
texto = response.text
```

**NO usar** `import google.generativeai as genai` (deprecated).

### Agente Claude — `/chat`

Loop de Tool Use completo. Tools disponibles para el agente:

| Tool | Descripción |
|------|-------------|
| `buscar_notas` | Busca notas por query, area, tag |
| `leer_nota` | Lee el contenido completo de una nota por ID |
| `crear_nota` | Crea una nueva nota con título, área, tags y pestañas |
| `actualizar_nota` | Actualiza campos de una nota existente |

El endpoint acepta `{"mensaje": "...", "historial": [...]}` y devuelve `{"respuesta": "...", "acciones": [...]}`.

---

## Frontend — `index.html`

### Puntos clave

- Mermaid y marked cargados como `<script>` UMD antes de `</head>` (exponen `window.mermaid`, `window.marked`).
- CSS con cache-busting: `estilo.css?v=3`
- `editor.js` cargado dinámicamente con timestamp para evitar caché:
  ```html
  <script>
    const s = document.createElement('script');
    s.type = 'module';
    s.src  = '/static/editor.js?v=' + Date.now();
    document.body.appendChild(s);
  </script>
  ```

### Elementos HTML importantes

| ID | Descripción |
|----|-------------|
| `#pagina-login` | Pantalla de login (visible al inicio) |
| `#app` | Contenedor principal (hidden hasta login) |
| `#sidebar` | Panel lateral de notas, colapsable |
| `#btn-toggle-sidebar` | Botón `‹` para colapsar/expandir sidebar |
| `#lista-notas` | Lista de notas en el sidebar |
| `#sidebar-filtros` | Panel de filtros área/tags (toggle) |
| `#filtro-area` | `<select>` para filtrar por área |
| `#filtro-tags` | Chips de tags para filtrar |
| `#input-buscar` | Búsqueda full-text |
| `#editor-nota` | Contenedor del editor (hidden hasta seleccionar nota) |
| `#titulo-nota` | Input del título |
| `#barra-meta` | Barra de metadatos: área + tags |
| `#selector-area` | `<select>` del área de la nota |
| `#chips-tags` | Chips de tags de la nota activa |
| `#input-tag` | Input para agregar tags |
| `#barra-pestanas` | Barra de pestañas de la nota |
| `#lista-pestanas` | Contenedor flex de las pestañas |
| `#btn-nueva-pestana` | Botón `+` para agregar pestaña |
| `#barra-herramientas` | Toolbar de formato Markdown (fuera del split view) |
| `#contenido-pestana` | Área de contenido activo (CodeMirror o preview) |
| `#panel-asistente` | Panel flotante Gemini |
| `#panel-agente` | Panel flotante Agente Claude |
| `#modal-historial` | Modal de historial de versiones |
| `#btn-exportar-md` | Exportar nota como `.md` |
| `#btn-exportar-json` | Exportar nota como `.json` |

---

## Frontend — `editor.js`

### Estructura general

```javascript
// 1. Importaciones estáticas (nada de CDN)
// 2. Estado global: nota_actual, idx_pestana, editor (CodeMirror), etc.
// 3. registrar_eventos()  ← llamado SINCRÓNICAMENTE al inicio del módulo
// 4. cargar_dependencias() ← async, importa el bundle CM6
// 5. init() ← async, verifica token, carga notas
```

**Regla crítica:** `registrar_eventos()` se llama antes de cualquier `await`, para que el listener del form de login siempre quede registrado aunque falle algo async.

### CodeMirror 6 — importación

```javascript
const { EditorView, EditorState, Compartment, basicSetup,
        python, javascript, sql, markdown, oneDark, StreamLanguage
} = await import('/static/lib/codemirror-bundle.js?v=2');
```

Importación dinámica dentro de `cargar_dependencias()`. El bundle fue generado con esbuild desde `bundle-entry.js`.

### Estado global principal

```javascript
let nota_actual = null;      // objeto nota completo
let idx_pestana = -1;        // índice de pestaña activa (-1 = ninguna)
let editor = null;           // instancia EditorView de CodeMirror
let timer_guardado = null;   // timer del debounce
let hayambios = false;       // flag de cambios pendientes
```

### Flujo de apertura de nota (crítico)

```javascript
async function abrir_nota(id) {
  // 1. Guardar nota anterior si hay cambios
  // 2. Cargar nueva nota del backend
  // 3. idx_pestana = -1;  ← CRÍTICO: evita que activar_pestana(0) sobreescriba el contenido recién cargado
  // 4. renderizar_nota()
  // 5. activar_pestana(0)
}
```

**Bug conocido y resuelto:** Si `idx_pestana` no se pone a `-1` antes de `activar_pestana(0)`, la función guarda `editor.doc` (vacío o de nota anterior) sobre `pestanas[0].contenido`.

### Guardado

- **Debounce 1.5s:** timer que se reinicia con cada cambio en el editor
- **Ctrl+S:** guardado inmediato
- **Cambio de pestaña:** guarda pestaña anterior antes de cambiar
- **beforeunload:** `fetch(PUT, {keepalive: true})` para guardar al cerrar la pestaña

```javascript
window.addEventListener('beforeunload', () => {
  if (nota_actual && hayambios) {
    guardar_contenido_editor();
    fetch(`/notas/${nota_actual.id}`, {
      method: 'PUT',
      headers: {...},
      body: JSON.stringify(nota_actual),
      keepalive: true
    });
  }
});
```

### Render de pestañas

`activar_pestana(i)` solo guarda el contenido actual cuando `idx_pestana !== i` (diferente pestaña). Si es la misma, no hace nada.

### Renderer de Markdown (`md_render`)

Función propia, sin dependencias externas. Proceso:
1. Escape HTML de caracteres especiales
2. Regex para h1-h6, hr, blockquote, listas ul/ol
3. Negrita `**text**`, cursiva `*text*`, tachado `~~text~~`, resaltado `==text==` → `<mark>`
4. Bloques de código (triple backtick) y código inline
5. Links `[texto](url)`
6. Envuelve líneas no-bloque en `<p>`

### Vista dividida (notas Markdown)

```
|  CodeMirror (editor)  |resizer|  Preview Markdown  |
```

- `.resizer` de 6px, listeners en `window` para `mousemove`/`mouseup`
- `min-height:0` en `.vista-dividida` y `#contenido-pestana` es OBLIGATORIO para que funcione en flex

### Toolbar de formato Markdown

- Creado por `crear_toolbar_formato()`, inyectado en `#barra-herramientas`
- Solo visible cuando la pestaña activa es tipo `nota`
- Botones: H1-H6, negrita, cursiva, tachado, lista ul, lista ol, link, blockquote, código, bloque código, separador
- Menú desplegable para H1-H6 (implementado con div custom, no `<select>`)

### Rename de pestañas

Doble clic en la pestaña (detectado manualmente con timing, no evento `dblclick`):
```javascript
// Primer clic
tab.dataset.ultimoClick = Date.now();
// Segundo clic, si ∆t < 400ms → es doble clic → show input rename
```

### Sidebar colapsable

```javascript
btnToggle.addEventListener('click', () => {
  sidebar.classList.toggle('colapsado');
  // Ajusta el flex de area-principal
});
```

CSS: `#sidebar.colapsado { width: 44px; }` — oculta todo excepto el botón toggle.

### Agente Claude (frontend)

- Panel `#panel-agente` con historial de conversación
- Envía `POST /chat` con `{mensaje, historial}`
- Muestra las acciones ejecutadas (buscar, crear, actualizar) como badges en el historial
- Botón "Nueva conv." limpia el historial

---

## CSS — `estilo.css`

### Variables principales

```css
:root {
  --bg-base:    #0f1117;
  --bg-panel:   #1a1d27;
  --bg-surface: #21253a;
  --accent:     #7c6af7;
  --danger:     #e05c5c;
  --texto:      #c8ccd8;
  --texto-dim:  #6b7280;
  --borde:      #2e3146;
  --radio:      6px;
}
```

### Reglas críticas de layout

```css
/* Sin esto, los paneles flex anidados colapsan a altura 0 */
#contenido-pestana { min-height: 0; }
.vista-dividida    { min-height: 0; }
#editor-nota       { flex: 1; min-height: 0; }  /* aplicado inline en editor.js */

/* Sidebar colapsado */
#sidebar.colapsado { width: 44px; overflow: hidden; }
#sidebar.colapsado > *:not(.sidebar-cabecera) { display: none; }

/* Toolbar en una sola línea */
.toolbar-formato { flex-wrap: nowrap; overflow-x: auto; height: 38px; }
```

---

## Bundle de CodeMirror 6 — regenerar

Si se necesita regenerar el bundle (agregar lenguajes, actualizar versiones):

```bash
# Instalar esbuild y paquetes CM6 (solo en desarrollo)
npm install --save-dev esbuild @codemirror/view @codemirror/state @codemirror/lang-python @codemirror/lang-javascript @codemirror/lang-sql @codemirror/lang-markdown @codemirror/theme-one-dark @codemirror/language codemirror

# Regenerar bundle
npx esbuild bundle-entry.js --bundle --format=esm --outfile=static/lib/codemirror-bundle.js --minify
```

`bundle-entry.js` (en la raíz):
```javascript
export { EditorView } from '@codemirror/view';
export { EditorState, Compartment } from '@codemirror/state';
export { basicSetup } from 'codemirror';
export { python } from '@codemirror/lang-python';
export { javascript } from '@codemirror/lang-javascript';
export { sql } from '@codemirror/lang-sql';
export { markdown } from '@codemirror/lang-markdown';
export { oneDark } from '@codemirror/theme-one-dark';
export { StreamLanguage } from '@codemirror/language';
```

---

## Requirements

```
fastapi>=0.110.0
uvicorn[standard]>=0.27.0
python-dotenv>=1.0.0
google-genai>=1.0.0
python-multipart>=0.0.9
pydantic>=2.6.0
anthropic>=0.40.0
```

---

## Bugs conocidos y resueltos (historia)

| Síntoma | Causa | Solución |
|---------|-------|----------|
| Servidor no lee `.env` | uvicorn lanzado desde otro directorio | `BASE_DIR = Path(__file__).parent; load_dotenv(BASE_DIR / '.env', override=True)` |
| `google.generativeai` falla | SDK deprecado | Migrar a `from google import genai` con `genai.Client` |
| Login no funciona (form listener no registra) | Imports estáticos de CDN bloqueaban ejecución del módulo | `registrar_eventos()` sincrónico al inicio + dynamic imports |
| `EditorView is undefined` | `codemirror@6` no re-exporta `EditorView` | Bundle local con `@codemirror/view` explícito |
| `const sep` SyntaxError duplicado | `replace_all:true` en Edit creó dos declaraciones | Renombrar a `sep1`/`sep2` |
| Toolbar en 3 filas | Toolbar dentro de split view con flex incorrecto | Mover toolbar a `#barra-herramientas` fuera del split |
| Preview Markdown invisible (altura 0) | `min-height:0` faltante en contenedores flex | Agregar `min-height:0` a `#contenido-pestana` y `.vista-dividida` |
| Pseudocódigo no guarda / contenido sobreescrito | `idx_pestana=0` antes de cargar contenido → `activar_pestana(0)` guarda editor vacío | `idx_pestana = -1` en `abrir_nota()` antes de `renderizar_nota()` |
| `marked.setOptions` deprecado | marked v9 cambió API | Reemplazar con `md_render()` propio |
| CDN esm.sh inestable | Timeouts y conflictos de versiones | Bundle local con esbuild |

---

## Funcionalidades implementadas

### Core
- [x] Login con usuario/contraseña, token en sessionStorage, expiración 24h
- [x] CRUD completo de notas (crear, leer, actualizar, eliminar)
- [x] Persistencia en archivos JSON en `notas/`
- [x] 5 tipos de pestañas: pseudocódigo, diagrama, código, nota, SQL
- [x] Múltiples pestañas por nota
- [x] Rename de pestañas (doble clic)
- [x] Popup para seleccionar tipo al crear pestaña

### Editor
- [x] CodeMirror 6 con resaltado para Python, JS, SQL, Markdown
- [x] Pseudocódigo con palabras clave en español resaltadas
- [x] Mermaid.js para diagramas con preview en tiempo real
- [x] Vista dividida editor/preview para notas Markdown
- [x] Divider resizable entre editor y preview
- [x] Toolbar de formato Markdown (H1-H6, negrita, cursiva, etc.)

### Persistencia y versiones
- [x] Autoguardado con debounce 1.5s
- [x] Ctrl+S para guardado inmediato
- [x] Guardado al cambiar de pestaña
- [x] Guardado con `keepalive:true` al cerrar pestaña
- [x] Historial de versiones (máx 20 snapshots por nota)
- [x] Modal para ver y restaurar versiones anteriores

### Organización
- [x] Campo `area` por nota (select con áreas predefinidas)
- [x] Tags por nota (chips con input)
- [x] Búsqueda full-text en título y contenido de todas las notas
- [x] Filtros en sidebar por área y por tag
- [x] Sidebar colapsable con botón toggle

### Exportación
- [x] Exportar nota como `.md` (Markdown)
- [x] Exportar nota como `.json`

### IA
- [x] Panel flotante Gemini: consulta, corrección, autocompletado inline (Tab para aceptar)
- [x] Panel flotante Agente Claude con Tool Use (buscar, leer, crear, actualizar notas)
- [x] Contexto automático del editor o texto seleccionado en Gemini

---

## Áreas predefinidas del usuario

```
SoiTTech   — proyectos de desarrollo para clientes (EAAB-ESP, INPEC)
U. Libre   — trabajo en Universidad Libre
Derecho    — carrera de derecho, normas, jurisprudencia
Python     — aprendizaje de Python
Homelab    — servidor Ubuntu, TrueNAS, VMs, Tailscale
Personal   — vida personal y hábitos
```

---

## Consideraciones para futuras extensiones

- Si se agrega un nuevo tipo de pestaña, actualizar: el popup de selección en `editor.js`, `activar_pestana()` para configurar el modo CM6, y el enum de tipos si se valida en el backend.
- Para agregar un nuevo lenguaje de código: agregar el import en `bundle-entry.js`, regenerar el bundle, y agregar el caso en el switch de CM6 en `editor.js`.
- El Agente Claude requiere `ANTHROPIC_API_KEY` en `.env`. Si está vacío, el botón del agente debería mostrar un error descriptivo.
- Si se migra a producción en una VM nueva, recordar: puerto `8069`, abrir ese puerto en el firewall, crear `.env` manualmente, la carpeta `notas/` no está en git.
