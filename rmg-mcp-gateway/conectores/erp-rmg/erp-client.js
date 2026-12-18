import fs from 'node:fs';
import crypto from 'node:crypto';

const cfg = JSON.parse(fs.readFileSync(new URL('./erp-config.json', import.meta.url), 'utf8'));

// Las variables de entorno ERP_BASE_URL / ERP_LOGIN_URL permiten apuntar a un servidor de pruebas.
const BASE_URL = process.env.ERP_BASE_URL || cfg.baseUrl;
const LOGIN_URL = process.env.ERP_LOGIN_URL || cfg.login.url;
// Defensivo: index.mjs precarga este módulo al arrancar el gateway. Un ERP_BASE_URL
// mal escrito no debe tirar abajo el arranque de los cuatro conectores.
const ORIGIN = (() => {
  try {
    return new URL(BASE_URL).origin;
  } catch {
    return 'https://gestion.rmgautos.cl';
  }
})();

let session = { token: null, cookies: [], prefix: null };

const getPath = (obj, path) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Protección anti-bots del hosting ─────────────────────────────────────────
// El hosting de gestion.rmgautos.cl corre Imunify360 con bot-protection. Bloquea
// por User-Agent y comportamiento: un cliente sin UA (el de fetch de Node) queda
// marcado como automatización. Por eso el conector se presenta con las mismas
// cabeceras que manda el propio front del ERP desde el navegador.
const UA = process.env.ERP_USER_AGENT
  || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const cabecerasBase = () => ({
  'User-Agent': UA,
  Accept: 'application/json, text/javascript, */*; q=0.01',
  'Accept-Language': 'es-CL,es;q=0.9,en;q=0.8',
  'Content-Type': 'application/json',
  'X-Requested-With': 'XMLHttpRequest',
  Origin: ORIGIN,
  Referer: `${ORIGIN}/`,
  'Sec-Fetch-Site': 'same-origin',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Dest': 'empty',
});

// Un bloqueo del WAF no es un problema de credenciales y NO se debe reintentar:
// reintentar sobre un bloqueo sólo lo profundiza.
const RE_WAF = /imunify|bot.?protection|whitelist|mod.?security|captcha|access denied by/i;

class BloqueoWAF extends Error {
  constructor(status, detalle) {
    super(
      `Protección anti-bots del hosting del ERP bloqueó la petición (HTTP ${status}). `
      + `${detalle} `
      + 'No es un problema de usuario ni de clave: hay que autorizar en Imunify360 las IPs de salida del gateway.',
    );
    this.name = 'BloqueoWAF';
    this.waf = true;
  }
}

function revisarWAF(status, texto, json) {
  if (status !== 403 && status !== 406 && status !== 429) return;
  const msg = typeof json?.message === 'string' ? json.message : '';
  const muestra = msg || (texto || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (RE_WAF.test(msg) || RE_WAF.test(texto || '')) throw new BloqueoWAF(status, muestra);
}

// Acumula cookies en vez de reemplazarlas: Imunify360 entrega una cookie de
// autorización al dejar pasar una petición, y perderla obliga a pasar el filtro
// de nuevo en cada llamada.
function guardarCookies(res) {
  const set = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  if (!set.length) return;
  const mapa = new Map(session.cookies.map((c) => [c.split('=')[0], c]));
  for (const c of set) {
    const par = c.split(';')[0];
    mapa.set(par.split('=')[0], par);
  }
  session.cookies = [...mapa.values()];
}

// Al renovar el token se conservan las cookies: el token es del ERP, la cookie
// de paso es del WAF y vale para toda la sesión TCP/IP.
const reiniciarToken = () => { session = { token: null, cookies: session.cookies, prefix: null }; };

// Reemplaza {{USER}}, {{PASS}} y {{PASS_MD5}} en cualquier string del cuerpo de login.
const fill = (v) => {
  if (typeof v === 'string') {
    return v
      .replaceAll('{{USER}}', process.env.ERP_USER)
      .replaceAll('{{PASS_MD5}}', md5(process.env.ERP_PASS))
      .replaceAll('{{PASS}}', process.env.ERP_PASS);
  }
  if (Array.isArray(v)) return v.map(fill);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
  return v;
};

const TOKEN_CANDIDATOS = [
  'token', 'jwt', 'access_token', 'accessToken',
  'data.token', 'data.jwt', 'data.access_token', 'data.accessToken', 'result.token',
];

function buscarToken(json, tokenPath) {
  if (tokenPath && tokenPath !== 'auto') {
    const t = getPath(json, tokenPath);
    if (typeof t === 'string' && t) return t;
  }
  for (const c of TOKEN_CANDIDATOS) {
    const t = getPath(json, c);
    if (typeof t === 'string' && t.length > 20) return t;
  }
  return null;
}

async function login() {
  if (!process.env.ERP_USER || !process.env.ERP_PASS) {
    throw new Error('Faltan las variables ERP_USER y ERP_PASS');
  }
  const l = cfg.login;
  if (l.body && '__PEGAR_AQUI__' in l.body) {
    throw new Error('Falta completar login.body en erp-config.json (ver README, paso 2)');
  }
  const headers = cabecerasBase();
  if (session.cookies.length) headers.Cookie = session.cookies.join('; ');

  const res = await fetch(LOGIN_URL, {
    method: l.method || 'POST',
    headers,
    body: JSON.stringify(fill(l.body)),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    revisarWAF(res.status, text, null);
    throw new Error(`Login: la respuesta no es JSON (HTTP ${res.status})`);
  }
  revisarWAF(res.status, text, json);
  const token = buscarToken(json, l.tokenPath);
  if (!res.ok || !token) {
    // Solo nombres de campos y el mensaje del ERP: nunca valores sensibles.
    const campos = json && typeof json === 'object' ? Object.keys(json).join(', ') : typeof json;
    const msg = typeof json?.message === 'string' ? ` Mensaje del ERP: ${json.message.slice(0, 120)}.` : '';
    throw new Error(`Login fallido (HTTP ${res.status}). Campos de la respuesta: ${campos}.${msg}`);
  }
  session.token = token;
  session.prefix = null;
  guardarCookies(res);
}

// Acciones de lectura que no empiezan con "get" (verificadas en el ERP).
const LECTURA_EXTRA = new Set(['notaventa.estadoresultado']);

export const esLectura = (destino, accion) =>
  /^get\w*$/i.test(accion) || LECTURA_EXTRA.has(`${destino}.${accion}`);

/**
 * Llama a una acción de LECTURA del ERP.
 * Solo se permiten acciones "get*" y las de LECTURA_EXTRA: la escritura queda bloqueada en esta versión.
 */
export async function call(destino, accion, dataForm = {}, extra = {}) {
  if (!/^\w+$/.test(destino)) throw new Error('destino inválido');
  if (!esLectura(destino, accion)) throw new Error('Solo se permiten acciones de lectura en esta versión');
  const json = await peticion(destino, accion, dataForm, extra);
  if (json === null) return [];
  return json.data;
}

// Única lista de escrituras permitidas. Cualquier otra acción de escritura queda bloqueada.
export const ESCRITURAS_PERMITIDAS = new Set(['gastosingresos.add', 'notaventa.updateEstado']);

/** Escribe en el ERP: solo acciones de ESCRITURAS_PERMITIDAS. Devuelve el JSON completo del ERP. */
export async function escribir(destino, accion, dataForm = {}, extra = {}) {
  if (!ESCRITURAS_PERMITIDAS.has(`${destino}.${accion}`)) throw new Error(`Escritura no permitida: ${destino}.${accion}`);
  return peticion(destino, accion, dataForm, extra);
}

async function peticion(destino, accion, dataForm, extra) {
  let fallos = 0;
  while (true) {
    if (!session.token) await login();

    // Primero con el prefijo configurado (Bearer); si el ERP lo rechaza, prueba el token sin prefijo.
    const prefix = session.prefix ?? (cfg.login.authHeaderPrefix ?? 'Bearer ');
    const headers = { ...cabecerasBase(), Authorization: prefix + session.token };
    if (session.cookies.length) headers.Cookie = session.cookies.join('; ');

    const res = await fetch(BASE_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ destino, accion, dataForm, id: '', id2: '', estado: 'T', estado2: 'T', ...extra }),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* se maneja abajo */
    }
    guardarCookies(res);

    // Un bloqueo del WAF corta aquí: no es autenticación y reintentarlo empeora el bloqueo.
    revisarWAF(res.status, text, json);

    const authFail =
      res.status === 401 ||
      res.status === 403 ||
      (json && json.estado === 'NOK' && /token|sesi[oó]n|autoriz|expir/i.test(json.message || '')) ||
      (json && /access denied|acceso denegado|login failed|no autorizado/i.test(json.message || ''));

    if (authFail) {
      fallos++;
      if (fallos === 1 && prefix !== '') {
        session.prefix = ''; // reintenta con el mismo token, sin "Bearer "
        continue;
      }
      if (fallos <= 2) {
        await espera(500 * fallos); // sin ráfagas: el hosting cuenta la frecuencia
        reiniciarToken(); // login nuevo, conservando la cookie de paso del WAF
        continue;
      }
      throw new Error('No autorizado: revisar usuario y permisos del ERP');
    }

    if (!json) throw new Error(`Respuesta del ERP no es JSON (HTTP ${res.status})`);

    if (json.estado === 'NOK') {
      const msg = json.message || 'Error del ERP';
      if (/no se encontraron/i.test(msg)) return null; // lista vacía, no es error
      throw new Error(msg);
    }
    return json;
  }
}
