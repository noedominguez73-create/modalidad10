// Bot de WhatsApp "Asesoría IMSS" (Cloudflare Worker "bot-imss").
// Atiende el número de Asesoría IMSS las 24 horas sin servidor propio: la IA
// (xAI Grok) contesta dudas de Modalidad 10 y llama a la calculadora
// "calculadora-imss" por service binding (env.CALCULADORA) para dar montos.
import SISTEMA from './prompt-sistema.txt';

const GRAPH = 'https://graph.facebook.com/v21.0';
const RUTA = '/webhook/whatsapp';
const MAX_HISTORIAL = 10;
const MAX_ENTRADA = 1000;
const MAX_RONDAS_HERRAMIENTAS = 3;

const HERRAMIENTAS = [
  {
    type: 'function',
    function: {
      name: 'calcular_modalidad10',
      description:
        'Calcula la cuota del IMSS en Modalidad 10 (incorporación voluntaria para trabajadores independientes) con las tablas vigentes. Úsala cuando el cliente quiera saber cuánto pagaría.',
      parameters: {
        type: 'object',
        properties: {
          ingresoMensual: { type: 'number', description: 'Ingreso mensual en pesos mexicanos' },
          zona: {
            type: 'string',
            enum: ['frontera', 'centro'],
            description: 'frontera = franja fronteriza norte (por ejemplo Ciudad Juárez); centro = resto del país'
          },
          claseRiesgo: {
            type: 'string',
            enum: ['I', 'II', 'III', 'IV', 'V'],
            description: 'I oficinas/consultoría, II comercio/restaurantes, III manufactura/transporte, IV construcción, V minería/petróleo'
          },
          incluirInfonavit: { type: 'boolean', description: 'Si quiere sumar aportaciones al INFONAVIT (5%)' }
        },
        required: ['ingresoMensual', 'zona']
      }
    }
  }
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/') return new Response('bot-imss activo');
    if (url.pathname !== RUTA) return new Response('no encontrado', { status: 404 });
    if (request.method === 'GET') return verificar(url, env);
    if (request.method === 'POST') return recibir(request, env, ctx);
    return new Response('método no permitido', { status: 405 });
  }
};

function verificar(url, env) {
  const p = url.searchParams;
  if (
    limpio(env.VERIFY_TOKEN) &&
    p.get('hub.mode') === 'subscribe' &&
    igualesSeguro(p.get('hub.verify_token') || '', limpio(env.VERIFY_TOKEN))
  ) {
    return new Response(p.get('hub.challenge') || '', { status: 200, headers: { 'content-type': 'text/plain' } });
  }
  return new Response('prohibido', { status: 403 });
}

async function recibir(request, env, ctx) {
  const cuerpo = await request.text();
  if (!limpio(env.APP_SECRET) || !(await firmaValida(cuerpo, request.headers.get('x-hub-signature-256'), limpio(env.APP_SECRET)))) {
    console.warn('rechazado: firma inválida (revisar APP_SECRET); longitud del secreto:', limpio(env.APP_SECRET).length);
    return new Response('firma inválida', { status: 401 });
  }
  let datos;
  try {
    datos = JSON.parse(cuerpo);
  } catch {
    return new Response('json inválido', { status: 400 });
  }
  ctx.waitUntil(procesar(datos, env).catch((e) => console.error('procesar:', e.message)));
  return new Response('ok', { status: 200 });
}

async function procesar(datos, env) {
  for (const entrada of datos.entry || []) {
    for (const cambio of entrada.changes || []) {
      const v = cambio.value || {};
      console.log(
        'evento', cambio.field,
        'mensajes:', (v.messages || []).length,
        'estados:', (v.statuses || []).length,
        'numero_coincide:', v.metadata?.phone_number_id === limpio(env.PHONE_NUMBER_ID),
        'id_evento:', v.metadata?.phone_number_id,
        'id_guardado:', limpio(env.PHONE_NUMBER_ID)
      );
      for (const s of v.statuses || []) console.log('estado', s.status, s.id);
      if (v.metadata?.phone_number_id && v.metadata.phone_number_id !== limpio(env.PHONE_NUMBER_ID)) continue;
      for (const m of v.messages || []) {
        if (await yaProcesado(env, m.id)) {
          console.log('duplicado', m.id);
          continue;
        }
        await atender(m, env);
      }
    }
  }
}

async function yaProcesado(env, id) {
  if (!id) return true;
  const clave = `m:${id}`;
  if (await env.MENSAJES.get(clave)) return true;
  await env.MENSAJES.put(clave, '1', { expirationTtl: 7 * 24 * 3600 });
  return false;
}

async function atender(m, env) {
  const de = m.from || m.from_user_id;
  if (!de) {
    console.warn('mensaje sin from ni from_user_id', m.id);
    return;
  }
  if (m.type !== 'text' || !m.text?.body) {
    return enviar(env, de, 'Por ahora solo puedo leer mensajes de texto. ¿Me escribes tu pregunta?');
  }
  const clave = `h:${de}`;
  let historial = [];
  try {
    historial = JSON.parse((await env.MENSAJES.get(clave)) || '[]');
  } catch {
    historial = [];
  }
  historial.push({ role: 'user', content: m.text.body.slice(0, MAX_ENTRADA) });
  const respuesta = await preguntarIA(env, historial);
  historial.push({ role: 'assistant', content: respuesta });
  await env.MENSAJES.put(clave, JSON.stringify(historial.slice(-MAX_HISTORIAL)), { expirationTtl: 24 * 3600 });
  await enviar(env, de, respuesta);
}

async function llamarModelo(env, mensajes, conHerramientas) {
  const r = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${limpio(env.XAI_API_KEY)}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: env.MODELO,
      max_tokens: 500,
      messages: [{ role: 'system', content: SISTEMA }, ...mensajes],
      ...(conHerramientas ? { tools: HERRAMIENTAS, tool_choice: 'auto' } : {})
    })
  });
  if (!r.ok) throw new Error(`xai ${r.status}`);
  const j = await r.json();
  return j.choices?.[0]?.message || {};
}

// Conversa con la IA; si pide calcular, ejecuta la calculadora y le devuelve el resultado.
async function preguntarIA(env, historial) {
  const mensajes = [...historial];
  const conHerramientas = Boolean(env.CALCULADORA);
  for (let ronda = 0; ronda <= MAX_RONDAS_HERRAMIENTAS; ronda++) {
    const ultimaRonda = ronda === MAX_RONDAS_HERRAMIENTAS;
    const msg = await llamarModelo(env, mensajes, conHerramientas && !ultimaRonda);
    const llamadas = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (!llamadas.length || ultimaRonda) {
      const t = (msg.content || '').trim();
      return t || 'Gracias por escribir. Un asesor te responderá pronto.';
    }
    mensajes.push({ role: 'assistant', content: msg.content || '', tool_calls: llamadas });
    for (const llamada of llamadas) {
      mensajes.push({
        role: 'tool',
        tool_call_id: llamada.id,
        content: JSON.stringify(await ejecutarHerramienta(env, llamada))
      });
    }
  }
}

async function ejecutarHerramienta(env, llamada) {
  const nombre = llamada.function?.name;
  if (nombre !== 'calcular_modalidad10') return { error: `herramienta desconocida: ${nombre}` };
  let args;
  try {
    args = JSON.parse(llamada.function.arguments || '{}');
  } catch {
    return { error: 'argumentos inválidos' };
  }
  const ingreso = Number(args.ingresoMensual);
  if (!Number.isFinite(ingreso) || ingreso <= 0) return { error: 'Falta el ingreso mensual' };
  const zona = args.zona === 'frontera' ? 'frontera' : 'centro';
  const claseRiesgo = ['I', 'II', 'III', 'IV', 'V'].includes(args.claseRiesgo) ? args.claseRiesgo : 'I';
  try {
    const r = await env.CALCULADORA.fetch('https://calculadora-imss/api/calcular-mod10', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ salarioMensual: ingreso, zona, claseRiesgo, incluirInfonavit: Boolean(args.incluirInfonavit) })
    });
    const j = await r.json();
    if (!j.success) return { error: j.error || 'No se pudo calcular' };
    return resumirCalculo(j.data);
  } catch (e) {
    console.error('calculadora:', e.message);
    return { error: 'La calculadora no respondió' };
  }
}

// Lo justo para que la IA conteste en pocas frases
function resumirCalculo(d) {
  const p = d.periodos || {};
  return {
    zona: d.datos?.zona,
    claseRiesgo: d.datos?.claseRiesgo,
    año: d.datos?.año,
    ingresoMensual: d.datos?.salarioMensual,
    cuotaMensualIMSS: d.totalesMensuales?.imss,
    infonavitMensual: d.totalesMensuales?.infonavit,
    totalMensual: d.totalesMensuales?.total,
    pagoBimestral: p.bimestral?.total,
    pagoSemestral: p.semestral?.total,
    pagoAnual: p.anual?.total,
    ingresoMinimoMensual: d.limites?.salarioMinimoMensual,
    beneficios: d.informacion?.beneficios,
    nota: 'Cálculo estimado con las tablas vigentes; el IMSS confirma el monto exacto.'
  };
}

async function enviar(env, para, texto) {
  const r = await fetch(`${GRAPH}/${limpio(env.PHONE_NUMBER_ID)}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${limpio(env.WHATSAPP_TOKEN)}`, 'content-type': 'application/json' },
    // México: el webhook trae 521 + 10 dígitos, pero la API y la lista de destinatarios usan 52 + 10 dígitos
    // BSUID = código de país + punto + alfanumérico (US.1349...): va en `recipient`; el teléfono, en `to`
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      ...(/^[A-Z]{2}\./.test(String(para))
        ? { recipient: String(para) }
        : { to: String(para).replace(/^521(\d{10})$/, '52$1') }),
      type: 'text',
      text: { body: texto.slice(0, 4000) }
    })
  });
  if (!r.ok) {
    const e = (await r.json().catch(() => ({}))).error || {};
    throw new Error(`graph ${r.status} código ${e.code} subcódigo ${e.error_subcode} ${String(e.message || '').slice(0, 160)}`);
  }
}

async function firmaValida(cuerpo, cabecera, secreto) {
  if (!cabecera || !cabecera.startsWith('sha256=')) return false;
  const llave = await crypto.subtle.importKey('raw', new TextEncoder().encode(secreto), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', llave, new TextEncoder().encode(cuerpo)));
  const hex = [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
  return igualesSeguro(cabecera.slice(7), hex);
}

const limpio = (s) => String(s ?? '').trim();

function igualesSeguro(a, b) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return d === 0;
}
