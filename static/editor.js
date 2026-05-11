// ================================================================
// Variables de módulos (se cargan dinámicamente)
// ================================================================
let EditorView, EditorState, Compartment, basicSetup;
let python_lang, javascript_lang, sql_lang, markdown_lang;
let oneDark, StreamLanguage;
let deps_listas = false;

// ================================================================
// Estado global
// ================================================================
let token           = sessionStorage.getItem('token');
let nota_actual     = null;
let idx_pestana     = -1;
let vista_editor    = null;
let compartment_lang = null;
let bloqueando      = false;
let autocomplete_on = false;
let sugerencia_pend = null;
let timer_guardado  = null;
let timer_preview   = null;
let timer_autocomp  = null;
let timer_buscar    = null;
let todas_las_notas = [];
let tags_filtro_activo = null;

// Estado agente
let mensajes_agente = [];

// Editor WYSIWYG (contenteditable) para pestañas tipo 'nota'
let wysiwyg_editor = null;

// Menú flotante de encabezados (portal en <body> para escapar overflow)
let _wys_menu = null;

// Mermaid y Marked vienen de <script> clásico → window.mermaid / window.marked
let mermaid_ok = false;

function inicializar_mermaid() {
    if (mermaid_ok || !window.mermaid) return;
    try { window.mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'loose' }); }
    catch (_) { try { window.mermaid.initialize({ startOnLoad: false }); } catch (_2) {} }
    mermaid_ok = true;
}

// ================================================================
// Carga dinámica de CodeMirror (bundle local)
// ================================================================
async function cargar_dependencias() {
    if (deps_listas) return;
    const bundle      = await import('/static/lib/codemirror-bundle.js?v=2');
    EditorView        = bundle.EditorView;
    basicSetup        = bundle.basicSetup;
    EditorState       = bundle.EditorState;
    Compartment       = bundle.Compartment;
    python_lang       = bundle.python;
    javascript_lang   = bundle.javascript;
    sql_lang          = bundle.sql;
    markdown_lang     = bundle.markdown;
    oneDark           = bundle.oneDark;
    StreamLanguage    = bundle.StreamLanguage;
    compartment_lang  = new Compartment();
    deps_listas       = true;
}

// ================================================================
// Pseudocódigo personalizado
// ================================================================
const KW_PSEUDO = ['MIENTRAS','SI','SINO','ENTONCES','PARA','HASTA','HACER','REPITE',
    'FUNCION','RETORNAR','RETORNA','DEVOLVER','FIN','INICIO','VERDADERO','FALSO',
    'Y','O','NO','ESCRIBIR','LEER','IMPRIMIR','CLASE','OBJETO','NUEVO','HEREDA',
    'ARRAY','LISTA','DICCIONARIO','NULO','NADA','ROMPER','CONTINUAR'];

function crear_lang_pseudo() {
    return StreamLanguage.define({
        name: 'pseudocodigo',
        startState: () => ({ com: false }),
        token(s, st) {
            if (st.com) { if (s.match('*/')) { st.com = false; return 'comment'; } s.next(); return 'comment'; }
            if (s.eatSpace()) return null;
            if (s.match('//')) { s.skipToEnd(); return 'comment'; }
            if (s.match('/*')) { st.com = true; return 'comment'; }
            if (s.match(/"[^"]*"/)) return 'string';
            if (s.match(/'[^']*'/)) return 'string';
            if (s.match(/^\d+(\.\d+)?/)) return 'number';
            for (const kw of KW_PSEUDO)
                if (s.match(new RegExp(`^${kw}(?![a-zA-Z0-9_])`))) return 'keyword';
            if (s.match(/^[a-zA-Z_][a-zA-Z_0-9]*/)) return 'variableName';
            s.next(); return null;
        }
    });
}

// ================================================================
// API helper
// ================================================================
async function api(metodo, ruta, cuerpo = null) {
    const opts = { method: metodo, headers: { 'Content-Type': 'application/json' } };
    if (token)  opts.headers['Authorization'] = `Bearer ${token}`;
    if (cuerpo) opts.body = JSON.stringify(cuerpo);
    const resp = await fetch(ruta, opts);
    if (resp.status === 401) { sessionStorage.removeItem('token'); token = null; mostrar_login(); throw new Error('Sesion expirada'); }
    if (!resp.ok) { const e = await resp.json().catch(() => ({})); throw new Error(e.detail || `Error ${resp.status}`); }
    if (resp.status === 204) return null;
    return resp.json();
}

// ================================================================
// Auth
// ================================================================
function mostrar_login() {
    document.getElementById('pagina-login').classList.remove('hidden');
    document.getElementById('app').classList.add('hidden');
}

function mostrar_app() {
    document.getElementById('pagina-login').classList.add('hidden');
    document.getElementById('app').classList.remove('hidden');
    cargar_notas();
    cargar_areas_y_tags();
}

async function hacer_login(usuario, contrasena) {
    const datos = await api('POST', '/auth/login', { usuario, contrasena });
    token = datos.token;
    sessionStorage.setItem('token', token);
    if (!deps_listas) {
        const btn = document.querySelector('.btn-login');
        if (btn) btn.textContent = 'Cargando editor…';
        await cargar_dependencias();
    }
    crear_editor();
    mostrar_app();
}

async function hacer_logout() {
    await api('POST', '/auth/logout').catch(() => {});
    token = null; sessionStorage.removeItem('token'); nota_actual = null;
    mostrar_login();
}

// ================================================================
// Notas
// ================================================================
async function cargar_notas(q = '', area = '', tag = '') {
    try {
        const params = new URLSearchParams();
        if (q)    params.set('q', q);
        if (area) params.set('area', area);
        if (tag)  params.set('tag', tag);
        const url = '/notas' + (params.toString() ? '?' + params.toString() : '');
        const notas = await api('GET', url);
        if (!q && !area && !tag) todas_las_notas = notas;
        renderizar_lista_notas(notas);
    } catch (e) { toast('Error cargando notas: ' + e.message, 'error'); }
}

async function cargar_areas_y_tags() {
    try {
        const [areas, tags] = await Promise.all([api('GET', '/notas-areas'), api('GET', '/notas-tags')]);
        const sel = document.getElementById('filtro-area');
        sel.innerHTML = '<option value="">Todas las áreas</option>';
        areas.forEach(a => { const o = document.createElement('option'); o.value = a; o.textContent = a; sel.appendChild(o); });
        const cont = document.getElementById('filtro-tags');
        cont.innerHTML = '';
        tags.forEach(t => {
            const chip = document.createElement('button');
            chip.className = 'filtro-tag-chip'; chip.textContent = '#' + t; chip.dataset.tag = t;
            chip.addEventListener('click', () => toggleFiltroTag(t, chip));
            cont.appendChild(chip);
        });
        if (tags.length > 0 || areas.length > 0)
            document.getElementById('sidebar-filtros').classList.remove('hidden');
    } catch (_) {}
}

function toggleFiltroTag(tag, chip) {
    if (tags_filtro_activo === tag) {
        tags_filtro_activo = null;
        chip.classList.remove('activo');
    } else {
        document.querySelectorAll('.filtro-tag-chip').forEach(c => c.classList.remove('activo'));
        tags_filtro_activo = tag;
        chip.classList.add('activo');
    }
    buscar_notas_con_filtros();
}

function buscar_notas_con_filtros() {
    const q    = document.getElementById('input-buscar').value.trim();
    const area = document.getElementById('filtro-area')?.value || '';
    cargar_notas(q, area, tags_filtro_activo || '');
}

function renderizar_lista_notas(notas) {
    const lista = document.getElementById('lista-notas');
    if (!notas.length) {
        lista.innerHTML = '<p style="text-align:center;padding:24px;color:var(--text-muted);font-size:12px;">Sin notas. Crea una con +</p>';
        return;
    }
    lista.innerHTML = notas.map(n => {
        const area_badge = n.area ? `<span class="item-nota-area">${escapar(n.area)}</span>` : '';
        const tag_badges = (n.tags || []).slice(0, 2).map(t => `<span class="item-nota-tag">#${escapar(t)}</span>`).join('');
        return `<div class="item-nota ${nota_actual?.id === n.id ? 'activa' : ''}" data-id="${n.id}">
            <div class="item-nota-titulo">${escapar(n.titulo || 'Sin titulo')}</div>
            <div class="item-nota-meta">${formatear_fecha(n.modificado)} ${area_badge} ${tag_badges}</div>
        </div>`;
    }).join('');
    lista.querySelectorAll('.item-nota').forEach(el => el.addEventListener('click', () => abrir_nota(el.dataset.id)));
}

async function abrir_nota(id) {
    try {
        nota_actual = await api('GET', `/notas/${id}`);
        // idx_pestana = -1 ANTES de renderizar para evitar que activar_pestana(0)
        // sobreescriba el contenido recién cargado con el contenido viejo del editor
        idx_pestana = -1;
        renderizar_nota();
        renderizar_lista_notas(todas_las_notas);
    } catch (e) { toast('Error: ' + e.message, 'error'); }
}

function renderizar_nota() {
    document.getElementById('placeholder-editor').classList.add('hidden');
    const en = document.getElementById('editor-nota');
    en.classList.remove('hidden');
    en.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0;width:100%;';
    document.getElementById('titulo-nota').value = nota_actual.titulo || '';
    document.getElementById('selector-area').value = nota_actual.area || '';
    renderizar_chips_tags(nota_actual.tags || []);
    renderizar_pestanas();
    // Activar siempre la primera pestaña al abrir nota (idx_pestana viene en -1)
    if (nota_actual.pestanas.length > 0) {
        activar_pestana(0);
    } else {
        document.getElementById('contenido-pestana').innerHTML = '';
    }
}

async function crear_nota() {
    try {
        const nueva = await api('POST', '/notas', { titulo: 'Nueva nota', pestanas: [{ tipo: 'nota', lenguaje: null, contenido: '' }], area: '', tags: [] });
        todas_las_notas.unshift(nueva);
        nota_actual = nueva; idx_pestana = 0;
        renderizar_nota(); renderizar_lista_notas(todas_las_notas);
        const t = document.getElementById('titulo-nota'); t.focus(); t.select();
    } catch (e) { toast('Error: ' + e.message, 'error'); }
}

async function eliminar_nota_actual() {
    if (!nota_actual || !confirm(`Eliminar "${nota_actual.titulo}"?`)) return;
    try {
        await api('DELETE', `/notas/${nota_actual.id}`);
        todas_las_notas = todas_las_notas.filter(n => n.id !== nota_actual.id);
        nota_actual = null; idx_pestana = -1;
        document.getElementById('editor-nota').classList.add('hidden');
        document.getElementById('placeholder-editor').classList.remove('hidden');
        renderizar_lista_notas(todas_las_notas);
        toast('Nota eliminada', 'exito');
    } catch (e) { toast('Error: ' + e.message, 'error'); }
}

async function guardar_nota() {
    if (!nota_actual) return;
    clearTimeout(timer_guardado);
    guardar_contenido_editor_activo();
    try {
        const upd = await api('PUT', `/notas/${nota_actual.id}`, {
            titulo: nota_actual.titulo,
            pestanas: nota_actual.pestanas,
            area: nota_actual.area || '',
            tags: nota_actual.tags || []
        });
        nota_actual.historial = upd.historial;
        nota_actual.modificado = upd.modificado;
        mostrar_indicador_guardado();
        const i = todas_las_notas.findIndex(n => n.id === nota_actual.id);
        if (i >= 0) {
            todas_las_notas[i] = { ...todas_las_notas[i], titulo: nota_actual.titulo, modificado: nota_actual.modificado, area: nota_actual.area, tags: nota_actual.tags };
            renderizar_lista_notas(todas_las_notas);
        }
    } catch (e) {
        console.error('guardar_nota error:', e);
        toast('Error al guardar: ' + e.message, 'error');
    }
}

function programar_guardado() {
    clearTimeout(timer_guardado);
    timer_guardado = setTimeout(guardar_nota, 1500);
}

// Sincroniza el contenido del editor activo (WYSIWYG o CodeMirror) al modelo
function guardar_contenido_editor_activo() {
    if (!nota_actual || idx_pestana < 0) return;
    const p = nota_actual.pestanas[idx_pestana];
    if (p.tipo === 'nota' && wysiwyg_editor) {
        nota_actual.pestanas[idx_pestana].contenido = wysiwyg_editor.innerHTML;
    } else if (vista_editor) {
        nota_actual.pestanas[idx_pestana].contenido = vista_editor.state.doc.toString();
    }
}

function mostrar_indicador_guardado() {
    const el = document.getElementById('indicador-guardado');
    el.classList.remove('hidden'); clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.add('hidden'), 2500);
}

// ================================================================
// Tags y área en el editor
// ================================================================
function renderizar_chips_tags(tags) {
    const cont = document.getElementById('chips-tags');
    cont.innerHTML = tags.map((t, i) => `
        <span class="tag-chip">#${escapar(t)}<button class="tag-chip-x" data-idx="${i}" title="Quitar">×</button></span>
    `).join('');
    cont.querySelectorAll('.tag-chip-x').forEach(btn =>
        btn.addEventListener('click', () => {
            nota_actual.tags.splice(parseInt(btn.dataset.idx), 1);
            renderizar_chips_tags(nota_actual.tags);
            programar_guardado();
        })
    );
}

function agregar_tag(texto) {
    const t = texto.trim().toLowerCase().replace(/[^a-z0-9áéíóúñ_-]/gi, '');
    if (!t || (nota_actual.tags || []).includes(t)) return;
    nota_actual.tags = [...(nota_actual.tags || []), t];
    renderizar_chips_tags(nota_actual.tags);
    programar_guardado();
}

// ================================================================
// Exportar nota
// ================================================================
function exportar_markdown() {
    if (!nota_actual) return;
    let md = `# ${nota_actual.titulo}\n`;
    if (nota_actual.area) md += `\n**Área:** ${nota_actual.area}\n`;
    if (nota_actual.tags?.length) md += `**Tags:** ${nota_actual.tags.map(t => '#' + t).join(' ')}\n`;
    md += '\n---\n';
    nota_actual.pestanas.forEach(p => {
        md += `\n## ${label_tipo(p.tipo)}\n\n`;
        if (p.tipo === 'codigo' || p.tipo === 'pseudocodigo' || p.tipo === 'diagrama' || p.tipo === 'sql') {
            const lang = p.lenguaje || (p.tipo === 'diagrama' || p.tipo === 'sql' ? 'mermaid' : '');
            md += '```' + lang + '\n' + (p.contenido || '') + '\n```\n';
        } else {
            // Nota WYSIWYG: extraer texto plano del HTML
            const tmp = document.createElement('div');
            tmp.innerHTML = p.contenido || '';
            md += (tmp.textContent || tmp.innerText || '') + '\n';
        }
    });
    descargar_texto(md, nota_actual.titulo + '.md', 'text/markdown');
}

function exportar_json() {
    if (!nota_actual) return;
    descargar_texto(JSON.stringify(nota_actual, null, 2), nota_actual.titulo + '.json', 'application/json');
}

function descargar_texto(contenido, nombre, tipo) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([contenido], { type: tipo + ';charset=utf-8' }));
    a.download = nombre; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast('Exportado: ' + nombre, 'exito');
}

// ================================================================
// Pestañas
// ================================================================
const TIPOS_PESTANA = [
    { tipo: 'pseudocodigo', icono: '📝', label: 'Pseudocodigo' },
    { tipo: 'diagrama',     icono: '📊', label: 'Diagrama' },
    { tipo: 'codigo',       icono: '💻', label: 'Codigo' },
    { tipo: 'nota',         icono: '📄', label: 'Nota libre' },
    { tipo: 'sql',          icono: '🗄',  label: 'SQL / ER' },
];
function icono_tipo(tipo) { return TIPOS_PESTANA.find(t => t.tipo === tipo)?.icono ?? '📄'; }
function label_tipo(tipo)  { return TIPOS_PESTANA.find(t => t.tipo === tipo)?.label ?? tipo; }

// Detección manual de doble clic para rename (más fiable que dblclick)
let _ultimo_click_tab = { idx: -1, t: 0 };

function renderizar_pestanas() {
    const c = document.getElementById('lista-pestanas');
    c.innerHTML = nota_actual.pestanas.map((p, i) => `
        <div class="pestana-tab ${i === idx_pestana ? 'activa' : ''}" data-idx="${i}">
            <span>${icono_tipo(p.tipo)}</span>
            <span class="pestana-nombre" data-idx="${i}">${escapar(p.nombre || label_tipo(p.tipo))}</span>
            <button class="pestana-cerrar" data-idx="${i}">×</button>
        </div>`).join('');

    c.querySelectorAll('.pestana-tab').forEach(tab => {
        tab.addEventListener('click', e => {
            if (e.target.classList.contains('pestana-cerrar') || e.target.tagName === 'INPUT') return;
            const i   = parseInt(tab.dataset.idx);
            const now = Date.now();
            // Doble clic manual: mismo índice y < 350ms
            if (_ultimo_click_tab.idx === i && now - _ultimo_click_tab.t < 350) {
                _ultimo_click_tab = { idx: -1, t: 0 };
                iniciar_rename_pestana(tab.querySelector('.pestana-nombre'));
                return;
            }
            _ultimo_click_tab = { idx: i, t: now };
            activar_pestana(i);
        });
    });

    c.querySelectorAll('.pestana-cerrar').forEach(btn =>
        btn.addEventListener('click', e => { e.stopPropagation(); cerrar_pestana(parseInt(btn.dataset.idx)); })
    );
}

function iniciar_rename_pestana(span) {
    if (!span) return;
    const i   = parseInt(span.dataset.idx);
    const p   = nota_actual.pestanas[i];
    const inp = document.createElement('input');
    inp.className = 'pestana-rename-input';
    inp.value     = p.nombre || label_tipo(p.tipo);
    inp.style.cssText = 'width:90px;';
    span.replaceWith(inp);
    requestAnimationFrame(() => { inp.focus(); inp.select(); });

    let guardado = false;
    const confirmar = () => {
        if (guardado) return; guardado = true;
        nota_actual.pestanas[i].nombre = inp.value.trim() || null;
        programar_guardado();
        renderizar_pestanas();
    };
    inp.addEventListener('blur', confirmar);
    inp.addEventListener('keydown', e => {
        if (e.key === 'Enter')  { e.preventDefault(); confirmar(); }
        if (e.key === 'Escape') { guardado = true; renderizar_pestanas(); }
        e.stopPropagation();
    });
}

function activar_pestana(i) {
    if (idx_pestana >= 0 && idx_pestana !== i && nota_actual?.pestanas[idx_pestana]) {
        guardar_contenido_editor_activo();
        guardar_nota();
    }
    idx_pestana = i;
    renderizar_pestanas();
    construir_layout(i);
}

function cerrar_pestana(i) {
    if (nota_actual.pestanas.length <= 1) { toast('Necesita al menos una pestana', 'error'); return; }
    nota_actual.pestanas.splice(i, 1);
    if (idx_pestana >= nota_actual.pestanas.length) idx_pestana = nota_actual.pestanas.length - 1;
    renderizar_pestanas(); construir_layout(idx_pestana); programar_guardado();
}

function agregar_pestana(tipo) {
    nota_actual.pestanas.push({ tipo, lenguaje: tipo === 'codigo' ? 'python' : null, contenido: '' });
    idx_pestana = nota_actual.pestanas.length - 1;
    renderizar_pestanas(); construir_layout(idx_pestana); programar_guardado();
}

// ================================================================
// Layout por tipo
// ================================================================
function construir_layout(i) {
    const cont = document.getElementById('contenido-pestana');
    const p    = nota_actual.pestanas[i];
    cont.innerHTML = '';

    wysiwyg_editor = null;
    // Limpiar menú flotante de encabezados si existe
    if (_wys_menu) { _wys_menu.remove(); _wys_menu = null; }

    // ── Barra de herramientas (oculta por defecto; se muestra solo en nota) ──
    const barra_h = document.getElementById('barra-herramientas');
    barra_h.classList.add('hidden');
    barra_h.style.cssText = '';
    barra_h.innerHTML = '';

    // ══════════════════════════════════════════════════════════════════
    // NOTA LIBRE — editor WYSIWYG estilo Google Docs (contenteditable)
    // ══════════════════════════════════════════════════════════════════
    if (p.tipo === 'nota') {
        barra_h.innerHTML = '';
        barra_h.style.cssText = 'display:block;width:100%;flex-shrink:0;';
        barra_h.appendChild(crear_toolbar_wysiwyg());
        barra_h.classList.remove('hidden');

        const wrap = el('div', 'wysiwyg-wrap');
        wysiwyg_editor = el('div', 'wysiwyg-editor');
        wysiwyg_editor.contentEditable = 'true';
        wysiwyg_editor.spellcheck = true;
        wysiwyg_editor.setAttribute('data-placeholder', 'Escribe aquí…');

        const contenido = p.contenido || '';
        if (contenido.trim().startsWith('<')) {
            wysiwyg_editor.innerHTML = contenido;
        } else if (contenido.trim()) {
            // Contenido Markdown heredado: convertir a HTML la primera vez
            wysiwyg_editor.innerHTML = md_render(contenido);
        } else {
            wysiwyg_editor.innerHTML = '<p><br></p>';
        }

        wysiwyg_editor.addEventListener('input', () => {
            if (nota_actual && idx_pestana >= 0) {
                nota_actual.pestanas[idx_pestana].contenido = wysiwyg_editor.innerHTML;
                programar_guardado();
            }
        });

        wrap.appendChild(wysiwyg_editor);
        cont.appendChild(wrap);
        setTimeout(() => { if (wysiwyg_editor) wysiwyg_editor.focus(); }, 50);
        bloqueando = false;
        return;
    }

    // ══════════════════════════════════════════════════════════════════
    // Layouts con CodeMirror
    // ══════════════════════════════════════════════════════════════════
    const con_split   = p.tipo === 'diagrama' || p.tipo === 'sql';
    const con_toolbar = p.tipo === 'codigo';
    let mount;

    if (con_split) {
        const div    = el('div', 'vista-dividida', 'display:flex;width:100%;height:100%;min-height:0;flex:1;');
        const ped    = el('div', 'panel-editor', 'flex:1;min-width:160px;overflow:hidden;min-height:0;');
        mount        = el('div', '', 'height:100%;min-height:0;flex:1;');
        const resizer = el('div', 'resizer');
        const pprev  = el('div', 'panel-preview', 'flex:1;min-width:200px;min-height:100px;'); pprev.id = 'preview-mount';
        pprev.innerHTML = '<p style="color:var(--text-muted);font-size:13px;padding:16px;">Escribe código Mermaid aquí para ver la vista previa…</p>';
        ped.appendChild(mount);
        div.appendChild(ped); div.appendChild(resizer); div.appendChild(pprev);
        cont.appendChild(div);
        hacer_resizable(resizer, ped, pprev);

    } else if (con_toolbar) {
        // ── Código + Terminal ─────────────────────────────────────────
        const wrap = el('div', 'editor-wrapper', 'display:flex;flex-direction:column;width:100%;height:100%;min-height:0;');
        const tb   = el('div', 'toolbar-codigo');
        tb.innerHTML = `<label>Lenguaje:</label>
            <select id="selector-lenguaje">
                <option value="python"     ${p.lenguaje==='python'?'selected':''}>Python</option>
                <option value="javascript" ${p.lenguaje==='javascript'?'selected':''}>JavaScript</option>
                <option value="sql"        ${p.lenguaje==='sql'?'selected':''}>SQL</option>
            </select>
            <button id="btn-ejecutar" class="btn-ejecutar" title="Ejecutar código (solo Python)">▶ Ejecutar</button>`;
        mount = el('div', 'editor-code-area');
        const h_resizer = el('div', 'resizer-h');
        const terminal_panel = el('div', 'terminal-panel');
        terminal_panel.innerHTML = `
            <div class="terminal-header">
                <span class="terminal-title">⬛ Terminal</span>
                <span id="terminal-exitcode" class="terminal-exitcode"></span>
                <button id="btn-limpiar-terminal" class="btn-limpiar-terminal" title="Limpiar">✕</button>
            </div>
            <pre class="terminal-contenido" id="terminal-contenido"><span class="terminal-hint">Presiona ▶ Ejecutar para correr el código…</span></pre>`;
        wrap.appendChild(tb); wrap.appendChild(mount);
        wrap.appendChild(h_resizer); wrap.appendChild(terminal_panel);
        cont.appendChild(wrap);
        document.getElementById('selector-lenguaje').addEventListener('change', e => {
            nota_actual.pestanas[idx_pestana].lenguaje = e.target.value;
            reconfigurar_lenguaje(p.tipo, e.target.value); programar_guardado();
        });
        document.getElementById('btn-ejecutar').addEventListener('click', ejecutar_codigo);
        document.getElementById('btn-limpiar-terminal').addEventListener('click', () => {
            const tc = document.getElementById('terminal-contenido');
            const te = document.getElementById('terminal-exitcode');
            if (tc) tc.innerHTML = '<span class="terminal-hint">Terminal limpiada.</span>';
            if (te) te.textContent = '';
        });
        hacer_resizable_v(h_resizer, mount, terminal_panel);

    } else {
        const wrap = el('div', 'editor-wrapper', 'width:100%;height:100%;');
        mount = el('div', '', 'height:100%;'); wrap.appendChild(mount); cont.appendChild(wrap);
    }

    mount.appendChild(vista_editor.dom);
    cargar_en_editor(p);

    setTimeout(() => { bloqueando = false; }, 50);

    if ((p.tipo === 'diagrama' || p.tipo === 'sql') && p.contenido.trim()) renderizar_preview(p.contenido);
    vista_editor.focus();
}

function el(tag, cls = '', style = '') {
    const e = document.createElement(tag);
    if (cls)   e.className   = cls;
    if (style) e.style.cssText = style;
    return e;
}

// ================================================================
// Toolbar de formato Markdown
// ================================================================
function crear_toolbar_formato() {
    const tb = el('div', 'toolbar-formato');
    // Forzar layout inline para evitar problemas de caché de CSS
    tb.style.cssText = 'display:flex !important;flex-wrap:nowrap !important;flex-direction:row !important;align-items:center;gap:2px;padding:0 12px;height:38px;min-height:38px;background:var(--bg-panel);border-bottom:1px solid var(--border);flex-shrink:0;overflow-x:auto;overflow-y:hidden;width:100%;box-sizing:border-box;';

    // ── Dropdown de encabezados ──────────────────────────────
    const HEADINGS = [
        { action: 'cuerpo', etiqueta: '¶',  nombre: 'Cuerpo',       peso: '400', size: '13px' },
        { action: 'h1',     etiqueta: 'H1', nombre: 'Título',        peso: '800', size: '17px' },
        { action: 'h2',     etiqueta: 'H2', nombre: 'Subtítulo',     peso: '700', size: '15px' },
        { action: 'h3',     etiqueta: 'H3', nombre: 'Encabezado',    peso: '700', size: '14px' },
        { action: 'h4',     etiqueta: 'H4', nombre: 'Subencabezado', peso: '600', size: '13px' },
        { action: 'h5',     etiqueta: 'H5', nombre: 'Sección',       peso: '600', size: '12px' },
        { action: 'h6',     etiqueta: 'H6', nombre: 'Subsección',    peso: '500', size: '12px' },
    ];

    const ddWrap = el('div', 'toolbar-dropdown-wrap');
    ddWrap.style.cssText = 'position:relative;flex-shrink:0;display:inline-flex;';

    const ddBtn = el('button', 'toolbar-dropdown-btn');
    ddBtn.style.cssText = 'display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 8px;background:var(--bg-surface);border:1px solid var(--border-light);color:var(--text);border-radius:4px;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;flex-shrink:0;';
    ddBtn.id     = 'heading-current';
    ddBtn.innerHTML = '<span id="heading-label">¶</span><span class="dropdown-arrow">▾</span>';
    ddBtn.title  = 'Formato de párrafo';

    const ddMenu = el('div', 'toolbar-dropdown-menu hidden');
    ddMenu.id    = 'heading-menu';

    HEADINGS.forEach(({ action, etiqueta, nombre, peso, size }) => {
        const item = el('button', 'toolbar-dropdown-item');
        item.innerHTML = `<span class="di-tag" style="font-weight:${peso};font-size:${size}">${etiqueta}</span><span class="di-nombre">${nombre}</span>`;
        item.addEventListener('mousedown', e => {
            e.preventDefault();
            aplicar_formato(action);
            document.getElementById('heading-label').textContent = `${etiqueta}`;
            ddMenu.classList.add('hidden');
        });
        ddMenu.appendChild(item);
    });

    ddBtn.addEventListener('mousedown', e => { e.preventDefault(); ddMenu.classList.toggle('hidden'); });
    document.addEventListener('click', () => ddMenu?.classList.add('hidden'));

    ddWrap.appendChild(ddBtn); ddWrap.appendChild(ddMenu);
    tb.appendChild(ddWrap);

    // ── Separador 1 ──────────────────────────────────────────
    const sep1 = el('div', 'toolbar-sep'); sep1.style.cssText = 'width:1px;height:18px;background:var(--border-light);margin:0 5px;flex-shrink:0;opacity:.6;'; tb.appendChild(sep1);

    // ── Botones de formato ────────────────────────────────────
    const BTNS = [
        { action: 'bold',      html: '<b>N</b>',       title: 'Negrilla (Ctrl+B)',   cls: 'btn-bold' },
        { action: 'italic',    html: '<i>K</i>',        title: 'Cursiva (Ctrl+I)',    cls: 'btn-italic' },
        { action: 'strike',    html: '<s>S</s>',        title: 'Tachado',             cls: 'btn-strike' },
        { action: 'highlight', html: '&#9644;',         title: 'Resaltado',           cls: 'btn-highlight' },
        { action: 'code',      html: '<span style="font-family:var(--mono);font-size:11px">&lt;/&gt;</span>', title: 'Código inline', cls: 'btn-code' },
    ];

    const g1 = el('div', 'toolbar-grupo');
    g1.style.cssText = 'display:flex;flex-direction:row;align-items:center;gap:2px;flex-shrink:0;';
    const BTN_STYLE = 'display:inline-flex;align-items:center;justify-content:center;height:26px;min-width:26px;padding:0 6px;background:transparent;border:1px solid transparent;color:var(--text-dim);border-radius:4px;font-size:13px;cursor:pointer;white-space:nowrap;flex-shrink:0;font-family:inherit;transition:background .1s;';
    BTNS.forEach(({ action, html, title, cls }) => {
        const btn = el('button', `btn-formato ${cls}`.trim());
        btn.style.cssText = BTN_STYLE;
        btn.innerHTML = html; btn.title = title;
        btn.addEventListener('mousedown', e => { e.preventDefault(); aplicar_formato(action); });
        btn.addEventListener('mouseenter', () => { btn.style.background = 'var(--bg-hover)'; btn.style.color = 'var(--text)'; });
        btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; btn.style.color = 'var(--text-dim)'; });
        g1.appendChild(btn);
    });
    tb.appendChild(g1);

    const sep2 = el('div', 'toolbar-sep'); sep2.style.cssText = 'width:1px;height:18px;background:var(--border-light);margin:0 5px;flex-shrink:0;opacity:.6;'; tb.appendChild(sep2);

    // ── Listas y extras ──────────────────────────────────────
    const LISTAS = [
        { action: 'bullet',  html: '&#8226;&#8801;', title: 'Viñeta' },
        { action: 'numlist', html: '1&#8801;',        title: 'Lista numerada' },
        { action: 'quote',   html: '&#10077;',        title: 'Cita' },
        { action: 'hr',      html: '&#8213;',         title: 'Línea separadora' },
    ];

    const g2 = el('div', 'toolbar-grupo');
    g2.style.cssText = 'display:flex;flex-direction:row;align-items:center;gap:2px;flex-shrink:0;';
    LISTAS.forEach(({ action, html, title }) => {
        const btn = el('button', 'btn-formato');
        btn.style.cssText = BTN_STYLE;
        btn.innerHTML = html; btn.title = title;
        btn.addEventListener('mousedown', e => { e.preventDefault(); aplicar_formato(action); });
        btn.addEventListener('mouseenter', () => { btn.style.background = 'var(--bg-hover)'; btn.style.color = 'var(--text)'; });
        btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; btn.style.color = 'var(--text-dim)'; });
        g2.appendChild(btn);
    });
    tb.appendChild(g2);

    return tb;
}

function aplicar_formato(action) {
    if (!vista_editor) return;
    const state = vista_editor.state;
    const { from, to } = state.selection.main;
    const sel = state.sliceDoc(from, to);

    let cambios, sel_nueva;

    // — Encabezados y cuerpo —
    if (action === 'cuerpo' || action.match(/^h[1-6]$/)) {
        const nivel   = action === 'cuerpo' ? 0 : parseInt(action[1]);
        const prefijo = nivel > 0 ? '#'.repeat(nivel) + ' ' : '';
        const linea   = state.doc.lineAt(from);
        const sin_pref = linea.text.replace(/^#{1,6}\s*/, '');
        const nuevo   = prefijo + sin_pref;
        cambios  = { from: linea.from, to: linea.to, insert: nuevo };
        sel_nueva = { anchor: linea.from + nuevo.length };

    // — Negrilla —
    } else if (action === 'bold') {
        const txt = sel || 'texto';
        cambios   = { from, to, insert: `**${txt}**` };
        sel_nueva  = { anchor: from + 2, head: from + 2 + txt.length };

    // — Cursiva —
    } else if (action === 'italic') {
        const txt = sel || 'texto';
        cambios   = { from, to, insert: `*${txt}*` };
        sel_nueva  = { anchor: from + 1, head: from + 1 + txt.length };

    // — Tachado —
    } else if (action === 'strike') {
        const txt = sel || 'texto';
        cambios   = { from, to, insert: `~~${txt}~~` };
        sel_nueva  = { anchor: from + 2, head: from + 2 + txt.length };

    // — Resaltado ==texto== —
    } else if (action === 'highlight') {
        const txt = sel || 'texto';
        cambios   = { from, to, insert: `==${txt}==` };
        sel_nueva  = { anchor: from + 2, head: from + 2 + txt.length };

    // — Viñeta —
    } else if (action === 'bullet') {
        const linea = state.doc.lineAt(from);
        cambios     = { from: linea.from, to: linea.from, insert: '- ' };
        sel_nueva    = { anchor: from + 2 };

    // — Lista numerada —
    } else if (action === 'numlist') {
        const linea = state.doc.lineAt(from);
        cambios     = { from: linea.from, to: linea.from, insert: '1. ' };
        sel_nueva    = { anchor: from + 3 };

    // — Cita —
    } else if (action === 'quote') {
        const linea = state.doc.lineAt(from);
        cambios     = { from: linea.from, to: linea.from, insert: '> ' };
        sel_nueva    = { anchor: from + 2 };

    // — Código inline —
    } else if (action === 'code') {
        const txt = sel || 'codigo';
        cambios   = { from, to, insert: `\`${txt}\`` };
        sel_nueva  = { anchor: from + 1, head: from + 1 + txt.length };

    // — Separador —
    } else if (action === 'hr') {
        const linea = state.doc.lineAt(from);
        const ins   = (linea.from === linea.to ? '' : '\n') + '\n---\n\n';
        cambios     = { from: linea.to, to: linea.to, insert: ins };
        sel_nueva    = { anchor: linea.to + ins.length };
    }

    if (cambios) {
        vista_editor.dispatch({ changes: cambios, selection: sel_nueva });
        vista_editor.focus();
    }
}

// ================================================================
// Toolbar WYSIWYG (contenteditable, estilo Google Docs)
// ================================================================
function crear_toolbar_wysiwyg() {
    const BTN_STYLE = 'display:inline-flex;align-items:center;justify-content:center;height:26px;min-width:26px;padding:0 6px;background:transparent;border:1px solid transparent;color:var(--text-dim);border-radius:4px;font-size:13px;cursor:pointer;white-space:nowrap;flex-shrink:0;font-family:inherit;transition:background .1s;';
    const tb = el('div', 'toolbar-formato');
    tb.style.cssText = 'display:flex !important;flex-wrap:nowrap !important;flex-direction:row !important;align-items:center;gap:2px;padding:0 12px;height:38px;min-height:38px;background:var(--bg-panel);border-bottom:1px solid var(--border);flex-shrink:0;width:100%;box-sizing:border-box;overflow:visible;';

    // Dropdown de encabezados — portal en <body> para escapar overflow del toolbar
    const HEADINGS = [
        { tag: 'div', etiqueta: '¶',  nombre: 'Cuerpo',        peso: '400', size: '13px' },
        { tag: 'h1',  etiqueta: 'H1', nombre: 'Título',         peso: '800', size: '17px' },
        { tag: 'h2',  etiqueta: 'H2', nombre: 'Subtítulo',      peso: '700', size: '15px' },
        { tag: 'h3',  etiqueta: 'H3', nombre: 'Encabezado',     peso: '700', size: '14px' },
        { tag: 'h4',  etiqueta: 'H4', nombre: 'Subencabezado',  peso: '600', size: '13px' },
        { tag: 'h5',  etiqueta: 'H5', nombre: 'Sección',        peso: '600', size: '12px' },
        { tag: 'h6',  etiqueta: 'H6', nombre: 'Subsección',     peso: '500', size: '12px' },
    ];

    // El botón vive en el toolbar normalmente
    const ddWrap = el('div', 'toolbar-dropdown-wrap');
    ddWrap.style.cssText = 'position:relative;flex-shrink:0;display:inline-flex;';
    const ddBtn = el('button', 'toolbar-dropdown-btn');
    ddBtn.style.cssText = 'display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 8px;background:var(--bg-surface);border:1px solid var(--border-light);color:var(--text);border-radius:4px;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;flex-shrink:0;';
    ddBtn.innerHTML = '<span id="wys-heading-label">¶</span><span class="dropdown-arrow">▾</span>';
    ddBtn.title = 'Formato de párrafo';

    // El menú se monta en <body> con position:fixed para escapar overflow
    if (_wys_menu) { _wys_menu.remove(); _wys_menu = null; }
    const ddMenu = el('div', 'toolbar-dropdown-menu hidden');
    ddMenu.style.cssText = 'position:fixed;z-index:9999;';
    document.body.appendChild(ddMenu);
    _wys_menu = ddMenu;

    HEADINGS.forEach(({ tag, etiqueta, nombre, peso, size }) => {
        const item = el('button', 'toolbar-dropdown-item');
        item.innerHTML = `<span class="di-tag" style="font-weight:${peso};font-size:${size}">${etiqueta}</span><span class="di-nombre">${nombre}</span>`;
        item.addEventListener('mousedown', e => {
            e.preventDefault();
            aplicar_formato_wysiwyg(tag === 'div' ? 'p' : tag);
            const lbl = document.getElementById('wys-heading-label');
            if (lbl) lbl.textContent = etiqueta;
            ddMenu.classList.add('hidden');
        });
        ddMenu.appendChild(item);
    });

    // Abrir/cerrar: posicionar el menú justo debajo del botón
    ddBtn.addEventListener('mousedown', e => {
        e.preventDefault();
        if (!ddMenu.classList.contains('hidden')) { ddMenu.classList.add('hidden'); return; }
        const r = ddBtn.getBoundingClientRect();
        ddMenu.style.top  = (r.bottom + 4) + 'px';
        ddMenu.style.left = r.left + 'px';
        ddMenu.classList.remove('hidden');
    });

    ddWrap.appendChild(ddBtn); tb.appendChild(ddWrap);

    const sep1 = el('div', 'toolbar-sep'); sep1.style.cssText = 'width:1px;height:18px;background:var(--border-light);margin:0 5px;flex-shrink:0;opacity:.6;'; tb.appendChild(sep1);

    const BTNS = [
        { action: 'bold',   html: '<b>N</b>',   title: 'Negrilla (Ctrl+B)' },
        { action: 'italic', html: '<i>K</i>',    title: 'Cursiva (Ctrl+I)' },
        { action: 'strike', html: '<s>S</s>',    title: 'Tachado' },
        { action: 'code',   html: '<span style="font-family:var(--mono);font-size:11px">&lt;/&gt;</span>', title: 'Código inline' },
    ];
    const g1 = el('div', 'toolbar-grupo'); g1.style.cssText = 'display:flex;flex-direction:row;align-items:center;gap:2px;flex-shrink:0;';
    BTNS.forEach(({ action, html, title }) => {
        const btn = el('button', 'btn-formato'); btn.style.cssText = BTN_STYLE;
        btn.innerHTML = html; btn.title = title;
        btn.addEventListener('mousedown', e => { e.preventDefault(); aplicar_formato_wysiwyg(action); });
        btn.addEventListener('mouseenter', () => { btn.style.background='var(--bg-hover)'; btn.style.color='var(--text)'; });
        btn.addEventListener('mouseleave', () => { btn.style.background='transparent'; btn.style.color='var(--text-dim)'; });
        g1.appendChild(btn);
    });
    tb.appendChild(g1);

    const sep2 = el('div', 'toolbar-sep'); sep2.style.cssText = 'width:1px;height:18px;background:var(--border-light);margin:0 5px;flex-shrink:0;opacity:.6;'; tb.appendChild(sep2);

    const EXTRAS = [
        { action: 'ul',    html: '&#8226;&#8801;', title: 'Lista de viñetas' },
        { action: 'ol',    html: '1&#8801;',        title: 'Lista numerada' },
        { action: 'quote', html: '&#10077;',        title: 'Cita' },
        { action: 'hr',    html: '&#8213;',         title: 'Separador' },
    ];
    const g2 = el('div', 'toolbar-grupo'); g2.style.cssText = 'display:flex;flex-direction:row;align-items:center;gap:2px;flex-shrink:0;';
    EXTRAS.forEach(({ action, html, title }) => {
        const btn = el('button', 'btn-formato'); btn.style.cssText = BTN_STYLE;
        btn.innerHTML = html; btn.title = title;
        btn.addEventListener('mousedown', e => { e.preventDefault(); aplicar_formato_wysiwyg(action); });
        btn.addEventListener('mouseenter', () => { btn.style.background='var(--bg-hover)'; btn.style.color='var(--text)'; });
        btn.addEventListener('mouseleave', () => { btn.style.background='transparent'; btn.style.color='var(--text-dim)'; });
        g2.appendChild(btn);
    });
    tb.appendChild(g2);
    return tb;
}

function aplicar_formato_wysiwyg(action) {
    if (!wysiwyg_editor) return;
    wysiwyg_editor.focus();
    try {
        switch (action) {
            case 'bold':   document.execCommand('bold');          break;
            case 'italic': document.execCommand('italic');        break;
            case 'strike': document.execCommand('strikeThrough'); break;
            case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6':
                document.execCommand('formatBlock', false, `<${action}>`); break;
            case 'p': case 'cuerpo':
                document.execCommand('formatBlock', false, '<p>'); break;
            case 'ul':    document.execCommand('insertUnorderedList');           break;
            case 'ol':    document.execCommand('insertOrderedList');             break;
            case 'quote': document.execCommand('formatBlock', false, '<blockquote>'); break;
            case 'hr':    document.execCommand('insertHorizontalRule');          break;
            case 'code': {
                const sel = window.getSelection();
                const txt = (sel && !sel.isCollapsed) ? sel.toString() : 'código';
                document.execCommand('insertHTML', false, `<code>${escapar(txt)}</code>`);
                break;
            }
        }
    } catch (e) { console.warn('execCommand:', e); }
    if (nota_actual && idx_pestana >= 0 && wysiwyg_editor) {
        nota_actual.pestanas[idx_pestana].contenido = wysiwyg_editor.innerHTML;
        programar_guardado();
    }
}

// ================================================================
// Atajos de teclado Ctrl+B / Ctrl+I (solo para no-nota)
// ================================================================
document.addEventListener('keydown', e => {
    const pestana = nota_actual?.pestanas[idx_pestana];
    // En WYSIWYG el navegador maneja Ctrl+B/I nativo — no interferir
    if (pestana?.tipo === 'nota') return;
    if (!vista_editor) return;
});

// ================================================================
// Divisor arrastrable (resizer) entre editor y preview
// ================================================================
function hacer_resizable(resizer, panel_izq, panel_der) {
    let resizing = false;
    let start_x  = 0;
    let start_w  = 0;

    resizer.addEventListener('mousedown', e => {
        e.preventDefault();
        e.stopPropagation();
        resizing = true;
        start_x  = e.clientX;
        start_w  = panel_izq.getBoundingClientRect().width;
        resizer.classList.add('arrastrando');
        document.body.style.cursor     = 'col-resize';
        document.body.style.userSelect = 'none';
        document.body.style.pointerEvents = 'none';
        resizer.style.pointerEvents = 'auto';
    });

    // Listeners en window para capturar incluso si el cursor sale del resizer
    window.addEventListener('mousemove', e => {
        if (!resizing) return;
        const dx      = e.clientX - start_x;
        const padre   = panel_izq.parentElement;
        const total   = padre.getBoundingClientRect().width - resizer.offsetWidth;
        const nueva_w = Math.max(160, Math.min(total - 160, start_w + dx));
        panel_izq.style.flex  = 'none';
        panel_izq.style.width = nueva_w + 'px';
        panel_der.style.flex  = '1';
        panel_der.style.width = 'auto';
        panel_der.style.minWidth = '160px';
    });

    window.addEventListener('mouseup', () => {
        if (!resizing) return;
        resizing = false;
        resizer.classList.remove('arrastrando');
        document.body.style.cursor      = '';
        document.body.style.userSelect  = '';
        document.body.style.pointerEvents = '';
        resizer.style.pointerEvents     = '';
    });
}

// ================================================================
// Divisor vertical arrastrable (editor arriba / terminal abajo)
// ================================================================
function hacer_resizable_v(resizer, panel_arr, panel_ab) {
    let resizing = false, start_y = 0, start_h = 0;
    resizer.addEventListener('mousedown', e => {
        e.preventDefault(); e.stopPropagation();
        resizing = true; start_y = e.clientY;
        start_h = panel_arr.getBoundingClientRect().height;
        resizer.classList.add('arrastrando');
        document.body.style.cursor = 'row-resize';
        document.body.style.userSelect = 'none';
        document.body.style.pointerEvents = 'none';
        resizer.style.pointerEvents = 'auto';
    });
    window.addEventListener('mousemove', e => {
        if (!resizing) return;
        const dy    = e.clientY - start_y;
        const padre = panel_arr.parentElement;
        const total = padre.getBoundingClientRect().height - resizer.offsetHeight;
        const nva_h = Math.max(80, Math.min(total - 100, start_h + dy));
        panel_arr.style.flex = 'none'; panel_arr.style.height = nva_h + 'px';
        panel_ab.style.flex = '1';    panel_ab.style.height  = 'auto';
    });
    window.addEventListener('mouseup', () => {
        if (!resizing) return;
        resizing = false; resizer.classList.remove('arrastrando');
        document.body.style.cursor = ''; document.body.style.userSelect = '';
        document.body.style.pointerEvents = ''; resizer.style.pointerEvents = '';
    });
}

// ================================================================
// Ejecución de código Python
// ================================================================
async function ejecutar_codigo() {
    if (!nota_actual || idx_pestana < 0 || !vista_editor) return;
    const p      = nota_actual.pestanas[idx_pestana];
    const codigo = vista_editor.state.doc.toString();
    const tc     = document.getElementById('terminal-contenido');
    const te     = document.getElementById('terminal-exitcode');
    const btn    = document.getElementById('btn-ejecutar');
    if (!tc) return;

    if (btn) btn.disabled = true;
    tc.innerHTML = '<span class="terminal-running">⚙ Ejecutando…</span>';
    if (te) te.textContent = '';

    try {
        const r = await api('POST', '/ejecutar', { codigo, lenguaje: p.lenguaje || 'python' });
        tc.textContent = '';
        if (r.stdout) {
            const s = document.createElement('span'); s.className = 'terminal-stdout';
            s.textContent = r.stdout; tc.appendChild(s);
        }
        if (r.stderr) {
            const s = document.createElement('span'); s.className = 'terminal-stderr';
            s.textContent = r.stderr; tc.appendChild(s);
        }
        if (!r.stdout && !r.stderr) {
            tc.innerHTML = '<span class="terminal-hint">Sin salida.</span>';
        }
        if (te) {
            te.textContent = `exit: ${r.returncode}`;
            te.style.color = r.returncode === 0 ? 'var(--success)' : 'var(--danger)';
        }
        tc.scrollTop = tc.scrollHeight;
    } catch (e) {
        tc.textContent = '';
        const s = document.createElement('span'); s.className = 'terminal-stderr';
        s.textContent = 'Error: ' + e.message; tc.appendChild(s);
    } finally {
        if (btn) btn.disabled = false;
    }
}

// ================================================================
// CodeMirror
// ================================================================
function ext_lang(tipo, lenguaje) {
    if (tipo === 'pseudocodigo') return crear_lang_pseudo();
    if (tipo === 'nota' || tipo === 'diagrama' || tipo === 'sql') return markdown_lang();
    if (tipo === 'codigo') {
        if (lenguaje === 'javascript') return javascript_lang();
        if (lenguaje === 'sql')        return sql_lang();
        return python_lang();
    }
    return [];
}

const TEMA_CM = () => EditorView.theme({
    '&':                    { height: '100%', backgroundColor: 'var(--bg-base)' },
    '.cm-scroller':         { overflow: 'auto', fontFamily: 'var(--mono)', fontSize: '13px' },
    '.cm-content':          { caretColor: 'var(--accent)', padding: '4px 0' },
    '.cm-cursor':           { borderLeftColor: 'var(--accent)' },
    '.cm-selectionBackground': { backgroundColor: 'rgba(124,106,247,.25) !important' },
    '.cm-activeLine':       { backgroundColor: 'rgba(255,255,255,.03)' },
    '.cm-activeLineGutter': { backgroundColor: 'rgba(255,255,255,.03)' },
    '.cm-gutters':          { backgroundColor: 'var(--bg-panel)', borderRight: '1px solid var(--border)', color: 'var(--text-muted)' },
}, { dark: true });

function crear_editor() {
    if (vista_editor) return;
    vista_editor = new EditorView({
        state: EditorState.create({
            doc: '',
            extensions: [basicSetup, oneDark, TEMA_CM(), compartment_lang.of([]), EditorView.lineWrapping]
        })
    });
}

function cargar_en_editor(pestana) {
    const listener = EditorView.updateListener.of(update => {
        if (!update.docChanged || bloqueando || !nota_actual || idx_pestana < 0) return;
        const cont = update.state.doc.toString();
        nota_actual.pestanas[idx_pestana].contenido = cont;
        programar_guardado();
        const tipo = nota_actual.pestanas[idx_pestana].tipo;
        if (tipo === 'diagrama' || tipo === 'sql') {
            clearTimeout(timer_preview);
            timer_preview = setTimeout(() => renderizar_preview(cont), 600);
        }
        if (tipo === 'nota') {
            clearTimeout(timer_preview);
            timer_preview = setTimeout(() => renderizar_markdown(cont), 400);
        }
        if (autocomplete_on) {
            clearTimeout(timer_autocomp);
            timer_autocomp = setTimeout(solicitar_autocomplete, 1800);
        }
    });

    try {
        bloqueando = true;
        vista_editor.setState(EditorState.create({
            doc: pestana.contenido ?? '',
            extensions: [
                basicSetup,
                oneDark,
                TEMA_CM(),
                compartment_lang.of(ext_lang(pestana.tipo, pestana.lenguaje)),
                listener,
                EditorView.lineWrapping,
            ]
        }));
    } catch (e) {
        toast('Error al cargar editor: ' + e.message, 'error');
        console.error('cargar_en_editor error:', e);
    } finally {
        // Siempre liberar el bloqueo, incluso si falla
        bloqueando = false;
    }
}

function reconfigurar_lenguaje(tipo, lenguaje) {
    vista_editor.dispatch({ effects: compartment_lang.reconfigure(ext_lang(tipo, lenguaje)) });
}

// ================================================================
// Preview Mermaid
// ================================================================
let render_n = 0;
async function renderizar_preview(codigo) {
    const prev = document.getElementById('preview-mount');
    if (!prev) return;
    inicializar_mermaid();
    const c = codigo.trim();
    if (!c) { prev.innerHTML = '<p style="color:var(--text-muted);font-size:13px;">Escribe codigo Mermaid...</p>'; return; }
    try {
        const { svg } = await window.mermaid.render(`m-${++render_n}`, c);
        if (document.getElementById('preview-mount') === prev) prev.innerHTML = svg;
    } catch (e) {
        if (document.getElementById('preview-mount') === prev)
            prev.innerHTML = `<pre class="preview-error">${escapar(String(e.message || e))}</pre>`;
    }
}

// ================================================================
// Preview Markdown
// ================================================================
// ── Renderizador Markdown propio (sin dependencias externas) ─────────────────
function md_render(texto) {
    if (!texto) return '<p style="color:var(--text-muted)">Escribe contenido para ver la vista previa…</p>';

    // 1. Escapar HTML peligroso antes de procesar
    let t = texto
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    // 2. Bloques de código (```) — procesar PRIMERO para no afectar el interior
    const bloques_codigo = [];
    t = t.replace(/```([^\n]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
        bloques_codigo.push(`<pre><code class="lang-${lang.trim()}">${code.trimEnd()}</code></pre>`);
        return `\x00BLOQUE${bloques_codigo.length - 1}\x00`;
    });

    // 3. Encabezados
    t = t.replace(/^######\s+(.+)$/gm, '<h6>$1</h6>');
    t = t.replace(/^#####\s+(.+)$/gm,  '<h5>$1</h5>');
    t = t.replace(/^####\s+(.+)$/gm,   '<h4>$1</h4>');
    t = t.replace(/^###\s+(.+)$/gm,    '<h3>$1</h3>');
    t = t.replace(/^##\s+(.+)$/gm,     '<h2>$1</h2>');
    t = t.replace(/^#\s+(.+)$/gm,      '<h1>$1</h1>');

    // 4. Separador
    t = t.replace(/^---+$/gm, '<hr>');

    // 5. Cita
    t = t.replace(/^&gt;\s+(.+)$/gm, '<blockquote>$1</blockquote>');

    // 6. Listas
    t = t.replace(/^[-*]\s+(.+)$/gm,   '<li>$1</li>');
    t = t.replace(/^\d+\.\s+(.+)$/gm,  '<li>$1</li>');
    // Agrupar li consecutivos
    t = t.replace(/(<li>[\s\S]*?<\/li>\n?)+/g, m => `<ul>${m}</ul>`);

    // 7. Formato inline
    t = t.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    t = t.replace(/\*\*(.+?)\*\*/g,     '<strong>$1</strong>');
    t = t.replace(/\*(.+?)\*/g,         '<em>$1</em>');
    t = t.replace(/~~(.+?)~~/g,         '<s>$1</s>');
    t = t.replace(/==(.+?)==/g,         '<mark>$1</mark>');
    t = t.replace(/`([^`]+)`/g,         '<code>$1</code>');
    t = t.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

    // 8. Párrafos: líneas que no son bloques HTML
    const BLOQUE_HTML = /^<(h[1-6]|ul|ol|li|blockquote|pre|hr|table)/;
    t = t.split('\n').map(linea => {
        const l = linea.trim();
        if (!l) return '';
        if (BLOQUE_HTML.test(l) || l.startsWith('\x00BLOQUE')) return l;
        return `<p>${l}</p>`;
    }).join('\n');

    // 9. Restaurar bloques de código
    t = t.replace(/\x00BLOQUE(\d+)\x00/g, (_, i) => bloques_codigo[+i]);

    return t;
}

function renderizar_markdown(contenido) {
    const div = document.getElementById('md-preview');
    if (!div) return;
    try {
        div.innerHTML = md_render(contenido);
    } catch (e) {
        div.textContent = contenido || '';
    }
}

// ================================================================
// Asistente Gemini (panel rápido)
// ================================================================
function contexto_actual() {
    if (!nota_actual || idx_pestana < 0) return { texto: '', tipo: 'texto', lenguaje: null };
    const p = nota_actual.pestanas[idx_pestana];
    if (p.tipo === 'nota' && wysiwyg_editor) {
        const sel = window.getSelection()?.toString() || '';
        const tmp = document.createElement('div');
        tmp.innerHTML = wysiwyg_editor.innerHTML;
        const texto_plano = tmp.textContent || tmp.innerText || '';
        return { texto: sel || texto_plano, tipo: p.tipo, lenguaje: null };
    }
    const sel = vista_editor ? vista_editor.state.sliceDoc(vista_editor.state.selection.main.from, vista_editor.state.selection.main.to) : '';
    return { texto: sel || (vista_editor?.state.doc.toString() ?? ''), tipo: p.tipo, lenguaje: p.lenguaje };
}

async function consultar_ia() {
    const pregunta = document.getElementById('input-ia').value.trim();
    if (!pregunta) return;
    document.getElementById('input-ia').value = '';
    msg_ia(pregunta, 'usuario', 'historial-ia');
    const { texto, tipo } = contexto_actual();
    const sp = spinner_ia('historial-ia');
    try {
        const r = await api('POST', '/ia/consulta', { consulta: pregunta, contexto: texto || null, tipo_pestana: tipo });
        sp.remove(); msg_ia(r.respuesta, 'asistente', 'historial-ia');
    } catch (e) { sp.remove(); msg_ia('Error: ' + e.message, 'error', 'historial-ia'); }
}

async function corregir_ia() {
    const { texto } = contexto_actual();
    if (!texto.trim()) { toast('Sin texto para corregir', 'error'); return; }
    msg_ia('Corrigiendo texto...', 'usuario', 'historial-ia');
    const sp = spinner_ia('historial-ia');
    try {
        const r = await api('POST', '/ia/corregir', { texto });
        sp.remove(); msg_ia('**Texto corregido:**\n\n' + r.texto_corregido, 'asistente', 'historial-ia');
    } catch (e) { sp.remove(); msg_ia('Error: ' + e.message, 'error', 'historial-ia'); }
}

async function solicitar_autocomplete() {
    if (!vista_editor || !nota_actual || idx_pestana < 0) return;
    const p   = nota_actual.pestanas[idx_pestana];
    const pos = vista_editor.state.selection.main.head;
    const doc = vista_editor.state.doc.toString();
    try {
        const r = await api('POST', '/ia/autocompletar', { texto: doc, cursor_pos: pos, tipo_pestana: p.tipo, lenguaje: p.lenguaje });
        if (r.sugerencia && autocomplete_on) {
            sugerencia_pend = r.sugerencia;
            toast(`Tab para aceptar: "${r.sugerencia.slice(0,40)}${r.sugerencia.length>40?'...':''}"`, '');
        }
    } catch (_) {}
}

function aceptar_sugerencia() {
    if (!sugerencia_pend || !vista_editor) return;
    const pos = vista_editor.state.selection.main.head;
    vista_editor.dispatch({ changes: { from: pos, insert: sugerencia_pend } });
    sugerencia_pend = null;
}

// ================================================================
// Agente Claude (panel conversacional)
// ================================================================
async function enviar_agente() {
    const texto = document.getElementById('input-agente').value.trim();
    if (!texto) return;
    document.getElementById('input-agente').value = '';
    msg_ia(texto, 'usuario', 'historial-agente');
    mensajes_agente.push({ role: 'user', content: texto });

    const est = document.getElementById('estado-agente');
    const btn = document.getElementById('btn-enviar-agente');
    est.textContent = 'Pensando...'; btn.disabled = true;

    const sp = spinner_ia('historial-agente');
    try {
        const r = await api('POST', '/chat', { messages: mensajes_agente });
        sp.remove();
        mensajes_agente = r.messages;
        msg_ia(r.respuesta, 'asistente', 'historial-agente');
        // Recargar notas si el agente pudo haber creado/modificado alguna
        await cargar_notas();
        await cargar_areas_y_tags();
    } catch (e) {
        sp.remove(); msg_ia('Error: ' + e.message, 'error', 'historial-agente');
    } finally {
        est.textContent = ''; btn.disabled = false;
    }
}

function nueva_conversacion() {
    mensajes_agente = [];
    document.getElementById('historial-agente').innerHTML = '';
    toast('Nueva conversacion iniciada', '');
}

// ================================================================
// Historial de versiones
// ================================================================
function mostrar_historial() {
    if (!nota_actual) return;
    const hist = nota_actual.historial ?? [];
    const cuerpo = document.getElementById('cuerpo-historial');
    if (!hist.length) {
        cuerpo.innerHTML = '<p style="padding:24px;text-align:center;color:var(--text-muted);">Sin versiones aun.</p>';
    } else {
        cuerpo.innerHTML = [...hist].reverse().map((v, ri) => {
            const oi = hist.length - 1 - ri;
            return `<div class="item-historial">
                <div><div class="historial-titulo">${escapar(v.titulo||'Sin titulo')}</div>
                <div class="historial-fecha">${formatear_fecha_completa(v.timestamp)}</div></div>
                <button class="btn-restaurar" data-idx="${oi}">Restaurar</button></div>`;
        }).join('');
        cuerpo.querySelectorAll('.btn-restaurar').forEach(b =>
            b.addEventListener('click', () => restaurar_version(parseInt(b.dataset.idx)))
        );
    }
    document.getElementById('modal-historial').classList.remove('hidden');
}

function restaurar_version(i) {
    const v = nota_actual.historial[i];
    if (!confirm(`Restaurar version del ${formatear_fecha_completa(v.timestamp)}?`)) return;
    try {
        nota_actual.pestanas = JSON.parse(v.pestanas);
        nota_actual.titulo = v.titulo;
        document.getElementById('titulo-nota').value = nota_actual.titulo;
        idx_pestana = 0; renderizar_pestanas(); construir_layout(0); programar_guardado();
        cerrar_historial(); toast('Version restaurada', 'exito');
    } catch (e) { toast('Error: ' + e.message, 'error'); }
}

function cerrar_historial() { document.getElementById('modal-historial').classList.add('hidden'); }

// ================================================================
// Popup nueva pestaña
// ================================================================
function mostrar_popup(boton) {
    const popup = document.getElementById('popup-nueva-pestana');
    const r = boton.getBoundingClientRect();
    popup.style.top = (r.bottom + 4) + 'px'; popup.style.left = r.left + 'px';
    popup.innerHTML = TIPOS_PESTANA.map(t => `
        <button class="popup-opcion" data-tipo="${t.tipo}">
            <span>${t.icono}</span>${t.label}</button>`).join('');
    popup.classList.remove('hidden');
    popup.querySelectorAll('.popup-opcion').forEach(b =>
        b.addEventListener('click', () => { agregar_pestana(b.dataset.tipo); popup.classList.add('hidden'); })
    );
}

// ================================================================
// Helpers UI
// ================================================================
function msg_ia(texto, tipo, cont_id) {
    const c = document.getElementById(cont_id);
    const d = document.createElement('div');
    d.className = `msg-ia msg-${tipo}`;
    d.innerHTML = tipo === 'usuario' ? escapar(texto) : formatear_md(texto);
    c.appendChild(d); c.scrollTop = c.scrollHeight; return d;
}

function spinner_ia(cont_id) {
    const c = document.getElementById(cont_id);
    const d = document.createElement('div');
    d.className = 'msg-ia msg-asistente';
    d.innerHTML = '<span class="spinner-ia"></span>Pensando...';
    c.appendChild(d); c.scrollTop = c.scrollHeight; return d;
}

function escapar(s) {
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function formatear_fecha(iso) {
    if (!iso) return '';
    const d = new Date(iso), h = new Date(), a = new Date(); a.setDate(h.getDate()-1);
    if (d.toDateString()===h.toDateString()) return 'Hoy ' + d.toLocaleTimeString('es',{hour:'2-digit',minute:'2-digit'});
    if (d.toDateString()===a.toDateString()) return 'Ayer';
    return d.toLocaleDateString('es',{day:'2-digit',month:'short'});
}

function formatear_fecha_completa(iso) {
    if (!iso) return '';
    return new Date(iso).toLocaleString('es',{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'});
}

function formatear_md(texto) {
    if (window.marked) { try { return window.marked.parse(texto); } catch(_) {} }
    let h = escapar(texto);
    h = h.replace(/```[\s\S]*?```/g, m => `<pre>${m.slice(3,-3).replace(/^\w+\n/,'')}</pre>`);
    h = h.replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>');
    h = h.replace(/`([^`]+)`/g,'<code>$1</code>');
    h = h.replace(/\n/g,'<br>');
    return h;
}

function toast(msg, tipo='') {
    const zona = document.getElementById('zona-toasts');
    const e = document.createElement('div');
    e.className = `toast ${tipo}`; e.textContent = msg;
    zona.appendChild(e); setTimeout(() => e.remove(), 2700);
}

// ================================================================
// Registro de eventos
// ================================================================
function registrar_eventos() {
    // Login
    document.getElementById('form-login').addEventListener('submit', async e => {
        e.preventDefault();
        const btn = document.querySelector('.btn-login');
        const err = document.getElementById('error-login');
        btn.disabled = true;
        try {
            await hacer_login(document.getElementById('input-usuario').value, document.getElementById('input-contrasena').value);
            err.classList.add('hidden');
        } catch (ex) { err.textContent = ex.message; err.classList.remove('hidden'); }
        finally { btn.disabled = false; btn.textContent = 'Entrar'; }
    });

    document.getElementById('btn-logout').addEventListener('click', hacer_logout);
    document.getElementById('btn-nueva-nota').addEventListener('click', crear_nota);
    document.getElementById('btn-eliminar-nota').addEventListener('click', eliminar_nota_actual);

    // Título
    document.getElementById('titulo-nota').addEventListener('input', e => {
        if (nota_actual) { nota_actual.titulo = e.target.value; programar_guardado(); }
    });

    // Área
    document.getElementById('selector-area').addEventListener('change', e => {
        if (nota_actual) { nota_actual.area = e.target.value; programar_guardado(); }
    });

    // Tags input
    document.getElementById('input-tag').addEventListener('keydown', e => {
        if ((e.key === 'Enter' || e.key === ',') && nota_actual) {
            e.preventDefault();
            agregar_tag(e.target.value); e.target.value = '';
        }
    });

    // Export
    document.getElementById('btn-exportar-md').addEventListener('click', exportar_markdown);
    document.getElementById('btn-exportar-json').addEventListener('click', exportar_json);

    // Pestañas
    document.getElementById('btn-nueva-pestana').addEventListener('click', e => { mostrar_popup(e.currentTarget); e.stopPropagation(); });
    document.addEventListener('click', () => document.getElementById('popup-nueva-pestana').classList.add('hidden'));

    // Historial
    document.getElementById('btn-historial').addEventListener('click', mostrar_historial);
    ['btn-cerrar-historial','btn-cerrar-historial-footer'].forEach(id =>
        document.getElementById(id).addEventListener('click', cerrar_historial));
    document.getElementById('overlay-historial').addEventListener('click', e => { if (e.target===e.currentTarget) cerrar_historial(); });

    // Panel asistente Gemini
    document.getElementById('btn-asistente').addEventListener('click', () => {
        document.getElementById('panel-asistente').classList.toggle('hidden');
        document.getElementById('panel-agente').classList.add('hidden');
    });
    document.getElementById('btn-cerrar-asistente').addEventListener('click', () => document.getElementById('panel-asistente').classList.add('hidden'));
    document.getElementById('btn-consultar').addEventListener('click', consultar_ia);
    document.getElementById('btn-corregir').addEventListener('click', corregir_ia);
    document.getElementById('input-ia').addEventListener('keydown', e => { if (e.key==='Enter'&&!e.shiftKey){e.preventDefault();consultar_ia();} });
    document.getElementById('toggle-autocomplete').addEventListener('change', e => {
        autocomplete_on = e.target.checked; if (!autocomplete_on) sugerencia_pend = null;
        toast(autocomplete_on ? 'Autocompletado activado' : 'Desactivado', '');
    });

    // Panel agente Claude
    document.getElementById('btn-agente').addEventListener('click', () => {
        document.getElementById('panel-agente').classList.toggle('hidden');
        document.getElementById('panel-asistente').classList.add('hidden');
    });
    document.getElementById('btn-cerrar-agente').addEventListener('click', () => document.getElementById('panel-agente').classList.add('hidden'));
    document.getElementById('btn-enviar-agente').addEventListener('click', enviar_agente);
    document.getElementById('btn-nueva-conv').addEventListener('click', nueva_conversacion);
    document.getElementById('input-agente').addEventListener('keydown', e => { if (e.key==='Enter'&&!e.shiftKey){e.preventDefault();enviar_agente();} });

    // Ctrl+S → guardar inmediatamente
    document.addEventListener('keydown', e => {
        if ((e.ctrlKey || e.metaKey) && e.key === 's') {
            e.preventDefault();
            if (nota_actual) guardar_nota();
        }
    });

    // Tab → aceptar sugerencia
    document.addEventListener('keydown', e => {
        if (e.key==='Tab' && sugerencia_pend &&
            document.activeElement!==document.getElementById('input-ia') &&
            document.activeElement!==document.getElementById('input-agente') &&
            document.activeElement!==document.getElementById('titulo-nota')) {
            e.preventDefault(); aceptar_sugerencia();
        }
    });

    // Guardar antes de cerrar/recargar (fetch con keepalive para que complete tras el unload)
    window.addEventListener('beforeunload', () => {
        if (!nota_actual || !token) return;
        guardar_contenido_editor_activo();
        fetch(`/notas/${nota_actual.id}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
            body: JSON.stringify({ titulo: nota_actual.titulo, pestanas: nota_actual.pestanas, area: nota_actual.area || '', tags: nota_actual.tags || [] }),
            keepalive: true
        });
    });

    // Búsqueda full-text con debounce
    document.getElementById('input-buscar').addEventListener('input', () => {
        clearTimeout(timer_buscar);
        timer_buscar = setTimeout(buscar_notas_con_filtros, 350);
    });

    // Filtro de área
    document.getElementById('filtro-area')?.addEventListener('change', buscar_notas_con_filtros);

    // Toggle filtros
    document.getElementById('btn-toggle-filtros').addEventListener('click', () => {
        const f = document.getElementById('sidebar-filtros');
        const btn = document.getElementById('btn-toggle-filtros');
        f.classList.toggle('hidden');
        btn.classList.toggle('activo');
    });

    // Toggle sidebar — el botón está dentro del sidebar
    document.getElementById('btn-toggle-sidebar').addEventListener('click', () => {
        const sidebar   = document.getElementById('sidebar');
        const colapsado = sidebar.classList.toggle('colapsado');
        const btn       = document.getElementById('btn-toggle-sidebar');
        btn.title = colapsado ? 'Mostrar notas' : 'Ocultar notas';
        // La rotación la maneja CSS con #sidebar.colapsado #btn-toggle-sidebar
    });

    // Cerrar menú flotante WYSIWYG al hacer clic fuera
    document.addEventListener('mousedown', e => {
        if (_wys_menu && !_wys_menu.classList.contains('hidden')) {
            if (!_wys_menu.contains(e.target) && !e.target.closest('.toolbar-dropdown-btn')) {
                _wys_menu.classList.add('hidden');
            }
        }
    });

    // Limpiar filtros
    document.getElementById('btn-limpiar-filtros').addEventListener('click', () => {
        document.getElementById('filtro-area').value = '';
        document.getElementById('input-buscar').value = '';
        tags_filtro_activo = null;
        document.querySelectorAll('.filtro-tag-chip').forEach(c => c.classList.remove('activo'));
        cargar_notas();
    });
}

// ================================================================
// Arranque
// ================================================================
registrar_eventos();

if (token) {
    api('GET', '/notas')
        .then(notas => { todas_las_notas = notas; return cargar_dependencias(); })
        .then(() => { crear_editor(); mostrar_app(); })
        .catch(() => mostrar_login());
} else {
    mostrar_login();
    cargar_dependencias().catch(() => {});
}
