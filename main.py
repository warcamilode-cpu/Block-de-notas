from fastapi import FastAPI, Depends, HTTPException, Header, Query
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from pydantic import BaseModel
from typing import Optional
from pathlib import Path
from datetime import datetime, timedelta
import uuid
import json
import os
import subprocess
import sys
import re
from dotenv import load_dotenv
from google import genai
import anthropic as anthropic_sdk

_ansi_escape = re.compile(r'\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])')

BASE_DIR = Path(__file__).parent
load_dotenv(BASE_DIR / '.env', override=True)

app = FastAPI(title="Gestor de Notas")

@app.middleware("http")
async def no_cache_middleware(request, call_next):
    response = await call_next(request)
    if request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
        response.headers["Pragma"] = "no-cache"
    return response

# Configuración
APP_USER            = os.getenv("APP_USER", "admin")
APP_PASSWORD        = os.getenv("APP_PASSWORD", "admin")
GEMINI_API_KEY      = os.getenv("GEMINI_API_KEY", "")
GEMINI_MODEL        = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")
ANTHROPIC_API_KEY   = os.getenv("ANTHROPIC_API_KEY", "")
ANTHROPIC_MODEL     = os.getenv("ANTHROPIC_MODEL", "claude-sonnet-4-6")
TOKEN_EXPIRY_HOURS  = int(os.getenv("TOKEN_EXPIRY_HOURS", "24"))

NOTAS_DIR = BASE_DIR / "notas"
NOTAS_DIR.mkdir(exist_ok=True)

tokens_activos: dict[str, datetime] = {}

HEADERS_NO_CACHE = {
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "Pragma": "no-cache",
}

# ── Modelos ──────────────────────────────────────────────────────────────────

class LoginRequest(BaseModel):
    usuario: str
    contrasena: str

class Pestana(BaseModel):
    tipo: str
    lenguaje: Optional[str] = None
    contenido: str = ""
    nombre: Optional[str] = None

class NotaCreate(BaseModel):
    titulo: str
    pestanas: list[Pestana] = []
    area: str = ""
    tags: list[str] = []

class NotaUpdate(BaseModel):
    titulo: Optional[str] = None
    pestanas: Optional[list[Pestana]] = None
    area: Optional[str] = None
    tags: Optional[list[str]] = None

class ConsultaIA(BaseModel):
    consulta: str
    contexto: Optional[str] = None
    tipo_pestana: Optional[str] = None

class CorreccionIA(BaseModel):
    texto: str

class AutocompletarIA(BaseModel):
    texto: str
    cursor_pos: int
    tipo_pestana: Optional[str] = None
    lenguaje: Optional[str] = None

class MensajeChat(BaseModel):
    role: str
    content: str | list

class ChatRequest(BaseModel):
    messages: list[dict]

class EjecutarRequest(BaseModel):
    codigo: str
    lenguaje: str = "python"

# ── Helpers ───────────────────────────────────────────────────────────────────

def verificar_token(authorization: str = Header(...)):
    if not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Token inválido")
    token = authorization[7:]
    if token not in tokens_activos:
        raise HTTPException(status_code=401, detail="Token inválido o expirado")
    if datetime.now() > tokens_activos[token]:
        del tokens_activos[token]
        raise HTTPException(status_code=401, detail="Token expirado")
    return token

def leer_nota(nota_id: str) -> dict:
    ruta = NOTAS_DIR / f"{nota_id}.json"
    if not ruta.exists():
        raise HTTPException(status_code=404, detail="Nota no encontrada")
    with open(ruta, encoding="utf-8") as f:
        return json.load(f)

def guardar_nota_archivo(nota: dict):
    ruta = NOTAS_DIR / f"{nota['id']}.json"
    with open(ruta, "w", encoding="utf-8") as f:
        json.dump(nota, f, ensure_ascii=False, indent=2)

def gemini_generar(prompt: str) -> str:
    if not GEMINI_API_KEY:
        raise HTTPException(status_code=503, detail="GEMINI_API_KEY no configurada en .env")
    cliente = genai.Client(api_key=GEMINI_API_KEY)
    respuesta = cliente.models.generate_content(model=GEMINI_MODEL, contents=prompt)
    return respuesta.text

def _nota_resumen(nota: dict) -> dict:
    return {
        "id": nota["id"],
        "titulo": nota.get("titulo", ""),
        "area": nota.get("area", ""),
        "tags": nota.get("tags", []),
        "creado": nota.get("creado", ""),
        "modificado": nota.get("modificado", ""),
        "num_pestanas": len(nota.get("pestanas", [])),
    }

def _buscar_en_nota(nota: dict, q: str) -> bool:
    q_lower = q.lower()
    if q_lower in nota.get("titulo", "").lower():
        return True
    if q_lower in nota.get("area", "").lower():
        return True
    for tag in nota.get("tags", []):
        if q_lower in tag.lower():
            return True
    for p in nota.get("pestanas", []):
        if q_lower in p.get("contenido", "").lower():
            return True
    return False

# ── Auth ──────────────────────────────────────────────────────────────────────

@app.post("/auth/login")
async def login(datos: LoginRequest):
    if datos.usuario != APP_USER or datos.contrasena != APP_PASSWORD:
        raise HTTPException(status_code=401, detail="Credenciales incorrectas")
    token = str(uuid.uuid4())
    tokens_activos[token] = datetime.now() + timedelta(hours=TOKEN_EXPIRY_HOURS)
    return {"token": token, "expira_en_horas": TOKEN_EXPIRY_HOURS}

@app.post("/auth/logout")
async def logout(token: str = Depends(verificar_token)):
    tokens_activos.pop(token, None)
    return {"mensaje": "Sesión cerrada"}

# ── Notas ─────────────────────────────────────────────────────────────────────

@app.get("/notas")
async def listar_notas(
    q: Optional[str] = Query(None),
    area: Optional[str] = Query(None),
    tag: Optional[str] = Query(None),
    token: str = Depends(verificar_token),
):
    notas = []
    archivos = sorted(NOTAS_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    for archivo in archivos:
        try:
            with open(archivo, encoding="utf-8") as f:
                nota = json.load(f)
            # Filtros
            if q and not _buscar_en_nota(nota, q):
                continue
            if area and nota.get("area", "").lower() != area.lower():
                continue
            if tag and tag.lower() not in [t.lower() for t in nota.get("tags", [])]:
                continue
            notas.append(_nota_resumen(nota))
        except Exception:
            pass
    return notas

@app.get("/notas/{nota_id}")
async def obtener_nota(nota_id: str, token: str = Depends(verificar_token)):
    return leer_nota(nota_id)

@app.post("/notas", status_code=201)
async def crear_nota(datos: NotaCreate, token: str = Depends(verificar_token)):
    ahora = datetime.now().isoformat()
    nota = {
        "id": str(uuid.uuid4()),
        "titulo": datos.titulo,
        "area": datos.area,
        "tags": datos.tags,
        "creado": ahora,
        "modificado": ahora,
        "pestanas": [p.model_dump() for p in datos.pestanas],
        "historial": [],
    }
    guardar_nota_archivo(nota)
    return nota

@app.put("/notas/{nota_id}")
async def actualizar_nota(nota_id: str, datos: NotaUpdate, token: str = Depends(verificar_token)):
    nota = leer_nota(nota_id)
    snapshot = {
        "timestamp": nota["modificado"],
        "titulo": nota.get("titulo", ""),
        "pestanas": json.dumps(nota.get("pestanas", []), ensure_ascii=False),
    }
    historial = nota.get("historial", [])
    historial.append(snapshot)
    if len(historial) > 20:
        historial = historial[-20:]

    if datos.titulo    is not None: nota["titulo"]   = datos.titulo
    if datos.pestanas  is not None: nota["pestanas"] = [p.model_dump() for p in datos.pestanas]
    if datos.area      is not None: nota["area"]     = datos.area
    if datos.tags      is not None: nota["tags"]     = datos.tags

    nota["modificado"] = datetime.now().isoformat()
    nota["historial"]  = historial
    guardar_nota_archivo(nota)
    return nota

@app.delete("/notas/{nota_id}")
async def eliminar_nota(nota_id: str, token: str = Depends(verificar_token)):
    ruta = NOTAS_DIR / f"{nota_id}.json"
    if not ruta.exists():
        raise HTTPException(status_code=404, detail="Nota no encontrada")
    ruta.unlink()
    return {"mensaje": "Nota eliminada"}

@app.get("/notas-areas")
async def listar_areas(token: str = Depends(verificar_token)):
    areas = set()
    for archivo in NOTAS_DIR.glob("*.json"):
        try:
            with open(archivo, encoding="utf-8") as f:
                nota = json.load(f)
            if area := nota.get("area", ""):
                areas.add(area)
        except Exception:
            pass
    return sorted(areas)

@app.get("/notas-tags")
async def listar_tags(token: str = Depends(verificar_token)):
    tags: set[str] = set()
    for archivo in NOTAS_DIR.glob("*.json"):
        try:
            with open(archivo, encoding="utf-8") as f:
                nota = json.load(f)
            tags.update(nota.get("tags", []))
        except Exception:
            pass
    return sorted(tags)

# ── IA (Gemini) ───────────────────────────────────────────────────────────────

@app.post("/ia/consulta")
async def consulta_ia(datos: ConsultaIA, token: str = Depends(verificar_token)):
    partes = []
    if datos.contexto:
        partes.append(f"Contexto ({datos.tipo_pestana or 'texto'}):\n```\n{datos.contexto}\n```\n")
    partes.append(f"Consulta: {datos.consulta}")
    return {"respuesta": gemini_generar("\n".join(partes))}

@app.post("/ia/corregir")
async def corregir_ia(datos: CorreccionIA, token: str = Depends(verificar_token)):
    prompt = (
        "Corrige la ortografía y redacción del siguiente texto. "
        "Devuelve SOLO el texto corregido, sin explicaciones.\n\n"
        f"Texto:\n{datos.texto}"
    )
    return {"texto_corregido": gemini_generar(prompt)}

@app.post("/ia/autocompletar")
async def autocompletar_ia(datos: AutocompletarIA, token: str = Depends(verificar_token)):
    texto_antes = datos.texto[: datos.cursor_pos]
    tipo = datos.tipo_pestana or "código"
    lang = f" ({datos.lenguaje})" if datos.lenguaje else ""
    prompt = (
        f"Eres un asistente de autocompletado para un editor de {tipo}{lang}. "
        "Sugiere una continuación corta (máximo 1-2 líneas). "
        "Devuelve SOLO la continuación.\n\n"
        f"Texto antes del cursor:\n{texto_antes}"
    )
    return {"sugerencia": gemini_generar(prompt).strip()}

# ── Ejecución de código ───────────────────────────────────────────────────────

@app.post("/ejecutar")
async def ejecutar_codigo(datos: EjecutarRequest, token: str = Depends(verificar_token)):
    if datos.lenguaje not in ("python",):
        raise HTTPException(status_code=400, detail="Solo Python está soportado por ahora")
    try:
        env = {**os.environ, "PYTHONIOENCODING": "utf-8", "TERM": "dumb", "NO_COLOR": "1"}
        result = subprocess.run(
            [sys.executable, "-c", datos.codigo],
            capture_output=True,
            text=True,
            timeout=15,
            cwd=str(BASE_DIR),
            env=env,
        )
        return {
            "stdout":     _ansi_escape.sub("", result.stdout),
            "stderr":     _ansi_escape.sub("", result.stderr),
            "returncode": result.returncode,
        }
    except subprocess.TimeoutExpired:
        return {"stdout": "", "stderr": "⏱ Tiempo de ejecución excedido (límite: 15 s)", "returncode": -1}
    except Exception as e:
        return {"stdout": "", "stderr": str(e), "returncode": -1}

# ── Agente Claude (Tool Use) ──────────────────────────────────────────────────

SYSTEM_AGENTE = """Eres un asistente personal de gestión del conocimiento.
Tienes acceso a las notas del usuario a través de herramientas.
Ayuda a buscar, crear, organizar y entender su conocimiento.
Responde siempre en español. Sé conciso y útil."""

HERRAMIENTAS_AGENTE = [
    {
        "name": "buscar_notas",
        "description": "Busca notas por texto en título, contenido, área o etiquetas. Devuelve lista resumida.",
        "input_schema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Texto a buscar (opcional)"},
                "area":  {"type": "string", "description": "Filtrar por área (opcional)"},
                "tag":   {"type": "string", "description": "Filtrar por etiqueta (opcional)"},
            },
            "required": [],
        },
    },
    {
        "name": "leer_nota",
        "description": "Lee el contenido completo de una nota dado su ID.",
        "input_schema": {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "ID de la nota"},
            },
            "required": ["id"],
        },
    },
    {
        "name": "crear_nota",
        "description": "Crea una nueva nota en el sistema.",
        "input_schema": {
            "type": "object",
            "properties": {
                "titulo":   {"type": "string"},
                "contenido": {"type": "string"},
                "tipo":     {"type": "string", "enum": ["pseudocodigo", "diagrama", "codigo", "nota", "sql"]},
                "area":     {"type": "string"},
                "tags":     {"type": "array", "items": {"type": "string"}},
            },
            "required": ["titulo", "contenido"],
        },
    },
    {
        "name": "actualizar_nota",
        "description": "Actualiza título, área o etiquetas de una nota existente.",
        "input_schema": {
            "type": "object",
            "properties": {
                "id":     {"type": "string"},
                "titulo": {"type": "string"},
                "area":   {"type": "string"},
                "tags":   {"type": "array", "items": {"type": "string"}},
            },
            "required": ["id"],
        },
    },
]

def _tool_buscar_notas(params: dict) -> list:
    q    = params.get("query", "")
    area = params.get("area", "")
    tag  = params.get("tag", "")
    notas = []
    for archivo in sorted(NOTAS_DIR.glob("*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
        try:
            with open(archivo, encoding="utf-8") as f:
                nota = json.load(f)
            if q    and not _buscar_en_nota(nota, q):               continue
            if area and nota.get("area","").lower() != area.lower(): continue
            if tag  and tag.lower() not in [t.lower() for t in nota.get("tags",[])]: continue
            notas.append(_nota_resumen(nota))
        except Exception:
            pass
    return notas

def _tool_leer_nota(params: dict) -> dict:
    ruta = NOTAS_DIR / f"{params['id']}.json"
    if not ruta.exists():
        return {"error": "Nota no encontrada"}
    with open(ruta, encoding="utf-8") as f:
        return json.load(f)

def _tool_crear_nota(params: dict) -> dict:
    ahora = datetime.now().isoformat()
    tipo = params.get("tipo", "nota")
    nota = {
        "id": str(uuid.uuid4()),
        "titulo": params.get("titulo", "Sin título"),
        "area":   params.get("area", ""),
        "tags":   params.get("tags", []),
        "creado": ahora,
        "modificado": ahora,
        "pestanas": [{"tipo": tipo, "lenguaje": None, "contenido": params.get("contenido", "")}],
        "historial": [],
    }
    guardar_nota_archivo(nota)
    return _nota_resumen(nota)

def _tool_actualizar_nota(params: dict) -> dict:
    ruta = NOTAS_DIR / f"{params['id']}.json"
    if not ruta.exists():
        return {"error": "Nota no encontrada"}
    with open(ruta, encoding="utf-8") as f:
        nota = json.load(f)
    if "titulo" in params: nota["titulo"] = params["titulo"]
    if "area"   in params: nota["area"]   = params["area"]
    if "tags"   in params: nota["tags"]   = params["tags"]
    nota["modificado"] = datetime.now().isoformat()
    guardar_nota_archivo(nota)
    return _nota_resumen(nota)

def _ejecutar_tool(nombre: str, params: dict) -> str:
    if nombre == "buscar_notas":   resultado = _tool_buscar_notas(params)
    elif nombre == "leer_nota":    resultado = _tool_leer_nota(params)
    elif nombre == "crear_nota":   resultado = _tool_crear_nota(params)
    elif nombre == "actualizar_nota": resultado = _tool_actualizar_nota(params)
    else: resultado = {"error": f"Herramienta desconocida: {nombre}"}
    return json.dumps(resultado, ensure_ascii=False, default=str)

@app.post("/chat")
async def chat_agente(datos: ChatRequest, token: str = Depends(verificar_token)):
    if not ANTHROPIC_API_KEY:
        raise HTTPException(status_code=503, detail="ANTHROPIC_API_KEY no configurada en .env")

    cliente = anthropic_sdk.AsyncAnthropic(api_key=ANTHROPIC_API_KEY)
    mensajes = [m for m in datos.messages]

    for _ in range(12):
        resp = await cliente.messages.create(
            model=ANTHROPIC_MODEL,
            max_tokens=4096,
            system=SYSTEM_AGENTE,
            tools=HERRAMIENTAS_AGENTE,
            messages=mensajes,
        )

        bloques_serializables = []
        for b in resp.content:
            if b.type == "text":
                bloques_serializables.append({"type": "text", "text": b.text})
            elif b.type == "tool_use":
                bloques_serializables.append({"type": "tool_use", "id": b.id, "name": b.name, "input": b.input})

        if resp.stop_reason == "end_turn":
            texto = "".join(b["text"] for b in bloques_serializables if b["type"] == "text")
            mensajes.append({"role": "assistant", "content": bloques_serializables})
            return {"respuesta": texto, "messages": mensajes}

        if resp.stop_reason == "tool_use":
            mensajes.append({"role": "assistant", "content": bloques_serializables})
            resultados = []
            for b in bloques_serializables:
                if b["type"] == "tool_use":
                    contenido_tool = _ejecutar_tool(b["name"], b["input"])
                    resultados.append({"type": "tool_result", "tool_use_id": b["id"], "content": contenido_tool})
            mensajes.append({"role": "user", "content": resultados})

    raise HTTPException(status_code=500, detail="El agente superó el límite de iteraciones")

# ── Frontend ──────────────────────────────────────────────────────────────────

app.mount("/static", StaticFiles(directory=str(BASE_DIR / "static")), name="static")

@app.get("/{full_path:path}")
async def servir_spa(full_path: str):
    return FileResponse(str(BASE_DIR / "static" / "index.html"), headers=HEADERS_NO_CACHE)
