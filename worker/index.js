/**
 * Calculadora IMSS en Cloudflare Workers.
 *
 * Sirve la página (client/dist) y las APIs de cálculo, sin servidor propio.
 * Solo incluye lo que funciona sin guardar datos: calculadoras, tablas del IMSS
 * y base de conocimiento. El CRM, los canales (WhatsApp, Telegram, llamadas),
 * Stripe y el panel de administración siguen en el servidor Node (server/index.js).
 */
import { calcularModalidad40, validarElegibilidadMod40 } from '../server/calculadora.js';
import { calcularModalidad10, CLASES_RIESGO, obtenerDivisiones, PERIODOS, LIMITES_SALARIO } from '../server/calculadora-mod10.js';
import { calcularModalidad33, GRUPOS_EDAD } from '../server/calculadora-mod33.js';
import { calcularTrabajadorasHogar, obtenerInfoTrabajadorasHogar } from '../server/calculadora-trabajadoras-hogar.js';
import { FLUJO_DIAGNOSTICO } from '../server/rag/agent-prompt.js';
import { LEY_SEGURO_SOCIAL, PREGUNTAS_FRECUENTES, buscarEnBaseConocimiento } from '../server/rag/knowledge-base.js';
import { uma, salariosMinimos, cuotasImss, pensionLey73, inpc } from '../server/datos.js';
import datosOperativos from '../knowledge-base/operativa/cuotas-imss-2025.json' with { type: 'json' };
import PAGINA from './pagina.generated.js';

// Archivos de la página (client/dist) ya decodificados, listos para responder
const ARCHIVOS = new Map(
  Object.entries(PAGINA).map(([ruta, { tipo, b64 }]) => [
    ruta,
    { tipo, cuerpo: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) }
  ])
);

function servirPagina(request, path) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('método no permitido', { status: 405 });
  }
  const archivo = ARCHIVOS.get(path === '/' ? '/index.html' : path);
  // Rutas desconocidas sin extensión van a la página (aplicación de una sola página)
  const usar = archivo || (!/\.[a-z0-9]+$/i.test(path) ? ARCHIVOS.get('/index.html') : null);
  if (!usar) return new Response('no encontrado', { status: 404 });
  const inmutable = path.startsWith('/assets/');
  return new Response(request.method === 'HEAD' ? null : usar.cuerpo, {
    headers: {
      'content-type': usar.tipo,
      'cache-control': inmutable ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
      'x-content-type-options': 'nosniff'
    }
  });
}

const MAX_CUERPO = 64 * 1024;

const json = (datos, status = 200) =>
  new Response(JSON.stringify(datos), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });

async function leerCuerpo(request) {
  const texto = await request.text();
  if (texto.length > MAX_CUERPO) throw new Error('Solicitud demasiado grande');
  if (!texto) return {};
  try {
    return JSON.parse(texto);
  } catch {
    throw new Error('JSON inválido');
  }
}

// Ejecuta una calculadora y responde con el mismo formato que el servidor Node
async function calcular(request, fn) {
  try {
    const datos = await leerCuerpo(request);
    return json({ success: true, data: fn(datos) });
  } catch (error) {
    return json({ success: false, error: error.message }, 400);
  }
}

// ---- Lecturas equivalentes a server/database.js (solo lectura) ----
function obtenerUMA(año = null) {
  const clave = año || uma.vigente;
  return uma.historico[clave] || uma.historico[uma.vigente];
}

function obtenerSalarioMinimo(año = null, zona = 'general') {
  const clave = año || salariosMinimos.vigente;
  const s = salariosMinimos.historico[clave] || salariosMinimos.historico[salariosMinimos.vigente];
  return s[zona] || s.general;
}

function obtenerResumenDatos() {
  return {
    uma: obtenerUMA(),
    salarioMinimo: {
      general: obtenerSalarioMinimo(null, 'general'),
      frontera: obtenerSalarioMinimo(null, 'frontera')
    },
    cuotasModalidad40: cuotasImss.modalidad_40,
    cuotasModalidad10: cuotasImss.modalidad_10,
    factoresPension: pensionLey73,
    ultimaActualizacion: {
      uma: uma._ultima_actualizacion,
      salarios: salariosMinimos._ultima_actualizacion,
      inpc: inpc._ultima_actualizacion
    }
  };
}

function generarTablaSemanas() {
  const descripcion = (semanas) => {
    const años = Math.floor(semanas / 52);
    if (semanas < 500) return `${años} años - No cumple mínimo`;
    if (semanas < 1000) return `${años} años - Pensión básica`;
    if (semanas < 1500) return `${años} años - Pensión media`;
    return `${años} años - Pensión alta`;
  };
  const tabla = [];
  for (let semanas = 500; semanas <= 2500; semanas += 52) {
    let porcentaje;
    if (semanas <= 500) porcentaje = 0;
    else if (semanas <= 1000) porcentaje = ((semanas - 500) / 52) * 1.25;
    else if (semanas <= 1250) porcentaje = 12.019 + ((semanas - 1000) / 52) * 1.5;
    else if (semanas <= 1500) porcentaje = 19.231 + ((semanas - 1250) / 52) * 1.75;
    else porcentaje = 27.404 + ((semanas - 1500) / 52) * 2.0;
    tabla.push({
      semanas,
      porcentaje: Math.min(parseFloat(porcentaje.toFixed(3)), 100),
      descripcion: descripcion(semanas)
    });
  }
  return tabla;
}

function datosReferencia() {
  const uma2025 = datosOperativos?.uma?.['2025']?.diario || 113.14;
  return {
    uma2024: datosOperativos?.uma?.['2024']?.diario || 108.57,
    uma2025,
    salarioMinimoTopado: 25 * uma2025,
    porcentajeCuota: 10.075,
    semanasMinimas: 500,
    edadMinimaPension: 60,
    factoresPorEdad: datosOperativos?.factores_edad_pension_ley73 || {
      60: 0.75, 61: 0.8, 62: 0.85, 63: 0.9, 64: 0.95, 65: 1.0
    },
    cuotasDesglose: datosOperativos?.cuotas_modalidad_40?.desglose || {},
    incrementosCesantia: datosOperativos?.incrementos_cesantia_vejez || {}
  };
}

// ---- Rutas ----
const POST = {
  '/api/calcular': (r) => calcular(r, calcularModalidad40),
  '/api/calcular-mod10': (r) => calcular(r, calcularModalidad10),
  '/api/calcular-mod33': (r) => calcular(r, calcularModalidad33),
  '/api/calcular-trabajadoras-hogar': (r) => calcular(r, calcularTrabajadorasHogar),
  '/api/validar-elegibilidad-mod40': (r) => calcular(r, validarElegibilidadMod40),
  '/api/rag/buscar': async (r) => {
    let cuerpo;
    try {
      cuerpo = await leerCuerpo(r);
    } catch (e) {
      return json({ error: e.message }, 400);
    }
    const consulta = typeof cuerpo.consulta === 'string' ? cuerpo.consulta.slice(0, 500) : '';
    if (!consulta) return json({ error: 'Se requiere una consulta' }, 400);
    const resultados = buscarEnBaseConocimiento(consulta);
    return json({ consulta, resultados, total: resultados.length });
  },
  '/api/chat': () =>
    json({
      mensaje: 'El servicio de IA no está disponible. Por favor usa la calculadora directa.',
      error: 'IA no configurada'
    })
};

const GET = {
  '/health': () => json({ status: 'ok', plataforma: 'cloudflare-workers' }),
  '/api/clases-riesgo': () => json(CLASES_RIESGO),
  '/api/divisiones': () => {
    const d = obtenerDivisiones();
    return d ? json(d) : json({ error: 'No se pudieron cargar las divisiones' }, 500);
  },
  '/api/periodos-pago': () => json(PERIODOS),
  '/api/limites-salario': () => json(LIMITES_SALARIO),
  '/api/grupos-edad-mod33': () => json(GRUPOS_EDAD),
  '/api/trabajadoras-hogar/info': () => json(obtenerInfoTrabajadorasHogar()),
  '/api/rag/faqs': () => json(PREGUNTAS_FRECUENTES),
  '/api/agente/flujo': () => json(FLUJO_DIAGNOSTICO),
  '/api/datos-referencia': () => json(datosReferencia()),
  '/api/tabla-semanas': () => json(generarTablaSemanas()),
  '/api/ley': () => json(LEY_SEGURO_SOCIAL),
  '/api/db/resumen': () => json(obtenerResumenDatos()),
  '/api/db/uma': (r, url) => json(obtenerUMA(url.searchParams.get('año'))),
  '/api/db/salarios': (r, url) => {
    const año = url.searchParams.get('año');
    return json({
      general: obtenerSalarioMinimo(año, 'general'),
      frontera: obtenerSalarioMinimo(año, 'frontera')
    });
  }
};

function rutaConParametro(path) {
  let m = path.match(/^\/api\/divisiones\/([^/]+)$/);
  if (m) {
    const d = obtenerDivisiones();
    if (!d) return json({ error: 'No se pudieron cargar las divisiones' }, 500);
    const division = d.divisiones.find((x) => x.codigo === decodeURIComponent(m[1]));
    return division ? json(division) : json({ error: 'División no encontrada' }, 404);
  }
  m = path.match(/^\/api\/rag\/articulo\/([^/]+)$/);
  if (m) {
    const clave = decodeURIComponent(m[1]);
    const articulo = Object.hasOwn(LEY_SEGURO_SOCIAL, clave) ? LEY_SEGURO_SOCIAL[clave] : null;
    return articulo ? json(articulo) : json({ error: 'Artículo no encontrado' }, 404);
  }
  return null;
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (path === '/health' || path.startsWith('/api/')) {
      if (request.method === 'GET') {
        const h = GET[path];
        if (h) return h(request, url);
        const r = rutaConParametro(path);
        if (r) return r;
      } else if (request.method === 'POST') {
        const h = POST[path];
        if (h) return h(request, url);
      }
      return json({ error: 'Esta función no está disponible en la versión de Cloudflare' }, 404);
    }

    // Todo lo demás es la página (archivos de client/dist)
    return servirPagina(request, path);
  }
};
