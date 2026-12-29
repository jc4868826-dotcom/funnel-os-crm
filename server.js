const webpush = require('web-push');
'use strict';
const{OpenAI}=require('openai');
// STAFF_TASACION eliminado — las alertas de tasación van a los admins del sistema (users.json)

const openai=new OpenAI({apiKey:process.env.OPENAI_API_KEY});
const express=require('express');
const path=require('path');
const fs=require('fs').promises;
const fsSync=require('fs');
const crypto=require('crypto');
const app=express();
const PORT=process.env.PORT||3000;
const DATA=process.env.RENDER?'/var/data':path.join(__dirname,'data');
if(!fsSync.existsSync(DATA))fsSync.mkdirSync(DATA,{recursive:true});

// ── MOTOR DE AUTO-RESPALDO FANTASMA (CADA 1 HORA) ──────────────────────
/* [EXTIRPADO: Cron Anciano (contacto_2)] */

// ────────────────────────────────────────────────────────────────────────


// ── WEB PUSH ─────────────────────────────────────────────────────
(function setupVapid(){
  const pub=process.env.VAPID_PUBLIC_KEY, priv=process.env.VAPID_PRIVATE_KEY;
  if(pub&&priv){webpush.setVapidDetails('mailto:admin@rmgautos.cl',pub,priv);console.log('[PUSH] VAPID OK');}
  else{console.warn('[PUSH] Sin VAPID keys — push desactivado');}
})();
const _PUSH_FILE=require('path').join(DATA,'push_subs.json');
let _pushSubs={};
try{_pushSubs=JSON.parse(require('fs').readFileSync(_PUSH_FILE,'utf8'));}catch(_){}
async function _saveSubs(){try{require('fs').writeFileSync(_PUSH_FILE,JSON.stringify(_pushSubs));}catch(_){}}
async function sendWebPush(tenant,username,payload){
  const key=tenant+':'+username, subs=_pushSubs[key]||[], dead=[];
  for(const sub of subs){
    try{await webpush.sendNotification(sub,JSON.stringify(payload));}
    catch(err){if(err.statusCode===410||err.statusCode===404)dead.push(sub.endpoint);}
  }
  if(dead.length){_pushSubs[key]=subs.filter(s=>!dead.includes(s.endpoint));await _saveSubs();}
}
async function notifyTenantPush(tenant,leads,leadActual){
  try{
    // dic-2026 FIX: antes se tomaba unreads[unreads.length-1]. Como los leads se insertan con
    // unshift(), el array queda del mas nuevo al mas viejo y ese indice era el lead no leido MAS
    // ANTIGUO. Resultado: cada mensaje entrante de cualquier cliente disparaba un push repitiendo
    // siempre el mismo lead muerto (Juanka, jun-2026). Ahora se notifica el lead que recibio el
    // mensaje y los no leidos en estado final no cuentan.
    const unreads=(leads||[]).filter(l=>l&&l.unread&&!FINAL_ST.has(l.status));
    const last=leadActual||unreads[0];
    if(!last)return;
    const msg=(last.chatHistory||[]).filter(m=>m.role==='user').slice(-1)[0];
    const payload={title:'RMG CRM — '+last.name,body:msg?msg.content.slice(0,80):'Nuevo mensaje',count:unreads.length,leadId:last.id};
    
    const users = await tRead(F.users, tenant, []);
    const admins = users.filter(u => u.role === 'admin').map(u => u.username);
    const assigned = last.assignedTo;
    const allowedUsernames = new Set([...admins, assigned]);

    for(const k of Object.keys(_pushSubs).filter(k=>k.startsWith(tenant+':'))){
      const username = k.split(':')[1];
      if (allowedUsernames.has(username)) {
        await sendWebPush(tenant,username,payload);
      }
    }
  }catch(e){console.warn('[PUSH] error:',e.message);}
}
// ── fin WEB PUSH ──────────────────────────────────────────────────

// Compresión gzip (07-11-2026): el dashboard pide /api/leads varias veces por
// minuto y la transferencia de datos supera lo incluido en Render. Se excluye
// el streaming (text/event-stream) para que no se acumule en el buffer.
app.use(require('compression')({filter:(req,res)=>{const ct=String(res.getHeader('Content-Type')||'');if(ct.includes('event-stream'))return false;return require('compression').filter(req,res);}}));
app.use(express.json({limit:'2mb'}));
app.use((req,res,next)=>{res.header('Access-Control-Allow-Origin','*');res.header('Access-Control-Allow-Headers','Content-Type,X-Auth-Token,Authorization');res.header('Access-Control-Allow-Methods','GET,POST,PUT,PATCH,DELETE,OPTIONS');if(req.method==='OPTIONS')return res.sendStatus(200);next();});
// PREPARADOR-GUARD: el rol 'preparador' solo puede marcar autos listos. Cualquier
// otra escritura sobre leads le queda cerrada, aunque conozca el endpoint.
app.use((req,res,next)=>{
  if(req.method==='GET')return next();
  const s=sessions.get(req.header('X-Auth-Token')||req.query.token||'');
  if(s&&s.user&&s.user.role==='preparador'&&!/^\/api\/leads\/[^\/]+\/cita\/preparado$/.test(req.path))
    return res.status(403).json({error:'Sin permisos'});
  next();
});
// ── ERP-MCP: conector del ERP RMG Autos (carpeta aislada erp-mcp/, no usa /var/data) ──
try{app.use('/erp-mcp',require('./erp-mcp')());console.log('[ERP-MCP] montado en /erp-mcp');}catch(e){console.error('[ERP-MCP] no montado:',e.message);}

function applySignal(lead, p) { if (p && p.intent_signal && p.intent_signal !== 'NONE') { lead.intentSignal = p.intent_signal; } }
function esKeywordCalif(text) { if(!text) return false; const t = text.toLowerCase(); return t.includes('credito') || t.includes('crédito') || t.includes('financiamiento') || t.includes('retoma') || t.includes('pie'); }
// ── alertStaff: WA + Push en paralelo ──
async function alertStaff(tenant, userObj, title, body) {
  if (!userObj) return;
  // Por pedido del cliente (nov-2026): TODA la reportería/alerta interna al equipo (staff/vendedores)
  // queda solo por notificación push dentro de la app. Se elimina el WhatsApp interno por completo,
  // incluyendo la excepción que antes existía para "Nuevo Lead". Los mensajes automáticos A CLIENTES
  // (saludo1/saludo2 de reenganche, plantillas de bienvenida, etc.) no pasan por esta función y no se
  // ven afectados por este cambio.
  if (userObj.username && tenant) sendWebPush(tenant, userObj.username, { title, body, ts: Date.now() }).catch(() => {});
}

async function sendWA(to, text, retries = 2) {
  const token = (process.env.WA_TOKEN || '').trim();
  const phoneId = (process.env.WA_PHONE_ID || '').trim();
  if (!token || !phoneId) return false;

  let safeText = "¡Hola! Estoy aquí.";
  if (typeof text === 'string') {
      safeText = text;
  } else if (text && typeof text === 'object') {
      safeText = text.reply || text.Reply || text.mensaje || JSON.stringify(text);
  }

  const payload = { messaging_product: 'whatsapp', to: to.replace(/\D/g, ''), type: 'text', text: { body: safeText } };
  console.log('[WA-DEBUG] Payload sanitizado:', JSON.stringify(payload));

  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch('https://graph.facebook.com/v19.0/' + phoneId + '/messages', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if(res.ok) return true;
      const errText = await res.text();
      console.error(`[WA HTTP Error - Intento ${i+1}]`, errText);
      if (i === retries) return false;
      await new Promise(r => setTimeout(r, 1500));
    } catch(e) {
      console.error(`[WA Catch - Intento ${i+1}]`, e.message);
      if (i === retries) return false;
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  return false;
}

async function marcela(tenant, history, msg, notes, assignedName, leadSource, isCompraRmg, assignedPhone) {
  try {
    let botCfg = await tRead(F.bot, tenant, {});
    // compras_rmg y rmg_parts son personas COMPARTIDAS a nivel de archivo (no van dentro de cada tenant),
    // por eso se leen del archivo completo y no del objeto ya acotado por tenant que devuelve tRead().
    const botRaw = await read(F.bot);
    let baseSysPrompt = botCfg?.systemPrompt;
    // Cata es, por defecto, SIEMPRE de RMG Autos. Solo cambia de identidad cuando el origen del
    // lead está explícitamente marcado como RMG Parts, o el cliente usa en su mensaje alguna de las
    // palabras ya acordadas para ese negocio (ver RMG_PARTS_KEYWORDS_RE). En cualquier otro caso, jamás
    // debe mencionar lubricantes/RMG Parts de forma ambigua.
    const esOrigenRmgParts = leadSource === 'RMG Parts';
    // El saludo enlatado de Meta no dice nada: se reemplaza por su equivalente en espanol para
    // que el modelo no responda en ingles ni intente interpretarlo como una consulta concreta.
    if (typeof msg === 'string' && SALUDO_ENLATADO_META_RE.test(msg)) {
      console.log('[BOT] Saludo enlatado de Meta normalizado a espanol.');
      msg = SALUDO_ENLATADO_ES;
    }
    const esMensajeRmgParts = typeof msg === 'string' && RMG_PARTS_KEYWORDS_RE.test(msg);
    // Antes solo miraba leadSource — si el lead llegó por otro canal (ej. Meta Ads) y luego se marcó
    // como isCompraRmg (flujo de retoma/tasación), esta condición fallaba y Cata volvía a responder
    // como vendedora de autos en vez de seguir en modo compradora, confundiendo al vendedor del vehículo.
    const esCompraRmg = leadSource === 'Compra Directa' || leadSource === 'Compramos tu Auto' || leadSource === 'Compramos tu auto' || isCompraRmg === true;
    // dic-2026: RMG Conect es un servicio de busqueda, no una venta de patio. Sin esta rama el
    // lead caia en la Cata vendedora, que le ofrecia el stock en vez de tomar el encargo.
    const esConectRmg = leadSource === 'RMG Conect';
    if (esCompraRmg && botRaw?.compras_rmg?.systemPrompt) {
      baseSysPrompt = botRaw.compras_rmg.systemPrompt;
      console.log('[BOT] Modo COMPRADORA activado (origen:', leadSource, isCompraRmg ? '/ isCompraRmg' : '', ')');
    } else if (esConectRmg && botRaw?.conect_rmg?.systemPrompt) {
      baseSysPrompt = botRaw.conect_rmg.systemPrompt;
      console.log('[BOT] Modo CONECT activado (origen:', leadSource, ')');
    } else if ((esOrigenRmgParts || esMensajeRmgParts) && botRaw?.rmg_parts?.systemPrompt) {
      baseSysPrompt = botRaw.rmg_parts.systemPrompt;
      console.log('[BOT] Modo RMG PARTS activado (origen:', leadSource, esMensajeRmgParts ? '/ keyword en mensaje' : '', ')');
    }
    if (!baseSysPrompt) {
      console.error('[Bot-Config-Error] systemPrompt no encontrado en bot.json para tenant:', tenant);
      return { reply: 'Dame un segundito, estoy validando la info en el sistema...', intent_signal: 'NONE' };
    }

    // Inventario: scrape en vivo + red de seguridad de FunnelOS.
    // ANTES: si el scraper traía CUALQUIER dato (aunque le faltaran autos — ej. una página de
    // paginación que falló en silencio), el inventario de FunnelOS nunca se consultaba, porque el
    // fallback solo se activaba cuando el scrape volvía TOTALMENTE vacío. Eso le ocultaba al bot
    // autos que sí estaban publicados y sí estaban en FunnelOS (caso real: Peugeot 5008, en la
    // página 2 de /autos-usados/, 29-oct-2026). Ahora: el scrape sigue siendo la base, pero
    // cualquier auto del inventario de FunnelOS que no aparezca en el texto scrapeado se agrega
    // igual — así una falla parcial del scraper nunca vuelve a esconder un auto real.
    // nov-2026: inventario 100% desde el ERP (scrapeCache lo llena cargarInventarioERP). Sin mezcla con inventory.json.
    let invS = scrapeCache.data || '';
    if (!invS) invS = 'INVENTARIO NO DISPONIBLE POR FALLA TECNICA. No afirmes que un auto no esta disponible ni que no hay stock; di que estas confirmando con un ejecutivo y que le responden en unos minutos.';
    const knowledgeRaw = botCfg?.knowledge;
    const knowledge = Array.isArray(knowledgeRaw)
      ? { inventario: [], promociones: [], comportamiento: knowledgeRaw }
      : (knowledgeRaw && typeof knowledgeRaw === 'object' ? knowledgeRaw : { inventario: [], promociones: [], comportamiento: [] });
    // Incluir TODAS las notas de Sistema/Bot (sin slice para no perder la nota de portal del primer mensaje)
    const sysNotes = (notes||[]).filter(n => n.author === 'Sistema' || n.author === 'Bot').map(n => n.content).join(' | ');
    const instrucciones = baseSysPrompt
      .replace(/\{nombreIA\}/g, assignedName || 'Cata')
      .replace(/\{telefonoIA\}/g, assignedPhone || '+56 9 5389 9970');

    const invNotas = (knowledge.inventario || []).map(k =>
      k.patente && k.nota ? `⚠️ ${k.patente}: ${k.nota}` : `⚠️ ${k.content || ''}`
    ).join('\n');

    const parsePrecio = str => {
      if(!str) return NaN;
      if(/M$/i.test(str)) return parseFloat(str.replace(/[$\s]/g,'').replace(/M$/i,'').replace(',','.')) * 1000000;
      return parseInt(str.replace(/[$.\s]/g,'').replace(',',''), 10);
    };
    const promoBlock = (knowledge.promociones || []).map(p => {
      if(p.tipo === 'campaña') {
        const vehs = (p.vehiculos || []).map(v => {
          let autoNombre = v.patente;
          if(invS) {
            const linea = invS.split('\n').find(l => new RegExp(v.patente,'i').test(l));
            if(linea) { const m = linea.match(/^-\s*([^|]+)/); if(m) autoNombre = m[1].trim(); }
          }
          const diff = parsePrecio(v.lista) - parsePrecio(v.promo);
          const ahorroStr = (!isNaN(diff) && diff > 0)
            ? `$${diff >= 1000000 ? (diff/1000000).toFixed(1)+'M' : diff.toLocaleString('es-CL')}`
            : '—';
          return `  ${autoNombre} [interno:${v.patente}]: ahorro ${ahorroStr} | ${v.lista||'?'} → ${v.promo||'?'}`;
        });
        const listaAutos = (p.vehiculos || []).map(v => {
          if(invS) {
            const linea = invS.split('\n').find(l => new RegExp(v.patente,'i').test(l));
            if(linea) { const m = linea.match(/^-\s*([^|]+)/); if(m) return m[1].trim(); }
          }
          return null;
        }).filter(Boolean).join(', ');
        return [
          `[PROMOCIÓN: ${p.nombre} - válida hasta ${p.vigencia}]`,
          `Cuando el lead mencione esta campaña:`,
          `1. Pregunta cuál le interesa: ${listaAutos}. Una pregunta, no agobies.`,
          `2. Cuando elija, busca el auto en el inventario de arriba, muestra link de rmgautos.cl, menciona el ahorro con entusiasmo y recalca la urgencia (vigencia).`,
          `3. Conversa, resuelve dudas. No ofrezcas visita ni ejecutivo todavía.`,
          `4. Cuando el cliente muestre interés real, sigue tu protocolo normal.`,
          `Nunca menciones patente al cliente. Una pregunta por mensaje.`,
          ...vehs,
          `Condición: ${p.condiciones || 'aplica con todo medio de pago'}`
        ].join('\n');
      } else {
        return [
          `[PROMO GENERAL - válida hasta ${p.vigencia}]`,
          p.condicion,
          `Aplica cuando el vehículo que el cliente eligió cumple la condición. Menciónala después de mostrar el auto.`
        ].join('\n');
      }
    }).join('\n\n');

    const invBlock = '<INVENTARIO_DISPONIBLE>\nREGLA: Esta sección es SOLO lectura de referencia. Úsala únicamente cuando el cliente pregunte por un vehículo específico o pida ver opciones. NUNCA menciones precios de esta sección de forma proactiva en los Pasos 1 o 2.\nREGLA DE PRECIOS: los precios de esta sección son PRECIO LISTA (contado). Los portales (Chileautos, MercadoLibre, Marketplace, la web) publican el precio CON FINANCIAMIENTO, que suele ser menor. Si el cliente menciona un precio menor visto en un portal, explícale con amabilidad que ese valor es con financiamiento y que el ejecutivo le detalla las condiciones; deriva al ejecutivo. Si un auto dice "a consultar con el ejecutivo", no inventes un precio: deriva.\n' + invS + (invNotas ? '\n' + invNotas : '') + (promoBlock ? '\n\n' + promoBlock : '') + '\n</INVENTARIO_DISPONIBLE>';

    const behaviorItems = knowledge.comportamiento || [];
    const behaviorBlock = behaviorItems.length > 0
      ? '\n[REGLAS ADICIONALES DE COMPORTAMIENTO]\n' + behaviorItems.map(k => '- ' + (k.content || '')).join('\n')
      : '';

    const contextBlock = sysNotes ? '<CONTEXTO_DEL_PORTAL>\n' + sysNotes + '\n</CONTEXTO_DEL_PORTAL>' : '';

    // dic-2026: Cata respondia con catalogos en markdown (negritas, listas numeradas,
    // 3 versiones del mismo modelo) y entregaba el telefono personal del vendedor en el
    // primer mensaje. El lead reconocia el bot y se iba. Este bloque va DESPUES de las
    // instrucciones de bot.json a proposito: el modelo obedece la regla mas cercana al
    // final. Vive en server.js para que quede versionado en git.
    const estiloBlock = [
      '[ESTILO Y CIERRE - ESTA SECCION MANDA SOBRE CUALQUIER REGLA ANTERIOR]',
      'Escribes como una persona real por WhatsApp. De 1 a 3 frases cortas. Nunca parrafos largos.',
      'PROHIBIDO ABSOLUTO: listas numeradas, vinetas, guiones al inicio de linea, negritas, asteriscos,',
      'markdown de cualquier tipo y mensajes con mas de un auto. Un mensaje = un auto = una idea.',
      'Si el cliente llego por una lamina de la campana, la reconoces y PREGUNTAS si es ese el auto que busca.',
      'Nunca lo afirmas como un hecho. Ejemplo: "Vi que te llamo la atencion el {auto} de nuestra promo de',
      'Navidad, es ese el que andabas viendo o te muestro otro?"',
      'SI puedes responder sobre el auto que el cliente esta viendo: precio, kilometraje, ano, color y version.',
      'Esos datos los sacas SIEMPRE de <INVENTARIO_DISPONIBLE>, jamas los inventas. Si un dato no esta ahi,',
      'dices con naturalidad que te lo confirma el ejecutivo cuando lo llame.',
      'Despues de responder, orientas al cierre: el ejecutivo lo va a llamar. No lo repitas en cada mensaje.',
      'NUNCA entregues un numero de telefono, ni el del ejecutivo ni ninguno. Das el NOMBRE del ejecutivo y',
      'dices que lo contacta el. Ejemplo: "Te deje con ' + (assignedName || 'Cata') + ', el te llama al tiro para ver los detalles."',
      'Esta regla anula cualquier instruccion anterior que te pida entregar un telefono.',
      'Una sola pregunta por mensaje. Nunca repitas una frase que ya dijiste en esta conversacion.',
      'Si el cliente cambia de auto, lo sigues sin reprocharlo y sin volver al auto anterior.'
    ].join('\n');

    const sysPromptFinal = [
      '<INSTRUCCIONES_DEL_SISTEMA>',
      instrucciones,
      behaviorBlock,
      estiloBlock,
      '</INSTRUCCIONES_DEL_SISTEMA>',
      contextBlock || null,
      invBlock
    ].filter(Boolean).join('\n\n');

    let msgsIA = [
      { role: 'system', content: sysPromptFinal },
      ...history.slice(-10).map(h => ({ role: h.role === 'user' ? 'user' : 'assistant', content: h.content })),
      { role: 'user', content: msg }
    ];

    let completion = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      temperature: 0.6,
      max_tokens: 320,
      messages: msgsIA,
      tools: [INVENTORY_TOOL],
      tool_choice: 'auto'
    });

    let respMsgIA = completion.choices[0].message;
    let vueltasTool = 0;
    while (respMsgIA.tool_calls && respMsgIA.tool_calls.length > 0 && vueltasTool < 2) {
      msgsIA.push(respMsgIA);
      for (const toolCall of respMsgIA.tool_calls) {
        let resultadoTool = { error: 'función no reconocida' };
        if (toolCall.function?.name === 'buscar_inventario') {
          let filtrosTool = {};
          try { filtrosTool = JSON.parse(toolCall.function.arguments || '{}'); } catch(eParse) { console.warn('[marcela] Error parseando argumentos de tool:', eParse.message); }
          try { resultadoTool = buscarInventario(filtrosTool); } catch(eBusq) { console.error('[marcela] Error en buscarInventario:', eBusq.message); resultadoTool = { error: 'error interno buscando inventario' }; }
          // Paso (b): si el match determinista no encontro nada, el LLM revisa el stock completo.
          // Cata solo puede decir "no lo tenemos" cuando TAMBIEN este paso confirma que no hay ninguno.
          if (resultadoTool && !resultadoTool.error && resultadoTool.modo !== 'sin_inventario' && (resultadoTool.total === 0 || resultadoTool.totalUnidades === 0)) {
            try {
              const alt = await buscarStockPorLLM(msg, scrapeCache.items || [], filtrosTool);
              if (alt) resultadoTool = alt;
            } catch (eLLM) { console.warn('[CATA-STOCK-LLM-ERROR]', eLLM.message); }
          }
        }
        msgsIA.push({ role: 'tool', tool_call_id: toolCall.id, content: JSON.stringify(resultadoTool) });
      }
      completion = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        temperature: 0.6,
        max_tokens: 320,
        messages: msgsIA,
        tools: [INVENTORY_TOOL],
        tool_choice: 'auto'
      });
      respMsgIA = completion.choices[0].message;
      vueltasTool++;
    }

    return { reply: limpiarRespuestaCata(respMsgIA.content), intent_signal: 'NONE' };
  } catch(e) {
    console.error('[Marcela-Crash]:', e.message);
    return { reply: 'Dame un segundito, estoy validando la info en el sistema...', intent_signal: 'NONE' };
  }
}
const F={users:path.join(DATA,'users.json'),leads:path.join(DATA,'leads.json'),config:path.join(DATA,'config.json'),bot:path.join(__dirname,'bot.json'),inventory:path.join(DATA,'inventory.json'),rr:path.join(DATA,'rr.json'),spend:path.join(DATA,'spend.json'),prospeccion:path.join(DATA,'prospeccion.json')};
const TENANTS=['demo_automotora','demo_clinica'];
// dic-2026: Prospeccion es la antesala del lead. Por ahora solo RMG.
const PROSPECCION_TENANTS=['demo_automotora'];
const prospOn=t=>PROSPECCION_TENANTS.includes(t);
const INTERESES_PROSP=['vender','consignar','comprar','permuta','buscar','no_interesado'];
// 'abortado': el prospecto no se trabaja ahora pero NO se borra — sirve para un proceso posterior.
const ESTADOS_PROSP=['sin_contactar','wsp_enviado','contactado','no_contesta','rellamar','descartado','abortado'];
const solodig=s=>String(s==null?'':s).replace(/\D/g,'');
const sessions=new Map();
const chatSessions=new Map();
// ── DEBOUNCE: acumula mensajes del mismo número por 5s antes de responder ──
const botDebounce = new Map();
const pendingOlvida = new Map();
const processedMsgIds = new Set();
const SLA_GREEN=20;
const SLA_YELLOW=50;
const SLA_REASSIGN=30;
const FINAL_ST=new Set(['Cerrado','Abandonado','Perdido']);
const VALID_ST=new Set(['Nuevo','En Proceso','Contactado','Calificado','Agendado','Reservado','Seguimiento','Negociación','Atendido','Cerrado','Abandonado','Perdido','esperando_respuesta_chileautos','esperando_respuesta_general','Evaluando','Peritaje','Negociando Compra','Oferta Lanzada','Comprado','Descartado']);
// Estados del pipeline de Compras RMG: se guardan libremente desde el backend (auto-cambios de status,
// p.ej. al enviar una oferta) sin pasar por la exigencia de nota+agenda que aplica a los cambios manuales
// de Estados Generales en el modal.
const ST_COMPRA_PIPELINE=new Set(['Evaluando','Peritaje','Negociando Compra','Oferta Lanzada','Comprado','Descartado']);
const read=async f=>{
  try{
    return JSON.parse(await fs.readFile(f,'utf8'));
  }catch(e){
    // ANTES: esto devolvia {} en silencio, lo que provocaba que tWrite() sobreescribiera
    // el archivo completo con datos vacios si un JSON.parse fallaba por una carrera de
    // lectura/escritura. Ahora se loguea siempre y se reintenta una vez antes de rendirse.
    console.error('[READ-ERROR]', f, '-', e.message, '- reintentando en 150ms...');
    try{
      await new Promise(r=>setTimeout(r,150));
      return JSON.parse(await fs.readFile(f,'utf8'));
    }catch(e2){
      console.error('[READ-ERROR-FATAL]', f, '- fallo tambien el reintento:', e2.message);
      return {};
    }
  }
};
// write() ahora es atomico: escribe a un archivo temporal y hace rename(), que en POSIX
// es una operacion atomica. Esto elimina la ventana de tiempo en la que otro proceso
// podia leer el archivo a medio escribir y encontrar JSON invalido.
const write=async(f,d)=>{
  const tmp = f + '.tmp-' + process.pid + '-' + Date.now();
  await fs.writeFile(tmp, JSON.stringify(d,null,2));
  await fs.rename(tmp, f);
};
const tRead=async(f,t,fb=[])=>{const s=await read(f);return s[t]!==undefined?s[t]:fb;};
const tWrite=async(f,t,d,opts={})=>{
  const s=await read(f);
  // GUARD ANTI-BORRADO: especifico para leads.json. Si el nuevo array viene vacio (o se
  // desploma >80%) mientras el archivo en disco todavia tiene una cantidad sana de leads
  // para ese tenant, se rechaza la escritura en vez de destruir los datos. Se puede saltar
  // explicitamente con opts.force=true (usado solo por el endpoint de restauracion manual).
  if(f===F.leads && !opts.force){
    const prevCount = Array.isArray(s[t]) ? s[t].length : 0;
    const nextCount = Array.isArray(d) ? d.length : 0;
    const seDesploma = prevCount > 5 && (nextCount === 0 || nextCount < prevCount * 0.2);
    if(seDesploma){
      console.error('[LEADS-GUARD] Escritura BLOQUEADA para tenant='+t+': intentaba pasar de '+prevCount+' a '+nextCount+' leads. Se conserva el estado anterior en disco. Revisa Logs para encontrar el origen de esta escritura.');
      return;
    }
  }
  s[t]=d;
  await write(f,s);
};
const validT=t=>TENANTS.includes(t)?t:TENANTS[0];

// ── Vendedores RMG — pool fijo para ruleta ─────────────────
const RMG_VENDORS = [
  {username:'Dnarvaez',name:'Daniela Narvaez',role:'vendedor',phone:'56922117391',status:'Activo'},
  {username:'Cfracachan',name:'Carlos Fracachan',role:'vendedor',phone:'56984926769',status:'Activo'},
];

// ── Web Scraper — rmgautos.cl/autos-usados/ ───────────
const RMG_SCRAPE_URL = 'https://rmgautos.cl/autos-usados/';
const MARCAS_RE = /\b(Toyota|Peugeot|Kia|Volkswagen|Ford|Chevrolet|Hyundai|Nissan|Suzuki|Mazda|Honda|Mitsubishi|Jeep|Land Rover|BMW|Mercedes|Audi|Subaru|Volvo|Chery|MG|BAIC|Renault|Opel|Ram|Ssangyong|Karry|Alfa Romeo|Changan|Citroen|Fiat|Seat|Skoda|Haval|Geely|BYD|DFSK|JAC|Foton)\b/i;
let scrapeCache = { ts: 0, data: '' };

// ── Búsqueda estructurada de inventario (usada por function-calling de la IA) ──
// Evita que la IA tenga que contar/enumerar manualmente el texto plano — el conteo
// y el filtrado (marca, modelo, categoría, rango de precio) se hacen aquí en código,
// de forma determinística, y el resultado exacto se le entrega a la IA para redactar.
const _normInv = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '');
// ── Normalizacion + match difuso de stock (nov-2026) ──────────────────────
// Problema que resuelve: el cliente escribe "2022 Nissan X-Trail 2.5 SENSE",
// "xtrail", "X trail", "equis trail" o con typos, y un unico includes() sobre el
// titulo del ERP fallaba -> Cata decia "no lo tenemos" con el auto en stock.
const RELLENO_Q = new Set(['hola','buenas','buenos','dias','tardes','noches','gracias','porfa','favor',
'tengo','tienes','tiene','tienen','hay','queda','quedan','esta','estan','existe','existen','disponible',
'disponibles','stock','busco','buscaba','quiero','quisiera','necesito','interesa','interesaria','interesado',
'me','te','se','le','lo','la','el','los','las','un','una','unos','unas','de','del','al','para','por','con',
'sin','en','y','o','u','que','cual','cuales','cuanto','cuanta','cuesta','vale','valor','precio','pesos',
'auto','autos','vehiculo','vehiculos','camioneta','camionetas','modelo','modelos','version','versiones',
'marca','ano','anno','year','km','kilometraje','kilometros','mil','info','informacion','mas','ver','saber',
'decir','consultar','puedes','podrias','podria','seria','serian','si','no','ok','aun','todavia','ese','esa',
'eso','este','algo','alguno','alguna','tal','vez','buena','bueno','usted','ustedes','uds','ahi','aca','alla']);
// Escritura hablada / fonetica chilena
const ALIAS_Q = [[/\bequis\b/g,'x'],[/\bdoble\s*cabina\b/g,'dc'],[/\bautomatic[oa]\b/g,'at'],
  [/\bmecanic[oa]\b/g,'mt'],[/\bdiesel\b/g,'dsl'],[/\bcuatro\s*por\s*cuatro\b/g,'4x4'],[/\bcuatro\s*por\s*dos\b/g,'4x2']];

function tokenizarQ(texto) {
  if (texto === null || texto === undefined) return [];
  let t = String(texto).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ñ/g, 'n');
  for (const [re, rep] of ALIAS_Q) t = t.replace(re, rep);
  t = t.replace(/[^a-z0-9]+/g, ' ');
  return t.split(' ').filter(x => x && !RELLENO_Q.has(x));
}
// minusculas, sin tildes, sin guiones/puntos/espacios, sin relleno
function normalizar(texto) { return tokenizarQ(texto).join(''); }
const esAnnoQ = t => /^(19|20)\d{2}$/.test(t);

function levQ(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i), cur = new Array(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    const tmp = prev; prev = cur; cur = tmp;
  }
  return prev[n];
}
const tolQ = len => (len <= 3 ? 0 : len <= 5 ? 1 : len <= 8 ? 2 : 3);

// ¿aparece `aguja` dentro de `pajar` aceptando errores de tipeo?
function contieneDifuso(pajar, aguja) {
  if (!aguja || aguja.length < 3) return false;
  if (pajar.includes(aguja)) return true;
  if (/^\d+$/.test(aguja)) return false;              // 3008 != 2008 != 5008
  const tol = tolQ(aguja.length);
  if (!tol) return false;
  for (let L = aguja.length - tol; L <= aguja.length + tol; L++) {
    if (L < 3) continue;
    for (let i = 0; i + L <= pajar.length; i++) if (levQ(aguja, pajar.substr(i, L)) <= tol) return true;
  }
  return false;
}

// Cada token de 3+ caracteres debe calzar (exacto, difuso o como subcadena difusa).
// El año se ignora aqui: el año iba dentro de `modelo` y rompia el includes() anterior.
// Sinonimos de categoria: el cliente dice "camioneta", el inventario dice "Pickup".
const SINON_CAT = {
  pickup:    ['camioneta','camionetas','pickup','pickups','pick up','doble cabina','dc'],
  suv:       ['suv','suvs','jeep','todoterreno','campero'],
  hatchback: ['hatchback','hatch','citycar','city car','auto chico','compacto','urbano'],
  sedan:     ['sedan','sedanes','4 puertas'],
  'furgon':  ['furgon','furgoneta','van','carga','utilitario','reparto'],
  van:       ['van','minibus','furgon','9 asientos','transporte de pasajeros']
};
function calzaCategoria(filtroCat, tipo) {
  const f = _normInv(filtroCat);
  if (!f) return true;
  const t = _normInv(tipo);
  if (!t) return false;
  if (t.includes(f) || f.includes(t)) return true;
  return (SINON_CAT[t] || []).some(sn => { const n = _normInv(sn); return n === f || f.includes(n); });
}

function calzaTexto(consulta, ...campos) {
  const toks = tokenizarQ(consulta).filter(t => !esAnnoQ(t));
  if (!toks.length) return false;
  const tCampos = campos.flatMap(c => tokenizarQ(c));
  const compacto = campos.map(c => normalizar(c)).join('');
  let fuertes = 0;
  for (const qt of toks) {
    const ok = tCampos.includes(qt)
      || contieneDifuso(compacto, qt)
      || (!/^\d+$/.test(qt) && tCampos.some(t => t.length >= 3 && !/^\d+$/.test(t) && levQ(qt, t) <= tolQ(Math.max(qt.length, t.length))));
    if (qt.length >= 3) { if (!ok) return false; if (ok) fuertes++; }
  }
  return fuertes > 0;
}

// ── Paso (b): el LLM revisa el stock DISPONIBLE completo ──────────────────
const PROMPT_STOCK = 'Eres el buscador de stock de una automotora chilena.\n' +
'Recibes el mensaje de un cliente y la lista COMPLETA de autos en stock.\n' +
'Identifica que auto o autos de la lista pide, aunque lo escriba mal, abreviado,\n' +
'foneticamente, en otro orden o con otro nombre comercial.\n' +
'Responde SOLO JSON: {"patentes":["AAAA11"],"razon":"breve"}\n' +
'Si de verdad ninguno corresponde: {"patentes":[],"razon":"breve"}.\n' +
'No inventes autos que no esten en la lista.';

function fichaStock(it) {
  return { patente: it.patente, marca: it.brand, modelo: it.model, anio: it.year,
    km: it.km, color: it.color || '', precio: it.price || 'a consultar con el ejecutivo', estado: it.estado };
}

async function buscarStockPorLLM(mensajeCliente, items, filtros) {
  const dispo = (items || []).filter(it => it.estado !== 'vendido');
  if (!dispo.length) return null;
  const r = await openai.chat.completions.create({
    model: 'gpt-4o-mini', temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: PROMPT_STOCK },
      { role: 'user', content: JSON.stringify({ mensaje: mensajeCliente, filtros_intentados: filtros || {}, stock: dispo.map(fichaStock) }) }
    ]
  });
  const j = JSON.parse(r.choices[0].message.content || '{}');
  const pats = new Set((Array.isArray(j.patentes) ? j.patentes : []).map(p => normalizar(p)));
  const autos = dispo.filter(it => it.patente && pats.has(normalizar(it.patente)));
  if (!autos.length) {
    console.log('[CATA-STOCK-SIN-MATCH] msg="' + String(mensajeCliente).slice(0, 160) + '" norm="' + normalizar(mensajeCliente) + '" razon="' + (j.razon || '') + '"');
    return null;
  }
  // Variante de escritura nueva: el paso difuso no la encontro y el LLM si.
  console.log('[CATA-STOCK-VARIANTE] msg="' + String(mensajeCliente).slice(0, 160) + '" norm="' + normalizar(mensajeCliente) +
    '" filtros=' + JSON.stringify(filtros || {}) + ' resuelto_por=LLM patentes=' + autos.map(a => a.patente).join(',') + ' razon="' + (j.razon || '') + '"');
  return {
    modo: 'detalle', via: 'llm', total: autos.length,
    autos: autos.map(it => ({ modelo: it.model, anio: it.year, km: it.km, color: it.color || '',
      precio: it.price || 'a consultar con el ejecutivo', estado: it.estado, link: it.link, categoria: it.tipo })),
    aviso: 'COINCIDENCIA CONFIRMADA en stock. Ofrece estos autos con sus datos exactos (año, version, km, color, precio). NO digas que no esta disponible.'
  };
}

function buscarInventario(filtros = {}) {
  const todos = scrapeCache.items || [];
  // Fail-safe: si el ERP no se pudo leer, el bot NO puede concluir que un auto no existe.
  // Un fallo de lectura se veia igual que "no hay stock" y Cata respondia "no lo tenemos".
  if (!todos.length) {
    console.error('[INV-VACIO] consulta con inventario sin cargar — filtros=' + JSON.stringify(filtros) +
      ' | fuente=' + (scrapeCache.fuente || 'ninguna') + ' | ts=' + (scrapeCache.ts || 0));
    return {
      modo: 'sin_inventario', total: 0, autos: [],
      aviso: 'INVENTARIO NO DISPONIBLE POR UNA FALLA TECNICA DE LECTURA DEL ERP. ' +
        'PROHIBIDO decir, insinuar o dar a entender que el auto no esta disponible, que no lo tenemos o que no hay stock. ' +
        'Responde que estas confirmando la disponibilidad y los datos exactos con un ejecutivo y que le avisan en unos minutos. ' +
        'Si el cliente no dijo marca/modelo, pideselo para dejarlo registrado.'
    };
  }
  const nMarca = _normInv(filtros.marca), nModelo = _normInv(filtros.modelo), nCat = _normInv(filtros.categoria);
  const noDisp = it => it.estado === 'vendido' || it.estado === 'reservado';
  const coincide = it => {
    // Match normalizado + difuso (tildes, guiones, espacios, typos, "equis trail", año dentro del modelo)
    if (nMarca && !(calzaTexto(filtros.marca, it.brand) || calzaTexto(filtros.marca, it.model))) return false;
    if (nModelo && !calzaTexto(filtros.modelo, it.model)) return false;
    if (nCat && !calzaCategoria(filtros.categoria, it.tipo)) return false;
    // El precio solo filtra cuando se busca por criterio; si el cliente ya nombró un modelo NO se descarta
    // por precio (el precio del aviso en Chileautos/ML casi nunca coincide con el del sitio).
    if (!nModelo) {
      if (typeof filtros.precioMax === 'number' && (it.price || 0) > filtros.precioMax) return false;
      if (typeof filtros.precioMin === 'number' && (it.price || 0) < filtros.precioMin) return false;
    }
    return true;
  };
  const items = todos.filter(it => coincide(it) && (filtros.incluirVendidos || !noDisp(it)));
  console.log('[INV-TOOL]', JSON.stringify(filtros), '->', items.length, 'de', todos.length, 'en cache');

  if (nModelo && items.length === 0) {
    const noDispon = todos.filter(it => coincide(it) && noDisp(it));
    return {
      modo: 'detalle', total: 0, autos: [],
      reservadosOVendidos: noDispon.map(it => ({ modelo: it.model, anio: it.year, estado: it.estado })),
      aviso: 'NO AFIRMES QUE NO ESTA DISPONIBLE. Sin coincidencia para ese modelo en la búsqueda. ANTES de decir que no está disponible, revisa <INVENTARIO_DISPONIBLE> completo (el nombre del aviso puede venir con otra grafía o versión). Solo afirma "no disponible" si realmente no aparece o su Estado es reservado/vendido.',
      otrosDeLaMarca: nMarca ? todos.filter(it => !noDisp(it) && (_normInv(it.brand) === nMarca || _normInv(it.model).includes(nMarca))).slice(0, 8).map(it => it.model) : undefined
    };
  }

  if (filtros.modelo) {
    return {
      modo: 'detalle',
      total: items.length,
      autos: items.map(it => ({
        modelo: it.model, anio: it.year, km: it.km, color: it.color || '', precio: it.price || 'a consultar con el ejecutivo',
        estado: it.estado, link: it.link, categoria: it.tipo
      }))
    };
  }

  const grupos = {};
  for (const it of items) {
    const key = (it.model || '').trim();
    if (!key) continue;
    if (!grupos[key]) grupos[key] = { modelo: key, cantidad: 0, precioDesde: null };
    grupos[key].cantidad++;
    if ((it.price||0) > 0 && (grupos[key].precioDesde === null || it.price < grupos[key].precioDesde)) grupos[key].precioDesde = it.price;
  }
  return {
    modo: 'resumen',
    totalModelos: Object.keys(grupos).length,
    totalUnidades: items.length,
    modelos: Object.values(grupos)
  };
}

const INVENTORY_TOOL = {
  type: 'function',
  function: {
    name: 'buscar_inventario',
    description: 'Busca en el inventario real y actualizado de RMG Autos. Úsala SIEMPRE que el cliente pregunte por autos disponibles usando cualquier criterio: marca, modelo, categoría (SUV, sedán, hatchback, etc.), rango de precio, o combinaciones de estos (ej: "autos de menos de 15 millones", "qué SUV tienen", "busco Peugeot", "tienes 208"). Si NO se especifica "modelo", devuelve un resumen agrupado por modelo con la cantidad de unidades de cada uno, para que el cliente elija. Si SÍ se especifica "modelo" (porque el cliente ya nombró uno puntual), devuelve el detalle completo (año, km, precio, estado, link) de cada unidad de ese modelo. Nunca cuentes ni enumeres el inventario a mano leyendo el texto — siempre usa esta función para cualquier búsqueda de más de un auto.',
    parameters: {
      type: 'object',
      properties: {
        marca: { type: 'string', description: "Marca del vehículo, ej: 'Peugeot', 'Chevrolet'. Opcional." },
        modelo: { type: 'string', description: "Modelo específico ya elegido por el cliente, ej: '208', '2008', 'Partner', '3008'. Solo se envía cuando el cliente ya nombró un modelo puntual, no una marca genérica." },
        categoria: { type: 'string', description: "Categoría/tipo del vehículo, ej: 'SUV', 'Sedán', 'Hatchback', 'Pickup'. Opcional." },
        precioMax: { type: 'number', description: 'Precio máximo en pesos chilenos (sin puntos ni signo), ej: 15000000 para "menos de 15 millones". Opcional.' },
        precioMin: { type: 'number', description: 'Precio mínimo en pesos chilenos. Opcional.' }
      }
    }
  }
};

// nov-2026: la web ya no es fuente de inventario. Solo se lee para obtener el link (y la categoría)
// de cada auto. Escribe en webCache; el inventario del bot (scrapeCache) viene del ERP.
let webCache = { ts: 0, data: '', items: [] };
async function scrapeWebLinks() {
  const now = Date.now();
  if (webCache.items && webCache.items.length && (now - webCache.ts) < 30 * 60 * 1000) return webCache.data;
  try {
    const UA = {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
      'Accept-Language': 'es-CL,es;q=0.9,en;q=0.8',
      'Referer': 'https://rmgautos.cl/',
      'Cache-Control': 'no-cache'
    };
    const liCountRE = /<li[^>]*class="[^"]*\bproduct\b[^"]*"[^>]*>/gi;
    let html = '';
    for (let page = 1; page <= 10; page++) {
      const url = page === 1 ? RMG_SCRAPE_URL : RMG_SCRAPE_URL + 'page/' + page + '/';
      let pageHtml;
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(20000), headers: UA });
        console.log('[RMG-Scraper] fetch ' + url + ' -> HTTP ' + r.status);
        if (!r.ok) {
          const errBody = await r.text().catch(() => '');
          console.warn('[RMG-Scraper] HTTP ' + r.status + ' en ' + url + ' — body(300): ' + errBody.slice(0, 300).replace(/\s+/g, ' '));
          break;
        }
        pageHtml = await r.text();
      } catch(eFetch) { console.warn('[RMG-Scraper] fetch excepción en ' + url + ':', eFetch.message); break; }
      const count = (pageHtml.match(liCountRE) || []).length;
      console.log('[RMG-Scraper] página ' + page + ': ' + count + ' productos');
      if (count === 0) {
        console.warn('[RMG-Scraper] 0 productos, largo html=' + pageHtml.length + ' — snippet(400): ' + pageHtml.slice(0, 400).replace(/\s+/g, ' '));
        break;
      }
      html += pageHtml;
    }

    const liRE = /<li[^>]*class="[^"]*\bproduct\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi;
    const parsePrecio = s => parseInt((s||'').replace(/\./g,'').replace(/,/g,'').replace(/[^\d]/g,''), 10) || 0;

    const structuredItems = [];
    const autos = [];
    let autoIdx = 0;
    let m;

    while ((m = liRE.exec(html)) !== null) {
      const block = m[1];

      // Link
      const linkM = block.match(/href="(https:\/\/rmgautos\.cl\/producto\/[^"]+)"/);
      if (!linkM) continue;

      // Nombre desde alt de img (estructura confirmada)
      const nameM = block.match(/<img[^>]+alt="([^"]+)"/i);
      if (!nameM) continue;
      const fullTitle = nameM[1].trim();
      if (!fullTitle) continue;

      const cardLink = linkM[1].replace(/\/$/, '');

      // Estado: disponible / vendido / recien llegado / oferta exclusiva
      const estadoM = block.match(/class="rmg-product-status[^"]*">([^<]+)</i);
      const estado = estadoM ? estadoM[1].trim().toLowerCase() : 'disponible';

      // Precios: <bdi><span ...>&#36;</span>13.990.000</bdi> — capturar tras </span>
      const bdiMatches = [...block.matchAll(/<bdi>[\s\S]*?<\/span>([\d.,]+)<\/bdi>/gi)];
      const precioCredito = parsePrecio(bdiMatches[0]?.[1] || '');
      const precioLista   = parsePrecio(bdiMatches[1]?.[1] || bdiMatches[0]?.[1] || '');

      // Texto plano para extraer año, km, combustible, tipo
      const txt = block.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

      // Año: 4 dígitos entre 2000-2030
      // Prioriza el año desde el campo etiquetado 'AÑO:' (evita confundir con modelos numericos como '2008')
      const annoLabelM = txt.match(/A[ÑN]O\s*:?\s*(20[0-2]\d)/i);
      const annoM = annoLabelM || txt.match(/\b(20[012]\d)\b/);
      const anno = annoM ? parseInt(annoM[1], 10) : null;

      // Km: número seguido de "km"
      const kmM = txt.match(/([\d.,]+)\s*km/i);
      const km = kmM ? parseInt(kmM[1].replace(/[^\d]/g,''), 10) : 0;

      // Combustible
      const fuelM = txt.match(/\b(gasolina|diesel|diésel|electrico|eléctrico|híbrido|hibrido|gas)\b/i);
      const fuelStr = fuelM ? fuelM[1].toUpperCase() : '';

      // Tipo/categoría (SUV, Sedan, Hatchback, Pickup, Furgón, etc.)
      const tipoM = block.match(/class="rmg-chip[^"]*">([^<]+)<\/span>/i);
      const tipo = tipoM ? tipoM[1].trim() : '';

      // Marca
      const marcaM = fullTitle.match(MARCAS_RE);
      const marca = marcaM ? marcaM[0].toUpperCase() : fullTitle.split(' ')[0].toUpperCase();

      const highlights = [anno ? 'Año '+anno : '', km ? km.toLocaleString('es-CL')+' km' : '', fuelStr].filter(Boolean).join(' · ');
      const pSign = String.fromCharCode(36);

      autos.push('- '+fullTitle+(anno?' '+anno:'')+(tipo?' | Categoria: '+tipo:'')+' | '+(km?km.toLocaleString('es-CL')+' km':'km n/d')+' | Lista: '+pSign+(precioLista||0).toLocaleString('es-CL')+' | Credito: '+pSign+(precioCredito||0).toLocaleString('es-CL')+(fuelStr?' | '+fuelStr:'')+' | Estado: '+estado+' | Link: '+cardLink);

      structuredItems.push({
        id:             'RMG-'+(++autoIdx),
        brand:          marca,
        model:          fullTitle,
        year:           anno,
        stock:          estado === 'vendido' ? 0 : 1,
        estado:         estado,
        price:          precioLista || precioCredito,
        precio_lista:   precioLista,
        precio_credito: precioCredito,
        km:             km ? km.toLocaleString('es-CL')+' km' : '',
        fuel:           fuelStr,
        tipo,
        transmision:    '',
        link:           cardLink,
        highlights
      });
    }

    if (structuredItems.length === 0) throw new Error('0 autos encontrados en rmgautos.cl');

    webCache = { ts: now, data: [...new Set(autos)].join('\n'), items: structuredItems };
    console.log('[WEB-LINKS] ' + structuredItems.length + ' fichas leídas de rmgautos.cl (solo links)');
    return webCache.data;
  } catch(e) {
    console.warn('[WEB-LINKS] Error:', e.message, '- se mantienen los links anteriores');
    return webCache.data || '';
  }
}

/* [NODO FANTASMA DESTRUIDO: Cron Viejo (Variable tenant)] */

// ── INVENTARIO DESDE EL ERP RMG (nov-2026) ────────────────────────────
// Fuente única: stock vivo del ERP (gestion.rmgautos.cl) a través de rmg-mcp-gateway /erp-rmg.
// Variables en Render (rmg-autos-bot): ERP_GATEWAY_SECRET (obligatoria), ERP_GATEWAY_URL (opcional).
const INV_TENANT = 'demo_automotora';
const normInv = (v) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
// Categoría por modelo (el ERP no la guarda). La web, si trae la ficha, tiene prioridad.
const CATEGORIA_MODELO = {
  'X TRAIL': 'SUV', '5008': 'SUV', '3008': 'SUV', '2008': 'SUV', 'GROOVE': 'SUV', 'MOKKA': 'SUV', 'WRANGLER': 'SUV',
  'JOURNEY': 'SUV', 'JOLION': 'SUV', 'TERRITORY': 'SUV', 'TRACKER': 'SUV', 'ECOSPORT': 'SUV', 'SPORTAGE': 'SUV',
  'C5': 'SUV', 'COMPASS': 'SUV', 'DUSTER': 'SUV', 'QASHQAI': 'SUV', 'TIVOLI': 'SUV', 'KICKS': 'SUV', 'CRETA': 'SUV',
  'RANGER': 'Pickup', 'LANDTREK': 'Pickup', 'F150': 'Pickup', 'F 150': 'Pickup', 'SILVERADO': 'Pickup', 'HILUX': 'Pickup',
  'NAVARA': 'Pickup', 'L200': 'Pickup', 'T6': 'Pickup', '700': 'Pickup', 'D MAX': 'Pickup',
  '208': 'Hatchback', 'GOL': 'Hatchback', 'CLIO': 'Hatchback', 'MORNING': 'Hatchback', 'RIO': 'Hatchback',
  'TIIDA': 'Hatchback', 'ONIX': 'Hatchback', 'FOCUS': 'Hatchback', 'SWIFT': 'Hatchback',
  'SAIL': 'Sedán', 'PRISMA': 'Sedán', 'CITY': 'Sedán', 'ARRIZO': 'Sedán', 'VERSA': 'Sedán', 'YARIS': 'Sedán',
  'COMBO': 'Furgón', 'PARTNER': 'Furgón', 'RIFTER': 'Furgón', 'EXPERT': 'Furgón', 'BOXER': 'Furgón', 'BERLINGO': 'Furgón',
  'TRAVELLER': 'Van'
};
function categoriaDe(modelo) {
  const m = ' ' + normInv(modelo) + ' ';
  for (const k of Object.keys(CATEGORIA_MODELO)) if (m.includes(' ' + k + ' ')) return CATEGORIA_MODELO[k];
  return '';
}
// Busca la ficha web del mismo auto: misma marca, modelo contenido en el título, mismo año; desempata por km.
function fichaWeb(marca, modelo, anno, km) {
  const mm = normInv(modelo);
  const cands = (webCache.items || []).filter(w => normInv(w.brand) === normInv(marca) && normInv(w.model).includes(mm) && (!anno || !w.year || Number(w.year) === anno));
  if (!cands.length) return null;
  const kmDe = (w) => parseInt(String(w.km || '').replace(/[^\d]/g, ''), 10) || 0;
  return cands.sort((a, b) => Math.abs(kmDe(a) - km) - Math.abs(kmDe(b) - km))[0];
}
// Estado de la última lectura del ERP. Lo expone /api/inventario/estado y lo usa el
// arranque para no quedarse callado cuando el inventario no se puede leer.
let invEstado = { ok: false, ts: 0, autos: 0, error: 'sin lectura todavia', variable: null };
async function stockDesdeGateway() {
  const url = process.env.ERP_GATEWAY_URL || 'https://rmg-mcp-gateway.onrender.com/erp-rmg';
  // El secreto del gateway puede venir con cualquiera de estos nombres: en Render el
  // servicio del gateway lo guarda como MCP_SECRET_RMG. Se acepta el primero que exista
  // para que un nombre distinto no deje a Cata sin inventario.
  const NOMBRES_SECRETO = ['ERP_GATEWAY_SECRET', 'MCP_SECRET_RMG', 'MCP_SECRET'];
  const nombre = NOMBRES_SECRETO.find(n => (process.env[n] || '').trim().length >= 32);
  const secret = nombre ? process.env[nombre].trim() : '';
  invEstado.variable = nombre || null;
  if (!secret) throw new Error('falta el secreto del gateway: define ERP_GATEWAY_SECRET (o MCP_SECRET_RMG) en Render con el mismo valor que MCP_SECRET_RMG del servicio rmg-mcp-gateway');
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + secret },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'erp_consulta_lectura', arguments: { destino: 'stock', accion: 'getall', limite: 500 } } }),
    signal: AbortSignal.timeout(90000) // plan Free del gateway: ~50 s en despertar
  });
  const txt = await r.text();
  if (!r.ok) throw new Error('gateway HTTP ' + r.status);
  const linea = txt.trim().startsWith('{') ? txt : (txt.split('\n').filter(l => l.startsWith('data:')).pop() || '').slice(5);
  const msg = JSON.parse(linea);
  const contenido = msg?.result?.content?.[0]?.text;
  if (!contenido || msg.result.isError) throw new Error('gateway: ' + String(contenido || 'sin datos').slice(0, 200));
  const datos = JSON.parse(contenido);
  if (datos.mostrando !== undefined && datos.total > datos.mostrando) console.warn('[INV-ERP] el ERP tiene', datos.total, 'fichas y se leyeron', datos.mostrando);
  return datos.filas || [];
}
function armarInventario(filas) {
  const pSign = String.fromCharCode(36);
  const autos = [], items = [];
  for (const r of filas) {
    if (/factur|vendid|anulad/i.test(r.estadostock || '')) continue;      // fuera: vendidos y anulados
    const marca = String(r.marca || '').trim().toUpperCase();
    const modelo = String(r.modelo || '').trim();
    const version = String(r.version || '').trim();
    const anno = Number(r.anno) || null;
    const kmN = Number(r.kilometraje) > 1 ? Number(r.kilometraje) : 0;   // 1 = km no cargado
    const precio = Number(r.ventaiva) > 1 ? Number(r.ventaiva) : 0;      // 1 = precio no cargado
    const estado = /bloque|reserv/i.test(r.estadostock || '') ? 'reservado' : 'disponible';
    const titulo = `${marca} ${modelo} ${version}`.replace(/\s+/g, ' ').trim();
    const w = fichaWeb(marca, modelo, anno, kmN);
    const link = w?.link || 'https://rmgautos.cl/autos-usados/';
    const tipo = w?.tipo || categoriaDe(modelo);
    const km = kmN ? kmN.toLocaleString('es-CL') + ' km' : '';
    autos.push('- ' + titulo + (anno ? ' ' + anno : '') + (tipo ? ' | Categoria: ' + tipo : '') + ' | ' + (km || 'km n/d') +
      ' | Precio lista: ' + (precio ? pSign + precio.toLocaleString('es-CL') : 'a consultar con el ejecutivo') +
      ' | Estado: ' + estado + ' | Link: ' + link);
    items.push({
      id: 'ERP-' + r.idstock, brand: marca, model: titulo, year: anno, stock: 1, estado,
      price: precio, precio_lista: precio, precio_credito: 0, km, fuel: w?.fuel || '', tipo, transmision: '',
      link, patente: r.patente || '', color: String(r.color || '').trim(), highlights: [anno ? 'Año ' + anno : '', km, r.color || ''].filter(Boolean).join(' · ')
    });
  }
  return { autos, items };
}
let invErpEnCurso = null;
async function cargarInventarioERP(forzar = false) {
  const now = Date.now();
  if (!forzar && scrapeCache.fuente === 'erp' && scrapeCache.items?.length && (now - scrapeCache.ts) < 10 * 60 * 1000) return scrapeCache.data;
  if (invErpEnCurso) return invErpEnCurso;
  invErpEnCurso = (async () => {
    try {
      try { await scrapeWebLinks(); } catch (_) {}
      const { autos, items } = armarInventario(await stockDesdeGateway());
      if (!items.length) throw new Error('ERP: 0 autos en stock');
      scrapeCache = { ts: now, data: autos.join('\n'), items, fuente: 'erp' };
      invEstado = { ...invEstado, ok: true, ts: now, autos: items.length, error: null };
      try { await tWrite(F.inventory, INV_TENANT, items); } catch (eW) { console.warn('[INV-ERP] no se pudo guardar respaldo:', eW.message); }
      console.log('[INV-ERP] ' + items.length + ' autos desde el ERP (links web: ' + (webCache.items || []).length + ')');
    } catch (e) {
      invEstado = { ...invEstado, ok: false, error: e.message, tsError: Date.now() };
      // error, no warn: si esto falla Cata deja de poder ofrecer autos.
      console.error('[INV-ERP] FALLO LA LECTURA DEL ERP, Cata queda sin inventario:', e.message,
        '| cache=' + (scrapeCache.items?.length || 0) + ' autos, fuente=' + (scrapeCache.fuente || 'ninguna'));
    } finally { invErpEnCurso = null; }
    return scrapeCache.data || '';
  })();
  return invErpEnCurso;
}
// Compatibilidad: endpoints existentes siguen llamando scrapeRMG(); ahora significa "inventario del ERP".
async function scrapeRMG() { return cargarInventarioERP(); }

// Arranque: última lectura buena del ERP guardada (solo fichas ERP-*), y luego lectura en vivo.
(async () => {
  try {
    const guardado = await tRead(F.inventory, INV_TENANT, []);
    if (Array.isArray(guardado) && guardado.length && String(guardado[0].id || '').startsWith('ERP-')) {
      const { autos } = { autos: guardado.map(i => '- ' + i.model + (i.year ? ' ' + i.year : '') + (i.tipo ? ' | Categoria: ' + i.tipo : '') + ' | ' + (i.km || 'km n/d') + ' | Precio lista: ' + (i.precio_lista ? String.fromCharCode(36) + Number(i.precio_lista).toLocaleString('es-CL') : 'a consultar con el ejecutivo') + ' | Estado: ' + i.estado + ' | Link: ' + i.link) };
      scrapeCache = { ts: 0, data: autos.join('\n'), items: guardado, fuente: 'erp' };
      console.log('[BOOT] inventario ERP guardado:', guardado.length, 'autos (se refresca en vivo)');
    }
  } catch (e) { console.warn('[BOOT] sin respaldo de inventario ERP:', e.message); }
  await cargarInventarioERP(true);
  if (scrapeCache.fuente !== 'erp' || !scrapeCache.items?.length) {
    const retry = setInterval(async () => {
      await cargarInventarioERP(true);
      if (scrapeCache.fuente === 'erp' && scrapeCache.items?.length) clearInterval(retry);
    }, 2 * 60 * 1000);
  }
})();
// Cron: ERP cada 10 min (mantiene además despierto el gateway). Los links web se refrescan dentro (cache 30 min).
setInterval(() => { cargarInventarioERP(true).catch(e => console.warn('[INV-ERP-Cron]', e.message)); }, 10 * 60 * 1000);

function invStr(inv){if(!Array.isArray(inv)||!inv.length)return'(sin inventario)';return inv.map(i=>`- [${i.id}] ${i.brand||''} ${i.model}${i.year?' '+i.year:''} | Stock:${i.stock} | $${(i.price||0).toLocaleString('es-CL')}${i.fuel?'|'+i.fuel:''}${i.highlights?'|'+i.highlights:''}`).join('\n');}

// ── Prompt camaleónico: nombre del asesor asignado ─────────

function parseJ(raw){if(!raw)return null;const a=raw.indexOf('{'),b=raw.lastIndexOf('}');if(a===-1||b===-1)return null;try{return JSON.parse(raw.slice(a,b+1));}catch{return null;}}
function fueraH(txt){const m=(txt||'').match(/(\d{1,2})\s*(?::|\.)?\s*(\d{2})?\s*(am|pm|hrs?|h)?/i);if(!m)return false;let h=parseInt(m[1],10);const min=parseInt(m[2]||'0',10);const mer=(m[3]||'').toLowerCase();if(mer==='pm'&&h<12)h+=12;if(mer==='am'&&h===12)h=0;const total=h*60+min;return total<570||total>=1110;}



const SHIELD=['body elite','bodyelite','botox','lipo','lipoescultura','liposuccion','estetica','estética','masaje','masajes','doctora','tratamiento','acido hialuronico'];
const SHIELD_R='¡Hola! Este número es de Automotora Andes 🚗 Para Body Elite ve a su Instagram. ¡Gracias!';
function isShield(t){if(!t)return false;const n=t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');return SHIELD.some(k=>n.includes(k.normalize('NFD').replace(/[\u0300-\u036f]/g,'')));}

function esFormularioComprasRMG(body) {
  if (!body || typeof body !== 'string') return false;
  const b = body.toLowerCase();

  // Detección 1: formulario completo Meta. Las etiquetas pueden venir cortas ("Marca y Modelo:")
  // o como la pregunta completa que reconstruye el Flow ("¿Cuál es la marca y modelo de tu
  // vehículo?:") — por eso se permite texto intermedio entre la palabra clave y los dos puntos.
  const signals = [
    /complet[eé] el formulario/i.test(b),
    /full name\s*:/i.test(b),
    /marca y modelo[^:\n]{0,60}:/i.test(b),
    /patente[^:\n]{0,60}:/i.test(b),
    /(precio estimado[^:\n]{0,60}:|cu[aá]nto esperas recibir[^:\n]{0,60}:)/i.test(b)
  ].filter(Boolean).length;
  if (signals >= 3) return true;

  // Detección 2: mensajes libres de venta de vehículo
  const keywordsFuertes = [
    /compramos tu auto/i,
    /compramos tu vehículo/i,
    /vendo mi (auto|vehículo|camioneta|suv)/i,
    /quiero vender mi (auto|vehículo|camioneta|suv)/i,
    /tengo un auto para vender/i,
    /me gustaría vender mi (auto|vehículo)/i
  ];
  return keywordsFuertes.some(rx => rx.test(b));
}

function parseFormularioComprasRMG(body) {
  const grab = (rx) => { const m = body.match(rx); return m ? m[1].trim() : ''; };
  const nombre = grab(/full name\s*:\s*([^\n¿]+?)(?=\s*(?:¿|Año|Año|WhatsApp|Phone|Marca|Email|Patente|Precio)|$)/i);
  const marcaModelo = grab(/marca y modelo[^:\n]{0,60}:\s*([^\n¿]+?)(?=\s*(?:¿|Año|Año|WhatsApp|Phone|Full|Email|Patente|Precio)|$)/i);
  // El bloque "año y kilometraje" (o "kilometraje y año") puede traer los dos valores en cualquier
  // orden ("2019 45000" o "45000 km 2019") según cómo el cliente/Flow los haya escrito.
  const kmAnoBlock = grab(/(?:año y kilometraje|kilometraje y año)[^:\n]{0,60}:\s*([^\n¿]+?)(?=\s*¿|\n|$)/i);
  let año = '', km = '';
  if (kmAnoBlock) {
    const mAño = kmAnoBlock.match(/(19|20)\d{2}/);
    año = mAño ? mAño[0] : '';
    const resto = mAño ? kmAnoBlock.replace(mAño[0], '') : kmAnoBlock;
    const mKm = resto.match(/([\d.,]{3,})/);
    km = mKm ? mKm[1].replace(/[.,]/g, '') : '';
  }
  const precio = grab(/(?:precio estimado[^:\n]{0,60}:|cuánto esperas recibir[^:\n]{0,60}:)\s*([^\n¿]+?)(?=\s*¿|\n|$)/i);
  const patente = grab(/patente[^:\n]{0,60}:\s*([^\n,¿]+?)(?=[,¿\n]|$)/i);
  const email = grab(/email\s*:\s*([^\s,]+@[^\s,]+)/i);
  const telefono = grab(/(?:whatsapp number|phone number)[^:\n]{0,20}:\s*(\+?\d[\d\s]+)/i);
  return { nombre, marcaModelo, año, km, precio, patente, email, telefono };
}

// Extrae los datos del formulario directamente desde el objeto crudo del WhatsApp Flow (nfm_reply),
// buscando por fragmentos en el NOMBRE de cada clave (no por regex sobre texto reconstruido). Esto es
// mas robusto que parseFormularioComprasRMG porque no depende de que el Flow use exactamente las
// etiquetas "Full Name:", "Marca y Modelo:", etc. -- funciona con cualquier nombre de campo que Meta
// haya generado al armar el formulario, mientras el nombre contenga una palabra reconocible.
function extraerDeFormularioNativo(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const entries = Object.entries(obj).map(([k, v]) => [String(k).toLowerCase().replace(/[_\-\s]/g, ''), v]);
  const buscar = (...fragmentos) => {
    for (const [k, v] of entries) {
      if (fragmentos.some(f => k.includes(f)) && v !== undefined && v !== null && String(v).trim() !== '') {
        return String(v).trim();
      }
    }
    return '';
  };
  return {
    nombre: buscar('fullname', 'nombrecompleto', 'nombre', 'name'),
    marcaModelo: buscar('marcaymodelo', 'marcamodelo', 'vehiculo', 'vehicle', 'marca', 'modelo', 'car'),
    año: buscar('ano', 'anio', 'year'),
    km: buscar('kilometraje', 'kilometros', 'mileage', 'km'),
    precio: buscar('precioestimado', 'precio', 'price', 'valoresperado', 'valor'),
    patente: buscar('patente', 'plate', 'placa'),
    email: buscar('email', 'correo', 'mail'),
    telefono: buscar('whatsappnumber', 'telefono', 'phone', 'celular'),
    _raw: obj
  };
}

// Cuentas que NUNCA entran al rotativo aunque tengan rol 'vendedor' (gerencia / compras / RMG Parts).
// También se puede excluir a cualquiera poniendo noRotar:true en su usuario.
// dic-2026 (JC, 21-dic): Luisa Zapata (Lzapata) vuelve al rotativo de ventas como una
// vendedora mas: rotativo = Cfracachan + Dbrito + Lzapata, 1 lead cada uno (las tres con
// role 'vendedor', sin ponderacion JR). Aplica a la asignacion inicial y a la reasignacion
// por SLA de 30 min (ambas usan rrNext). 'Dnarvaez' sigue fuera del rotativo de autos.
// Los leads de RMG Conect NO cambian: van por CONECT_ASSIGNEE (asignacion fija a Lzapata,
// independiente de este Set) y el SLA de 30 min los excluye con !esLeadConect(l).
const NO_ROTAR = new Set(['rmgparts', 'comprador', 'gerente', 'Dnarvaez']);
// Perfil "Vendedor JR": mismo rol funcional que un vendedor, pero en el rotativo
// recibe 1 lead cada 2 vueltas (ponderacion 2x1). Ver rrSecuencia().
const ROL_JR = 'vendedor_jr';
const esVendedorRol = r => r === 'vendedor' || r === ROL_JR;
const rolEfectivo = r => (r === ROL_JR ? 'vendedor' : r);
const esRotable = u => !!u && esVendedorRol(u.role) && !NO_ROTAR.has(u.username) && !u.noRotar && (!u.status || u.status === 'Activo');
async function getSellers(tenant) {
  const allUsers = await tRead(F.users, tenant);
  return allUsers.filter(esRotable);
}
// Secuencia del rotativo con ponderacion: los vendedores full aparecen 2 veces por
// macro-vuelta y los JR una sola vez. Con v1,v2 full y v3 JR queda:
// v1, v2, v1, v2, v3, v1, v2, v1, v2, v3 ...
function rrSecuencia(list){
  const full=list.filter(u=>u.role!==ROL_JR);
  const jr=list.filter(u=>u.role===ROL_JR);
  if(!jr.length)return list.slice();
  if(!full.length)return jr.slice();
  return full.concat(full,jr);
}
async function rrNext(tenant,exclude=null){const sl=await getSellers(tenant);if(!sl.length)return null;const pool=exclude?sl.filter(s=>s.username!==exclude):sl;const list=pool.length?pool:sl;const seq=rrSecuencia(list);if(!seq.length)return null;const rr=await read(F.rr);const idx=(rr[tenant]||0)%seq.length;rr[tenant]=(idx+1)%seq.length;await write(F.rr,rr);return seq[idx];}

async function readConfigWithRouting(tenant) {
  const cfg = await read(F.config);
  if (!cfg[tenant]) cfg[tenant] = {};
  if (!cfg[tenant].leadRouting) cfg[tenant].leadRouting = { defaultAssignee: null, comprasAssignees: [] };
  return cfg;
}

async function getDefaultAssignee(tenant) {
  try {
    const cfg = await readConfigWithRouting(tenant);
    const username = cfg[tenant].leadRouting.defaultAssignee;
    if (username) {
      const users = await tRead(F.users, tenant);
      const u = users.find(x => x.username === username && (!x.status || x.status === 'Activo'));
      if (u && esRotable(u)) return u;
      if (u) console.warn('[getDefaultAssignee] defaultAssignee "' + username + '" no es vendedor rotable — se ignora y se usa rotativo');
    }
  } catch(e) { console.error('[getDefaultAssignee]', e.message); }
  // Fallback: antes caía en el primer usuario admin (amontonaba leads normales en la cuenta de gerencia).
  // Ahora rota entre vendedores activos, igual que el resto del sistema.
  const rrPick = await rrNext(tenant);
  if (rrPick) return rrPick;
  const users = await tRead(F.users, tenant);
  return users.find(u => u.role === 'admin') || { username: 'vendedor1' };
}

async function getComprasAssignee(tenant) {
  try {
    const cfg = await readConfigWithRouting(tenant);
    const list = cfg[tenant].leadRouting.comprasAssignees || [];
    const users = await tRead(F.users, tenant);
    if (list.length) {
      const active = list.map(un => users.find(u => u.username === un && u.status !== 'Inactivo')).filter(Boolean);
      if (active.length) {
        const rr = await read(F.rr);
        const key = tenant + '_compras';
        const i = (rr[key] || 0) % active.length;
        rr[key] = i + 1;
        await write(F.rr, rr);
        return active[i];
      }
    }
    // Fallback: usuario 'comprador' si existe y está activo
    const comprador = users.find(u => u.username === 'comprador' && u.status !== 'Inactivo');
    if (comprador) return comprador;
  } catch(e) { console.error('[getComprasAssignee]', e.message); }
  return await getDefaultAssignee(tenant);
}

async function getConectAssignee(tenant) {
  try {
    const users = await tRead(F.users, tenant);
    const u = users.find(x => x.username === CONECT_ASSIGNEE && x.status !== 'Inactivo');
    if (u) return u;
  } catch(e) { console.error('[getConectAssignee]', e.message); }
  return await getDefaultAssignee(tenant);
}

function _santiagoNowString() {
  try {
    return new Intl.DateTimeFormat('es-CL', { timeZone: 'America/Santiago', hour: 'numeric', minute: 'numeric', hour12: false, weekday: 'long' }).format(new Date());
  } catch (e) {
    return 'ERROR:' + e.message;
  }
}

function enHorarioHabil() {
  try {
    const d = new Date();
    const options = { timeZone: 'America/Santiago', hour: 'numeric', minute: 'numeric', hour12: false, weekday: 'long' };
    const formatter = new Intl.DateTimeFormat('es-CL', options);
    const parts = formatter.formatToParts(d);

    let hour = null, minute = null, weekday = '';
    for (const p of parts) {
      if (p.type === 'hour') hour = parseInt(p.value, 10);
      if (p.type === 'minute') minute = parseInt(p.value, 10);
      if (p.type === 'weekday') weekday = p.value.toLowerCase();
    }

    if (hour === null || minute === null || !weekday || isNaN(hour) || isNaN(minute)) {
      console.error('[TZ-ERROR] enHorarioHabil: Intl no devolvio hour/minute/weekday validos. parts=', JSON.stringify(parts), '| TZ env:', process.env.TZ, '| Node:', process.version);
      return false;
    }

    if (weekday === 'domingo') return false;

    const totalMins = hour * 60 + minute;
    const startMins = 10 * 60;
    const endMins = 18 * 60 + 30;

    if (weekday === 'sábado' || weekday === 'sabado') {
        return totalMins >= startMins && totalMins <= (14 * 60);
    }

    return totalMins >= startMins && totalMins <= endMins;
  } catch (e) {
    console.error('[TZ-ERROR] enHorarioHabil lanzo excepcion, se congela SLA por seguridad:', e.message, '| TZ env:', process.env.TZ, '| Node:', process.version);
    return false;
  }
}

function _pretendSantiagoMs(date) {
  const options = { timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
  const parts = new Intl.DateTimeFormat('en-US', options).formatToParts(date);
  const o = {};
  for (const p of parts) if (p.type !== 'literal') o[p.type] = p.value;
  let hh = parseInt(o.hour, 10); if (hh === 24) hh = 0;
  return Date.UTC(parseInt(o.year, 10), parseInt(o.month, 10) - 1, parseInt(o.day, 10), hh, parseInt(o.minute, 10), parseInt(o.second, 10));
}

function businessMinutesBetween(fromDate, toDate) {
  const from = new Date(fromDate), to = new Date(toDate);
  if (isNaN(from.getTime()) || isNaN(to.getTime()) || to <= from) return 0;
  const pf = _pretendSantiagoMs(from);
  const pt = _pretendSantiagoMs(to);
  const DAY = 86400000;
  let dayStart = Math.floor(pf / DAY) * DAY;
  let total = 0;
  while (dayStart < pt) {
    const wd = new Date(dayStart).getUTCDay();
    let winStartMin = null, winEndMin = null;
    if (wd >= 1 && wd <= 5) { winStartMin = 10 * 60; winEndMin = 18 * 60 + 30; }
    else if (wd === 6) { winStartMin = 10 * 60; winEndMin = 14 * 60; }
    if (winStartMin !== null) {
      const winStart = dayStart + winStartMin * 60000;
      const winEnd = dayStart + winEndMin * 60000;
      const ovStart = Math.max(winStart, pf, dayStart);
      const ovEnd = Math.min(winEnd, pt, dayStart + DAY);
      if (ovEnd > ovStart) total += (ovEnd - ovStart) / 60000;
    }
    dayStart += DAY;
  }
  return total;
}

function calcAlert(lead){
  // Si no estamos en horario hábil, el SLA se congela en 'fresh' (a menos que ya estuviera crítico/en riesgo antes de cerrar)
  if (!enHorarioHabil()) {
      return lead.alertLevel || 'none'; 
  }

  if(FINAL_ST.has(lead.status))return'none';
  if(lead.status==='esperando_respuesta_chileautos'||lead.status==='esperando_respuesta_general')return'none';
  if(lead.status==='Reservado'){
    const ref=lead.reservadoAt||lead.lastInteraction;
    if(!ref)return'none';
    const hrs=(Date.now()-new Date(ref).getTime())/3600000;
    return hrs>72?'critical':hrs>48?'risk':'fresh';
  }
  const applies=lead.status==='Nuevo'||lead.unread===true;
  if(!applies)return'none';
  const ref=(lead.status==='esperando_respuesta_chileautos'||lead.status==='esperando_respuesta_general')?lead.lastInteraction:(lead.lastClientTs||lead.lastInteraction);
  if(!ref)return'none';
  const m=businessMinutesBetween(ref, new Date());
  if(m>SLA_YELLOW)return'critical';
  if(m>SLA_GREEN)return'risk';
  return'fresh';
}

async function applySlaRules(tenant){
  const leads=await tRead(F.leads,tenant);
  const allUsers=await tRead(F.users,tenant);
  let changed=false;
  for(const lead of leads){
    if(FINAL_ST.has(lead.status))continue;
    const prev=lead.alertLevel||'none';
    if(lead.status==='Reservado'&&!lead.reservadoAlertSent){
      const ref=lead.reservadoAt||lead.lastInteraction;
      const hrs=ref?(Date.now()-new Date(ref).getTime())/3600000:0;
      if(hrs>72){
        lead.reservadoAlertSent=true;changed=true;
        const admin=allUsers.find(u=>u.role==='admin');
        const assignedUser=allUsers.find(u=>u.username===lead.assignedTo)||RMG_VENDORS.find(v=>v.username===lead.assignedTo);
        const msg='🔴 RESERVA VENCIDA (+72h): '+lead.name+'. La reserva lleva más de 3 días. Acción inmediata requerida.';
        alertStaff(tenant, admin, '🔴 Reserva Vencida', msg);
        alertStaff(tenant, assignedUser, '🔴 Reserva Vencida', msg);
      }
    }
    // NOTA (06-oct-2026): este bloque calculaba `mins` vía businessMinutesBetween() para cada lead
    // 'Nuevo' en cada llamada a applySlaRules (que corre en cada GET /api/leads, cada 4s por pestaña
    // abierta) pero el único consumidor de `mins` era la reasignación automática a 30 min, congelada
    // (comentada) desde que el modelo cambió a asignador único con reasignación manual. Era cómputo
    // puro desperdiciado — se elimina. Si se reactiva la reasignación automática, recalcular `mins`
    // ahí mismo en vez de restaurar este bloque entero.
    const lvl=calcAlert(lead);
    if(lvl!==prev){lead.alertLevel=lvl;changed=true;}
    if(lead.botActive===undefined){lead.botActive=true;changed=true;}
  }
  if(changed)await tWrite(F.leads,tenant,leads);
  return leads;
}

// El dashboard filtra por fecha usando strings "YYYY-MM-DD" que representan el día calendario
// de Santiago de Chile (zona horaria del negocio), pero new Date("YYYY-MM-DD") en JS interpreta
// ese string como medianoche UTC. En un servidor cuyo proceso corre en UTC (Render por defecto),
// esto dejaba los límites del rango 3-4 horas adelantados respecto al día real en Chile, causando
// que leads creados tarde en la noche (hora Chile) del día anterior quedaran contados como si
// hubieran sido creados al día siguiente. tzOffsetMinutes calcula el offset real de Santiago para
// ese instante (soporta cualquier regla de horario de verano vigente, sin hardcodear el número).
const TZ_NEGOCIO='America/Santiago';
function tzOffsetMinutes(instant,timeZone){
  try{
    const dtf=new Intl.DateTimeFormat('en-US',{timeZone,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});
    const p=dtf.formatToParts(instant).reduce((a,x)=>{a[x.type]=x.value;return a;},{});
    const asUTC=Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second);
    return(asUTC-instant.getTime())/60000;
  }catch(e){return -180;/*fallback: UTC-3, horario habitual de Chile*/}
}
function santiagoBoundaryMs(dateStr,endOfDay){
  if(!dateStr)return null;
  const guess=new Date(dateStr+'T00:00:00Z');
  if(isNaN(guess))return null;
  const offMin=tzOffsetMinutes(guess,TZ_NEGOCIO);
  let ms=guess.getTime()-offMin*60000;
  if(endOfDay)ms+=(24*60*60*1000-1);
  return ms;
}
function parseDateRange(start,end){const s=start?santiagoBoundaryMs(start,false):null;const e=end?santiagoBoundaryMs(end,true):null;return{s,e};}
function inRange(lead,s,e){if(s===null&&e===null)return true;const ts=new Date(lead.createdAt||lead.id||0).getTime();return(s===null||ts>=s)&&(e===null||ts<=e);}
// "Gestion": leads con actividad (lastInteraction) en el rango, sin importar cuando se crearon —
// para diferenciar del conteo de "Leads Reales" (creados en el rango, funcion inRange de arriba).
function inRangeGestion(lead,s,e){if(s===null&&e===null)return true;const ts=new Date(lead.lastInteraction||lead.createdAt||lead.id||0).getTime();return(s===null||ts>=s)&&(e===null||ts<=e);}
// Motivo de Abandono (Análisis de Calidad de Leads): categorías válidas al marcar un lead como Abandonado.
const ABANDON_REASONS=new Set(['sin_respuesta','presupuesto','sin_stock','otra_marca','compro_otro_lado','no_calificaba','otro']);
const ABANDON_REASON_LABELS={
  sin_respuesta:'Sin respuesta del cliente',
  presupuesto:'Presupuesto insuficiente',
  sin_stock:'No teníamos el vehículo/producto que buscaba',
  otra_marca:'Prefirió otra marca o concesionario',
  compro_otro_lado:'Ya compró en otro lado',
  no_calificaba:'No calificaba (intención débil o nula)',
  otro:'Otro'
};

async function seed(){

  try {
    const db = JSON.parse(fsSync.readFileSync(F.leads, 'utf8'));
    let modified = false;
    for (const t in db) {
      for (const l of db[t]) {
        ['lastInteraction','lastClientTs','createdAt','reservadoAt'].forEach(k => {
          if (l[k] && typeof l[k] === 'string' && (l[k].includes('12-31') || l[k].includes('31-12'))) {
            l[k] = new Date().toISOString(); modified = true;
          }
        });
      }
    }
    if (modified) fsSync.writeFileSync(F.leads, JSON.stringify(db, null, 2));
  } catch(e) {}

  // GUARD: nunca sobreescribir leads si ya existen en disco
  try {
    const existing = JSON.parse(fs.readFileSync ? require('fs').readFileSync(F.leads,'utf8') : '{}');
    const total = Object.values(existing).reduce((a,v)=>a+(Array.isArray(v)?v.length:0),0);
    if(total > 0){
      console.log('[SEED] Leads protegidos en disco:',total,'— seed omite leads');
      // solo seed users/config, nunca leads
    }
  } catch(e){}

  // PROTECCIÓN: si /var/data/leads.json tiene datos, no tocar
  try {
    const leadsData = JSON.parse(fs.readFileSync ? require('fs').readFileSync(F.leads,'utf8') : '{}');
    const totalLeads = Object.values(leadsData).reduce((a,v)=>a+(Array.isArray(v)?v.length:0),0);
    if(totalLeads > 0){ console.log('[SEED] Leads existentes:', totalLeads, '— no se sobreescriben'); }
  } catch(e){}

  const users=await read(F.users);
  if(!users.demo_automotora){users.demo_automotora=[
    {username:'gerente',password:'demo',name:'Andrés Salas',role:'admin',phone:'56912000001',status:'Activo'},
            {username:'recepcion',password:'demo',name:'Daniela Ortiz',role:'secretaria',phone:'56912000004',status:'Activo'}
  ];}else{
    // BLOQUEADO: no recrear vendors demo automaticamente
  }
  if(!users.demo_clinica)users.demo_clinica=[{username:'gerente',password:'demo',name:'Dr. Hernán Vidal',role:'admin',phone:'56912000010',status:'Activo'},{username:'vendedor1',password:'demo',name:'Karina Bravo',role:'vendedor',phone:'56912000011',status:'Activo'},{username:'recepcion',password:'demo',name:'Marcela Tapia',role:'secretaria',phone:'56912000012',status:'Activo'}];
  await write(F.users,users);
  const cfg=await read(F.config);
  if(!cfg.demo_automotora)cfg.demo_automotora={businessName:'RMG Autos',accentColor:'#3b82f6',stages:['Nuevo','En Proceso','Contactado','Calificado','Negociación','Agendado','Reservado','Cerrado','Abandonado']};
  else if(cfg.demo_automotora.stages&&!cfg.demo_automotora.stages.includes('Reservado')){
    const ci=cfg.demo_automotora.stages.indexOf('Cerrado');
    if(ci!==-1)cfg.demo_automotora.stages.splice(ci,0,'Reservado');
    else cfg.demo_automotora.stages.push('Reservado');
  }
  if(!cfg.demo_clinica)cfg.demo_clinica={businessName:'Clínica Vital',accentColor:'#0d9488',stages:['Nuevo','En Proceso','Contactado','Agendado','Calificado','Atendido','Seguimiento','Cerrado','Abandonado']};
  await write(F.config,cfg);
  const bot=await read(F.bot);
  if(!bot.demo_clinica)bot.demo_clinica={greeting:'Hola 👋 Soy la asistente de Clínica Vital. ¿En qué te puedo ayudar?'};
  await write(F.bot,bot);
  const inv=await read(F.inventory);
  if(!inv.demo_automotora)inv.demo_automotora=[];
  if(!inv.demo_clinica)inv.demo_clinica=[{id:'VIT-DERM',brand:'',model:'Hora Dermatología',stock:12,price:45000},{id:'VIT-GIN',brand:'',model:'Hora Ginecología',stock:9,price:50000},{id:'VIT-MG',brand:'',model:'Medicina General',stock:25,price:32000}];
  await write(F.inventory,inv);
  const spend=await read(F.spend);
  if(!spend.demo_automotora)spend.demo_automotora={'Meta Ads':1200000,'Google Ads':900000,'Chileautos':600000,'WhatsApp':0,'Instagram':350000,'Landing Page':0,'Referido':0};
  if(!spend.demo_clinica)spend.demo_clinica={'Meta Ads':620000,'Google Ads':880000,'Instagram':310000,'Landing Page':0};
  await write(F.spend,spend);
  // 🛡️ AUTO-BORRADO DE LEADS DESACTIVADO POR SEGURIDAD
}

const auth=(...roles)=>async(req,res,next)=>{
  const token=req.header('X-Auth-Token')||req.query.token;
  const sess=sessions.get(token);
  if(!sess)return res.status(401).json({error:'No autenticado'});
  if(roles.length&&!roles.includes(sess.user.role))return res.status(403).json({error:'Sin permisos'});
  req.user=sess.user;req.tenant=sess.tenant;next();
};
const isOnlyVendedor = (u) => u.role === 'vendedor';
const byRole=(leads,user)=>(user.role==='vendedor'||user.role==='tasador'||user.role==='preparador')?leads.filter(l=>l.assignedTo===user.username):leads;

// dic-2026: una sola lista de modulos, espejo de PERM_MODULES en public/index.html.
// Si se agrega un boton al menu, la clave va aca tambien o el modal de permisos no lo puede asignar.
const PERM_KEYS = ['operacion','leads','chileautos','espera','compras','conect','prospeccion','rmgparts','pipeline','monitor','analitica','equipo','inventario','bi','analisis','auditoria','reporte','inspeccion','config'];
function permsFrom(base, fallback) {
  const out = {};
  PERM_KEYS.forEach(k => { out[k] = (k in base) ? base[k] : fallback; });
  return out;
}
function defaultPermsForRole(role) {
  if (role === 'admin') return permsFrom({}, 3);
  if (role === 'supervisor') {
    return permsFrom({
      operacion: 2, leads: 3, chileautos: 2, espera: 2, compras: 2, conect: 2,
      prospeccion: 3, rmgparts: 0, pipeline: 3, monitor: 2, analitica: 2,
      equipo: 2, inventario: 2, bi: 0, analisis: 2, auditoria: 2,
      reporte: 2, inspeccion: 2, config: 0
    }, 0);
  }
  if (role === 'preparador') {
    // Prepara los autos para las visitas: solo necesita el monitor del dia.
    return permsFrom({ inventario: 1, monitor: 2 }, 0);
  }
  if (role === 'tasador') {
    // Rol de tasador/compras: gestiona la compra de vehiculos (retoma/tasacion), no es vendedor.
    // Prospeccion en 3: es quien llama a los particulares captados.
    return permsFrom({ compras: 3, prospeccion: 3, analitica: 1, inventario: 1, inspeccion: 1 }, 0);
  }
  return permsFrom({
    operacion: 2, leads: 2, chileautos: 1, espera: 1, pipeline: 2,
    analitica: 1, equipo: 1, inventario: 1, monitor: 1
  }, 0);
}
function hydrateUser(u) {
  if (!u.permissions) u.permissions = defaultPermsForRole(u.role);
  if (u.canReassign === undefined) u.canReassign = u.role === 'admin' || u.role === 'supervisor';
  return u;
}

app.post('/api/auth/login',async(req,res)=>{
  const{username,password,tenant}=req.body||{};const t=validT(tenant);const users=await tRead(F.users,t);
  const u=users.find(x=>x.username===username&&x.password===password);
  if(!u)return res.status(401).json({error:'Credenciales incorrectas'});
  const token=crypto.randomBytes(24).toString('hex');const hydrated=hydrateUser({...u});const safe={username:hydrated.username,name:hydrated.name,role:rolEfectivo(hydrated.role),perfil:hydrated.role,permissions:hydrated.permissions,canReassign:hydrated.canReassign};
  sessions.set(token,{user:safe,tenant:t});res.json({token,user:safe,tenant:t,expires:Date.now()+86400000});
});
app.post('/api/auth/logout',(req,res)=>{sessions.delete(req.header('X-Auth-Token'));res.json({ok:true});});
app.get('/api/me',auth(),async(req,res)=>{try{const users=await tRead(F.users,req.tenant);const u=users.find(x=>x.username===req.user.username);if(u){const h=hydrateUser({...u});const fresh={username:h.username,name:h.name,role:rolEfectivo(h.role),perfil:h.role,permissions:h.permissions,canReassign:h.canReassign};const tok=req.header('X-Auth-Token');if(tok&&sessions.has(tok))sessions.get(tok).user=fresh;return res.json({user:fresh,tenant:req.tenant});}}catch(e){console.error('[GET /api/me]',e.message);}res.json({user:req.user,tenant:req.tenant});});

app.get('/api/users',auth(),async(req,res)=>{const users=await tRead(F.users,req.tenant);const isAdmin=req.user.role==='admin'||req.user.role==='supervisor';res.json(users.map(u=>{const h=hydrateUser({...u});const base={username:h.username,name:h.name,role:rolEfectivo(h.role),perfil:h.role,status:h.status||'Activo'};if(isAdmin)return{...base,phone:h.phone||'',permissions:h.permissions,canReassign:h.canReassign};return base;}));});
app.post('/api/users',auth('admin'),async(req,res)=>{const{username,password,name,role,phone,status,permissions,canReassign}=req.body||{};if(!username||!name||!role)return res.status(400).json({error:'username,name,role requeridos'});const users=await tRead(F.users,req.tenant);if(users.find(u=>u.username===username))return res.status(409).json({error:'Ya existe'});const nu={username,password:password||'demo',name,role,phone:phone||'',status:status||'Activo',permissions:permissions||defaultPermsForRole(role),canReassign:canReassign!==undefined?canReassign:role==='admin'};users.push(nu);await tWrite(F.users,req.tenant,users);res.status(201).json(nu);});
app.put('/api/users/:username',auth('admin'),async(req,res)=>{const users=await tRead(F.users,req.tenant);const idx=users.findIndex(u=>u.username===req.params.username);if(idx===-1)return res.status(404).json({error:'No encontrado'});const{name,role,phone,status,password,permissions,canReassign}=req.body||{};if(name)users[idx].name=name;if(role)users[idx].role=role;if(phone!==undefined)users[idx].phone=phone;if(status)users[idx].status=status;if(password)users[idx].password=password;if(permissions)users[idx].permissions=permissions;if(canReassign!==undefined)users[idx].canReassign=canReassign;await tWrite(F.users,req.tenant,users);res.json(users[idx]);});
app.delete('/api/users/:username',auth('admin'),async(req,res)=>{const users=await tRead(F.users,req.tenant);const idx=users.findIndex(u=>u.username===req.params.username);if(idx===-1)return res.status(404).json({error:'No encontrado'});if(users[idx].role==='admin')return res.status(403).json({error:'No se puede eliminar admin'});users.splice(idx,1);await tWrite(F.users,req.tenant,users);res.json({ok:true});});


app.post('/api/admin/migrate-comprador-to-compras', auth('admin'), async (req,res) => {
  const leads = await tRead(F.leads, req.tenant);
  let migrated = 0;
  for (const l of leads) {
    if (l.assignedTo === 'comprador' && !l.isCompraRmg) {
      l.isCompraRmg = true;
      if (l.source !== 'Compramos tu Auto' && l.source !== 'Compra Directa') {
        l.sourceOriginal = l.source;
        l.source = 'Compramos tu Auto';
      }
      l.notes = l.notes || [];
      l.notes.push({
        content: '🔄 Migrado a Compras RMG (batch admin).',
        author: 'Sistema',
        ts: Date.now()
      });
      migrated++;
    }
  }
  await tWrite(F.leads, req.tenant, leads, {force: true});
  res.json({ok:true, migrated, total: leads.length});
});

// [NUEVO ENDPOINT: ENVIAR ARCHIVO A WA]
const multer = require('multer');
const uploadWA = multer({ dest: '/tmp/' }); // Guardado temporal
app.post('/api/leads/:id/send-media', auth('admin','vendedor','tasador'), uploadWA.single('file'), async (req, res) => {
  try {
    if(!req.file) return res.status(400).json({error: 'Archivo requerido'});
    const leads = await tRead(F.leads, req.tenant);
    const idx = leads.findIndex(x => x.id == req.params.id);
    if(idx === -1) return res.status(404).json({error: 'Lead no encontrado'});

    const token = (process.env.WA_TOKEN || '').trim();
    const phoneId = (process.env.WA_PHONE_ID || '').trim();
    const phone = (leads[idx].phone || '').replace(/\D/g,'');
    if(!token || !phoneId || !phone) return res.status(500).json({error: 'WA no configurado o sin telefono'});

    // Servir el archivo temporalmente como URL pública
    const tmpName = req.file.filename || path.basename(req.file.path);
    const mimeToExt = {'image/jpeg':'jpg','image/png':'png','image/gif':'gif','image/webp':'webp','video/mp4':'mp4','video/quicktime':'mov','application/pdf':'pdf','application/msword':'doc','application/vnd.openxmlformats-officedocument.wordprocessingml.document':'docx'};
    const ext = mimeToExt[req.file.mimetype] || 'bin';
    const namedPath = req.file.path + '.' + ext;
    fsSync.renameSync(req.file.path, namedPath);
    req.file.path = namedPath;
    const publicUrl = (process.env.RENDER_EXTERNAL_URL || 'https://body-elite-giftcards.onrender.com') + '/tmp-media/' + tmpName + '.' + ext;

    // Determinar tipo
    let type = 'document';
    if(req.file.mimetype.startsWith('image/')) type = 'image';
    if(req.file.mimetype.startsWith('video/')) type = 'video';

    // Enviar con link público (Meta descarga el archivo)
    const mediaObj = { link: publicUrl };
    if (type === 'document') mediaObj.filename = req.file.originalname || tmpName;

    const msgBody = {
      messaging_product: 'whatsapp',
      to: phone,
      type: type,
      [type]: mediaObj
    };

    const sndRes = await fetch(`https://graph.facebook.com/v19.0/${phoneId}/messages`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(msgBody)
    });
    const sndJson = await sndRes.json();
    console.log('[SEND-MEDIA] to:', phone, '| type:', type, '| url:', publicUrl, '| response:', JSON.stringify(sndJson));

    // Borrar temporal después de 60s
    setTimeout(() => { try { fsSync.unlinkSync(req.file.path); } catch(_){} }, 60000);

    if(sndRes.ok && sndJson.messages) {
      leads[idx].chatHistory = leads[idx].chatHistory || [];
      leads[idx].chatHistory.push({ role: 'agent', content: '[ARCHIVO ENVIADO AL CLIENTE]', ts: Date.now(), agent: req.user.username });
      await tWrite(F.leads, req.tenant, leads);
      return res.json({ success: true });
    } else {
      return res.status(502).json({error: 'Error al enviar por WA', details: sndJson});
    }
  } catch(e) {
    console.error(e);
    res.status(500).json({error: e.message});
  }
});

async function filterLeadsForUser(leads, user, tenant) {
  try {
    const cfg = await readConfigWithRouting(tenant);
    const comprasList = cfg[tenant].leadRouting.comprasAssignees || [];
    const users = await tRead(F.users, tenant);
    const me = users.find(u => u.username === user.username);
    const perms = me ? hydrateUser({...me}).permissions : defaultPermsForRole(user.role);
    return leads.filter(l => {
      const esCompra = l.source === 'Compramos tu Auto' || l.source === 'Compra Directa' || l.isCompraRmg === true || l.isConsignacion === true || l.source === 'Consignación';
      if (esCompra) {
        if ((perms.compras || 0) === 0) return false;
        // El rol 'tasador' ve TODOS los leads de compra, estén o no asignados a su nombre —
        // es su módulo de trabajo completo, no una bandeja personal como la de un vendedor.
        if (user.role === 'tasador') return true;
        if (user.role !== 'admin' && !comprasList.includes(user.username) && user.username !== 'comprador' && l.assignedTo !== user.username) return false;
        return true;
      }
      if ((user.role === 'vendedor' || user.role === 'tasador') && l.assignedTo !== user.username) return false;
      return true;
    });
  } catch(e) {
    console.error('[filterLeadsForUser]', e.message);
    return (user.role === 'vendedor' || user.role === 'tasador') ? leads.filter(l => l.assignedTo === user.username) : leads;
  }
}

// ── ACTA DE ENTREGA/RECEPCIÓN PDF ──────────────────────────────────────────
app.get('/api/acta-pdf', async (req, res) => {
  try {
    const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');
    const doc = await PDFDocument.create();
    const page = doc.addPage([595, 842]); // A4
    const { width, height } = page.getSize();
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const regular = await doc.embedFont(StandardFonts.Helvetica);
    const form = doc.getForm();

    // Función helper para línea
    const line = (y) => page.drawLine({ start:{x:40,y}, end:{x:width-40,y}, thickness:0.5, color:rgb(0.7,0.7,0.7) });
    // Texto helper
    const txt = (text, x, y, size=10, font=regular, color=rgb(0,0,0)) =>
      page.drawText(text, {x, y, size, font, color});
    // Crear campo de texto
    const addField = (name, x, y, w, h2=16, maxLen=60) => {
      const field = form.createTextField(name);
      field.setMaxLength(maxLen);
      field.addToPage(page, { x, y, width:w, height:h2, borderWidth:0.5, borderColor:rgb(0.6,0.6,0.6), backgroundColor:rgb(0.97,0.97,1) });
      return field;
    };

    // ── ENCABEZADO ──
    page.drawRectangle({ x:0, y:height-60, width, height:60, color:rgb(0.02,0.37,0.27) });
    txt('ACTA DE ENTREGA / RECEPCIÓN', 40, height-22, 16, bold, rgb(1,1,1));
    txt('RMG Autos · www.rmgautos.cl', 40, height-42, 9, regular, rgb(0.8,1,0.9));
    txt('Fecha:', width-130, height-22, 9, bold, rgb(1,1,1));
    addField('fecha', width-100, height-36, 80, 14);

    let y = height - 80;
    // ── DATOS DEL VEHÍCULO EN RETOMA ──
    page.drawRectangle({ x:40, y:y-2, width:width-80, height:18, color:rgb(0.93,0.97,0.95) });
    txt('VEHÍCULO EN RETOMA (Patente de Retoma)', 45, y+2, 9, bold, rgb(0.02,0.37,0.27));
    y -= 26;

    const col1 = 40, col2 = 310, fw = 240, fw2 = 220;
    txt('Patente de Retoma *', col1, y+3, 8, bold); addField('patenteRetoma', col1, y-14, fw, 16, 10);
    txt('Marca', col2, y+3, 8, bold); addField('marcaRetoma', col2, y-14, fw2, 16, 30);
    y -= 32;
    txt('Modelo', col1, y+3, 8, bold); addField('modeloRetoma', col1, y-14, fw, 16, 30);
    txt('Año', col2, y+3, 8, bold); addField('anioRetoma', col2, y-14, fw2, 16, 4);
    y -= 32;
    txt('Color', col1, y+3, 8, bold); addField('colorRetoma', col1, y-14, fw, 16, 20);
    txt('Kilometraje', col2, y+3, 8, bold); addField('kmRetoma', col2, y-14, fw2, 16, 10);
    y -= 32;
    txt('Versión / Equipamiento', col1, y+3, 8, bold); addField('versionRetoma', col1, y-14, width-100, 16, 50);
    y -= 36;

    line(y); y -= 14;
    // ── VEHÍCULO VENDIDO ──
    page.drawRectangle({ x:40, y:y-2, width:width-80, height:18, color:rgb(0.93,0.97,0.95) });
    txt('VEHÍCULO VENDIDO', 45, y+2, 9, bold, rgb(0.02,0.37,0.27));
    y -= 26;

    txt('Patente', col1, y+3, 8, bold); addField('patenteVendido', col1, y-14, fw, 16, 10);
    txt('Marca', col2, y+3, 8, bold); addField('marcaVendido', col2, y-14, fw2, 16, 30);
    y -= 32;
    txt('Modelo', col1, y+3, 8, bold); addField('modeloVendido', col1, y-14, fw, 16, 30);
    txt('Año', col2, y+3, 8, bold); addField('anioVendido', col2, y-14, fw2, 16, 4);
    y -= 36;

    line(y); y -= 14;
    // ── DATOS DEL CLIENTE ──
    page.drawRectangle({ x:40, y:y-2, width:width-80, height:18, color:rgb(0.93,0.97,0.95) });
    txt('DATOS DEL CLIENTE', 45, y+2, 9, bold, rgb(0.02,0.37,0.27));
    y -= 26;

    txt('Nombre Completo', col1, y+3, 8, bold); addField('nombreCliente', col1, y-14, fw, 16, 60);
    txt('RUT', col2, y+3, 8, bold); addField('rutCliente', col2, y-14, fw2, 16, 12);
    y -= 32;
    txt('Teléfono', col1, y+3, 8, bold); addField('telefonoCliente', col1, y-14, fw, 16, 12);
    txt('Correo', col2, y+3, 8, bold); addField('correoCliente', col2, y-14, fw2, 16, 50);
    y -= 36;

    line(y); y -= 14;
    // ── ESTADO GENERAL ──
    page.drawRectangle({ x:40, y:y-2, width:width-80, height:18, color:rgb(0.93,0.97,0.95) });
    txt('ESTADO GENERAL DEL VEHÍCULO', 45, y+2, 9, bold, rgb(0.02,0.37,0.27));
    y -= 26;

    const items = ['Carrocería','Motor','Frenos','Neumáticos','Luces','Interior','Documentación'];
    items.forEach((item, i) => {
      const cx = col1 + (i % 2 === 0 ? 0 : 270);
      const cy = y - Math.floor(i / 2) * 26;
      txt(item, cx, cy+3, 8, bold);
      addField('estado_' + item.toLowerCase().replace(/[^a-z]/g,''), cx, cy-14, 240, 14, 30);
    });
    y -= Math.ceil(items.length / 2) * 26 + 10;

    line(y); y -= 14;
    // ── OBSERVACIONES ──
    txt('OBSERVACIONES / ACCESORIOS INCLUIDOS', col1, y+3, 9, bold, rgb(0.02,0.37,0.27));
    y -= 18;
    const obsField = form.createTextField('observaciones');
    obsField.setMaxLength(400);
    obsField.enableMultiline();
    obsField.addToPage(page, { x:40, y:y-55, width:width-80, height:60, borderWidth:0.5, borderColor:rgb(0.6,0.6,0.6), backgroundColor:rgb(0.97,0.97,1) });
    y -= 80;

    line(y); y -= 14;
    // ── FIRMAS ──
    txt('Vendedor', col1, y+3, 8, bold); txt('Cliente', col2, y+3, 8, bold);
    y -= 50;
    page.drawRectangle({ x:40, y:y-2, width:fw, height:48, borderWidth:0.5, borderColor:rgb(0.7,0.7,0.7) });
    page.drawRectangle({ x:310, y:y-2, width:fw2, height:48, borderWidth:0.5, borderColor:rgb(0.7,0.7,0.7) });
    txt('Firma', col1+80, y+20, 8, regular, rgb(0.7,0.7,0.7));
    txt('Firma', col2+80, y+20, 8, regular, rgb(0.7,0.7,0.7));
    y -= 18;
    txt('Nombre:', col1, y, 7, bold); addField('firmaVendedor', col1+42, y-4, fw-50, 12, 40);
    txt('Nombre:', col2, y, 7, bold); addField('firmaCliente', col2+42, y-4, fw2-50, 12, 40);

    // Pie
    page.drawLine({ start:{x:0,y:22}, end:{x:width,y:22}, thickness:0.5, color:rgb(0.7,0.7,0.7) });
    txt('Documento generado por FunnelOS · RMG Autos', 40, 8, 7, regular, rgb(0.5,0.5,0.5));

    const pdfBytes = await doc.save();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="Acta_Entrega_Recepcion.pdf"');
    res.end(Buffer.from(pdfBytes));
  } catch(e) {
    console.error('[ACTA-PDF]', e.message);
    res.status(500).json({ error: e.message });
  }
});
// ── FIN ACTA PDF ─────────────────────────────────────────────────────────────

app.get('/api/leads',auth(),async(req,res)=>{
  try{
    const all=await applySlaRules(req.tenant);const{s,e}=parseDateRange(req.query.start,req.query.end);
    let leads=await filterLeadsForUser(all,req.user,req.tenant);
    if(s!==null||e!==null){
      // mode=gestion: leads con actividad en el rango (para el Embudo de Ventas, vista "Gestion").
      // Por defecto (sin mode, o cualquier otro valor): leads creados en el rango ("Leads Reales").
      const rangeFn=req.query.mode==='gestion'?inRangeGestion:inRange;
      leads=leads.filter(l=>rangeFn(l,s,e));
    }
    if(req.query.seller&&req.user.role==='admin')leads=leads.filter(l=>l.assignedTo===req.query.seller);
    leads.forEach(l=>{if(!Array.isArray(l.chatHistory))l.chatHistory=[];if(!Array.isArray(l.notes))l.notes=[];if(!l.intentSignal)l.intentSignal='NONE';if(!l.lastClientTs)l.lastClientTs=l.lastInteraction||new Date().toISOString();});
    leads.sort((a,b)=>new Date(b.lastClientTs||0)-new Date(a.lastClientTs||0));res.json(leads);
  }catch(err){console.error('[GET /api/leads]',err.message);res.status(500).json({error:'Error cargando leads'});}
});
app.get('/api/leads/:id',auth(),async(req,res)=>{await applySlaRules(req.tenant);const leads=await tRead(F.leads,req.tenant);const l=leads.find(x=>x.id==req.params.id);if(!l)return res.status(404).json({error:'No encontrado'});const _esCompraL=l.source==='Compramos tu Auto'||l.source==='Compra Directa'||l.isCompraRmg===true;if(req.user.role==='vendedor'&&l.assignedTo!==req.user.username)return res.status(403).json({error:'Sin permisos'});if(req.user.role==='tasador'&&!_esCompraL&&l.assignedTo!==req.user.username)return res.status(403).json({error:'Sin permisos'});res.json(l);
// supervisor: sin restricción de assignedTo
});
app.patch('/api/leads/:id',auth(),async(req,res)=>{
  const leads=await tRead(F.leads,req.tenant);const idx=leads.findIndex(x=>x.id==req.params.id);
  if(idx===-1)return res.status(404).json({error:'No encontrado'});
  if(req.user.role==='vendedor'&&leads[idx].assignedTo!==req.user.username)return res.status(403).json({error:'Sin permisos'});if(req.user.role==='tasador'&&!(leads[idx].source==='Compramos tu Auto'||leads[idx].source==='Compra Directa'||leads[idx].isCompraRmg===true)&&leads[idx].assignedTo!==req.user.username)return res.status(403).json({error:'Sin permisos'});
  const ALLOWED=['status','interest','name','phone','botActive','nextAction','pastActions','source','lastClientTs','lastInteraction','createdAt','abandonReason'];if(req.user.role==='admin'||req.user.role==='supervisor')ALLOWED.push('assignedTo','isCompraRmg','isRmgParts','isConect','isConsignacion');
  // Borrado individual via patch status '_delete_'
  if(req.body.status==='_delete_'){
    const before=leads.length;
    const remaining=leads.filter(x=>x.id!=req.params.id);
    await tWrite(F.leads,req.tenant,remaining);
    return res.json({ok:true,deleted:before-remaining.length});
  }
  const patch={};for(const k of ALLOWED)if(req.body[k]!==undefined)patch[k]=req.body[k];
  if(patch.status!==undefined&&!VALID_ST.has(patch.status))return res.status(400).json({error:'Status inválido'});
  // Motivo de Abandono: obligatorio al transicionar el lead a Abandonado (Análisis de Calidad de Leads).
  if(patch.status==='Abandonado'&&leads[idx].status!=='Abandonado'){
    if(!patch.abandonReason||!ABANDON_REASONS.has(patch.abandonReason))return res.status(400).json({error:'Debes indicar el motivo de abandono'});
    patch.abandonReasonAt=new Date().toISOString();
    patch.abandonReasonBy=req.user.name||req.user.username;
  }
  if(req.body.note&&String(req.body.note).trim()){leads[idx].notes=Array.isArray(leads[idx].notes)?leads[idx].notes:[];leads[idx].notes.push({content:String(req.body.note).trim(),author:req.user.name||req.user.username,ts:Date.now()});}
  if(patch.status==='Reservado'&&leads[idx].status!=='Reservado')patch.reservadoAt=new Date().toISOString();
  if(patch.status==='Nuevo' && (leads[idx].status==='esperando_respuesta_chileautos'||leads[idx].status==='esperando_respuesta_general')){
  const now=new Date().toISOString();
  patch.lastClientTs=now;
  patch.lastInteraction=now;
  patch.alertLevel='none';
}
  const _eraConsig=esLeadConsignacion(leads[idx]);
  Object.assign(leads[idx],patch);
  if(!_eraConsig&&esLeadConsignacion(leads[idx])){
    leads[idx].assignedTo=CONSIGNACION_ASSIGNEE;
    leads[idx].notes=Array.isArray(leads[idx].notes)?leads[idx].notes:[];
    leads[idx].notes.push({content:'🤝 Movido al submundo Consignación. Queda con Luisa.',author:req.user.name||req.user.username,ts:Date.now()});
  }
  if(patch.lastInteraction===undefined) leads[idx].lastInteraction=new Date().toISOString();leads[idx].unread=false;leads[idx].alertLevel=calcAlert(leads[idx]);
  await tWrite(F.leads,req.tenant,leads);res.json(leads[idx]);
});
app.post('/api/leads/:id/reassign',auth(),async(req,res)=>{if(!req.user.canReassign&&req.user.role!=='admin')return res.status(403).json({error:'Sin permiso para reasignar'});const{to}=req.body||{};if(!to)return res.status(400).json({error:'Falta campo to'});const users=await tRead(F.users,req.tenant);const target=users.find(u=>u.username===to);if(!target)return res.status(404).json({error:'Usuario destino no encontrado'});if((target.status||'Activo')==='Inactivo')return res.status(400).json({error:'El usuario destino está inactivo'});const leads=await tRead(F.leads,req.tenant);const idx=leads.findIndex(x=>x.id==req.params.id);if(idx===-1)return res.status(404).json({error:'Lead no encontrado'});leads[idx].assignedTo=to;leads[idx].reassigned=true;leads[idx].reassignedAt=new Date().toISOString();leads[idx].adminReassignAlertSent=false;leads[idx].lastInteraction=new Date().toISOString();leads[idx].alertLevel=calcAlert(leads[idx]);await tWrite(F.leads,req.tenant,leads);res.json(leads[idx]);});
app.put('/api/leads/:id',auth(),async(req,res)=>{const leads=await tRead(F.leads,req.tenant);const idx=leads.findIndex(x=>x.id==req.params.id);if(idx===-1)return res.status(404).json({error:'No encontrado'});if(req.user.role==='vendedor'&&leads[idx].assignedTo!==req.user.username)return res.status(403).json({error:'Sin permisos'});if(req.user.role==='tasador'&&!(leads[idx].source==='Compramos tu Auto'||leads[idx].source==='Compra Directa'||leads[idx].isCompraRmg===true)&&leads[idx].assignedTo!==req.user.username)return res.status(403).json({error:'Sin permisos'});if(req.user.role==='vendedor'||req.user.role==='tasador')delete req.body.assignedTo;
// supervisor puede editar cualquier lead y reasignar
leads[idx]={...leads[idx],...req.body,lastInteraction:new Date().toISOString()};leads[idx].alertLevel=calcAlert(leads[idx]);await tWrite(F.leads,req.tenant,leads);res.json(leads[idx]);});

app.post('/api/leads/:id/resumen',auth('admin','vendedor','supervisor','tasador'),async(req,res)=>{
  const leads=await tRead(F.leads,req.tenant);
  const idx=leads.findIndex(x=>x.id==req.params.id);
  if(idx===-1)return res.status(404).json({error:'No encontrado'});
  const lead=leads[idx];

  // [SPRINT5-MULTIMEDIA-BACKEND]
  (async () => {
    try {
      const message = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
      if (message && lead) {
        if (!lead.media) lead.media = [];
        let changed = false;

        if (message.type === 'image' && message.image) {
          const mediaObj = {
            type: 'image',
            url: message.image.id || message.image.link || '',
            text: message.image.caption || '',
            ts: Date.now()
          };
          lead.media.push(mediaObj);
          lead.chatHistory = lead.chatHistory || [];
          lead.chatHistory.push({ role: 'user', content: `[IMAGEN RECIBIDA] ${mediaObj.text ? '— ' + mediaObj.text : ''}`.trim(), ts: mediaObj.ts });
          changed = true;
        }

        if (message.type === 'audio' && message.audio) {
          const mediaObj = {
            type: 'audio',
            url: message.audio.id || message.audio.link || '',
            text: '[Audio Recibido]',
            ts: Date.now()
          };
          lead.media.push(mediaObj);
          lead.chatHistory = lead.chatHistory || [];
          lead.chatHistory.push({ role: 'user', content: `[AUDIO RECIBIDO]`, ts: mediaObj.ts });
          changed = true;
        }
      }
    } catch (e) { console.error('Error procesando multimedia:', e); }
  })();
  const histSnip=(lead.chatHistory||[]).slice(-14).map(m=>(m.role==='user'?'Cliente':m.role==='agent'?'Vendedor':'IA')+': '+m.content).join('\n');
  const notasSnip=(lead.notes||[]).filter(n=>n.author!=='Resumen IA').slice(-5).map(n=>n.author+': '+n.content).join('\n');
  if(!histSnip)return res.status(400).json({error:'Sin historial'});
  try{
    const r=await openai.chat.completions.create({model:'gpt-4o-mini',temperature:0.4,max_tokens:200,
      messages:[{role:'system',content:'Eres un asistente comercial de automotora. Con el historial de chat y las notas del vendedor, redacta un BRIEFING narrativo de maximo 3 lineas: (1) [Nombre] consulta por [auto especifico]. (2) [Que dijo sobre financiamiento, retoma, fecha o acuerdo]. (3) Sugerencia: [accion concreta para el vendedor ahora]. Espanol directo, sin emojis, sin titulos, solo el parrafo.'},
                {role:'user',content:'NOMBRE: '+lead.name+'\nHISTORIAL:\n'+histSnip+(notasSnip?'\nNOTAS DEL VENDEDOR:\n'+notasSnip:'')}]});
    const resumen=(r.choices?.[0]?.message?.content||'').trim();
    if(!resumen)return res.status(500).json({error:'Sin respuesta de OpenAI'});
    // RACE-FIX dic-2026: entre el tRead de arriba y este punto pasaron varios segundos
    // (la llamada a OpenAI). Escribir el arreglo leido antes revertiria cualquier cambio
    // que otro lead haya guardado mientras tanto. Se relee y se toca solo este lead.
    lead.ai_summary=resumen;
    const _fresh=await tRead(F.leads,req.tenant);
    const _fi=_fresh.findIndex(x=>x.id==req.params.id);
    if(_fi!==-1){_fresh[_fi].ai_summary=resumen;await tWrite(F.leads,req.tenant,_fresh);}
    else {await tWrite(F.leads,req.tenant,leads);}
    res.json({ok:true,ai_summary:resumen,lead:_fi!==-1?_fresh[_fi]:lead});
  }catch(e){
    console.error('[resumen-error]',e.message);
    res.status(500).json({error:e.message});
  }
});

app.post('/api/leads/:id/bot',auth(),async(req,res)=>{const leads=await tRead(F.leads,req.tenant);const idx=leads.findIndex(x=>x.id==req.params.id);if(idx===-1)return res.status(404).json({error:'No encontrado'});if(req.user.role==='vendedor'&&leads[idx].assignedTo!==req.user.username)return res.status(403).json({error:'Sin permisos'});if(req.user.role==='tasador'&&!(leads[idx].source==='Compramos tu Auto'||leads[idx].source==='Compra Directa'||leads[idx].isCompraRmg===true)&&leads[idx].assignedTo!==req.user.username)return res.status(403).json({error:'Sin permisos'});leads[idx].botActive=!!req.body.botActive;await tWrite(F.leads,req.tenant,leads);res.json(leads[idx]);});
app.post('/api/leads/:id/message',auth('admin','vendedor','supervisor','tasador'),async(req,res)=>{
  const{content}=req.body||{};if(!content)return res.status(400).json({error:'content requerido'});
  const leads=await tRead(F.leads,req.tenant);const idx=leads.findIndex(x=>x.id==req.params.id);
  if(idx===-1)return res.status(404).json({error:'No encontrado'});
  if(req.user.role==='vendedor'&&leads[idx].assignedTo!==req.user.username)return res.status(403).json({error:'Sin permisos'});if(req.user.role==='tasador'&&!(leads[idx].source==='Compramos tu Auto'||leads[idx].source==='Compra Directa'||leads[idx].isCompraRmg===true)&&leads[idx].assignedTo!==req.user.username)return res.status(403).json({error:'Sin permisos'});
  leads[idx].chatHistory=leads[idx].chatHistory||[];
  leads[idx].chatHistory.push({role:'agent',content,ts:Date.now(),agent:req.user.username,agentName:req.user.name||req.user.username});
  leads[idx].botPersona=req.user.name||req.user.username;
  leads[idx].unread=false;leads[idx].lastInteraction=new Date().toISOString();leads[idx].alertLevel=calcAlert(leads[idx]);
  await tWrite(F.leads,req.tenant,leads);
  const phone=(leads[idx].phone||'').replace(/\D/g,'');if(phone)sendWA(phone,content).catch(()=>{});
  res.json(leads[idx]);
});

app.get('/api/dashboard/vendedor',auth('admin','vendedor','supervisor','tasador'),async(req,res)=>{
  const all=await applySlaRules(req.tenant);const{s,e}=parseDateRange(req.query.start,req.query.end);
  let leads=(s!==null||e!==null)?all.filter(l=>inRange(l,s,e)):all;
  if(req.user.role==='vendedor'||req.user.role==='tasador') leads=leads.filter(l=>l.assignedTo===req.user.username);
  const nuevos=leads.filter(l=>l.status==='Nuevo');const closed=leads.filter(l=>l.status==='Cerrado').length;
  const now=Date.now();const minOf=l=>(now-new Date(l.lastClientTs||l.lastInteraction).getTime())/60000;
  const avgResp=nuevos.length?Math.round(nuevos.reduce((a,l)=>a+minOf(l),0)/nuevos.length):0;
  res.json({total:leads.length,active:leads.filter(l=>!FINAL_ST.has(l.status)).length,closed,unread:leads.filter(l=>l.unread).length,sla:{fresh:nuevos.filter(l=>l.alertLevel==='fresh').length,risk:nuevos.filter(l=>l.alertLevel==='risk').length,critical:nuevos.filter(l=>l.alertLevel==='critical').length,reassigned:leads.filter(l=>l.reassigned).length},avgResponseMin:avgResp,convRate:leads.length?((closed/leads.length)*100).toFixed(1):'0.0',byStatus:{nuevo:nuevos.length,contactado:leads.filter(l=>l.status==='Contactado').length,calificado:leads.filter(l=>l.status==='Calificado').length,agendado:leads.filter(l=>l.status==='Agendado').length,negociacion:leads.filter(l=>l.status==='Negociación').length,seguimiento:leads.filter(l=>l.status==='Seguimiento').length,cerrado:closed,perdido:leads.filter(l=>['Abandonado','Perdido'].includes(l.status)).length}});
});
app.get('/api/dashboard/kpis',auth('admin','supervisor'),async(req,res)=>{
  const all=await applySlaRules(req.tenant);const{s,e}=parseDateRange(req.query.start,req.query.end);
  const leads=(s!==null||e!==null)?all.filter(l=>inRange(l,s,e)):all;
  const nuevos=leads.filter(l=>l.status==='Nuevo');const closed=leads.filter(l=>l.status==='Cerrado').length;
  const now=Date.now();const minOf=l=>(now-new Date(l.lastClientTs||l.lastInteraction).getTime())/60000;
  const avg=nuevos.length?Math.round(nuevos.reduce((a,l)=>a+minOf(l),0)/nuevos.length):0;
  res.json({total:leads.length,active:leads.filter(l=>!FINAL_ST.has(l.status)).length,closed,qualified:leads.filter(l=>l.status==='Calificado').length,unread:leads.filter(l=>l.unread).length,slaFresh:nuevos.filter(l=>l.alertLevel==='fresh').length,slaRisk:nuevos.filter(l=>l.alertLevel==='risk').length,slaCritical:nuevos.filter(l=>l.alertLevel==='critical').length,followFresh:leads.filter(l=>l.status!=='Nuevo'&&l.unread&&l.alertLevel==='fresh').length,followRisk:leads.filter(l=>l.status!=='Nuevo'&&l.unread&&l.alertLevel==='risk').length,followCritical:leads.filter(l=>l.status!=='Nuevo'&&l.unread&&l.alertLevel==='critical').length,avgResponseMin:avg,conversionRate:leads.length?((closed/leads.length)*100).toFixed(1):'0.0'});
});
app.get('/api/dashboard/team',auth('admin','supervisor'),async(req,res)=>{
  const users=await tRead(F.users,req.tenant);const all=await tRead(F.leads,req.tenant);
  const{s,e}=parseDateRange(req.query.start,req.query.end);const leads=(s!==null||e!==null)?all.filter(l=>inRange(l,s,e)):all;
  const now=Date.now();const minOf=l=>(now-new Date(l.lastClientTs||l.lastInteraction).getTime())/60000;
  res.json(users.filter(u=>esVendedorRol(u.role)).map(v=>{
    const own=leads.filter(l=>l.assignedTo===v.username);const nv=own.filter(l=>l.status==='Nuevo');const closed=own.filter(l=>l.status==='Cerrado').length;
    const avgResp=nv.length?Math.round(nv.reduce((a,l)=>a+minOf(l),0)/nv.length):0;
    return{username:v.username,name:v.name,total:own.length,sla:{fresh:own.filter(l=>l.alertLevel==='fresh').length,risk:own.filter(l=>l.alertLevel==='risk').length,critical:own.filter(l=>l.alertLevel==='critical').length},closed,unread:own.filter(l=>l.unread).length,convRate:own.length?((closed/own.length)*100).toFixed(1):'0.0',avgResponseMin:avgResp,byStatus:{nuevo:nv.length,contactado:own.filter(l=>l.status==='Contactado').length,calificado:own.filter(l=>l.status==='Calificado').length,agendado:own.filter(l=>l.status==='Agendado').length,negociacion:own.filter(l=>l.status==='Negociación').length,seguimiento:own.filter(l=>l.status==='Seguimiento').length,cerrado:closed,abandonado:own.filter(l=>['Abandonado','Perdido'].includes(l.status)).length},leads:own.map(l=>({...l,chatHistory:Array.isArray(l.chatHistory)?l.chatHistory:[],notes:Array.isArray(l.notes)?l.notes:[],intentSignal:l.intentSignal||'NONE'}))};
  }).filter(v=>v.total>0));
});
app.get('/api/analytics/channels',auth('admin','supervisor'),async(req,res)=>{
  const all=await tRead(F.leads,req.tenant);
  const{s,e}=parseDateRange(req.query.start,req.query.end);
  let leads=(s!==null||e!==null)?all.filter(l=>inRange(l,s,e)):all;
  
  // ¡El Selector de Vendedor ahora filtra la analítica!
  if(req.query.seller) leads = leads.filter(l => l.assignedTo === req.query.seller);
  
  const ch={};
  for(const l of leads){
    const src=l.source||'Otro';
    let inter=l.interest||'Consulta Genérica';
    if(inter.length>45) inter=inter.substring(0,42)+'...';
    const c=src+' ➔ '+inter;
    
    if(!ch[c]){
      ch[c]={channel:inter,mainSrc:src,leads:0,nuevos:0,gestionados:0,cerrados:0,abandonados:0};
    }
    
    ch[c].leads++;
    if(l.status==='Nuevo') ch[c].nuevos++;
    else if(['Abandonado','Perdido'].includes(l.status)) ch[c].abandonados++;
    else if(l.status==='Cerrado') ch[c].cerrados++;
    else ch[c].gestionados++;
  }
  
  const agrupado = {};
  for(const val of Object.values(ch)) {
      if(!agrupado[val.mainSrc]) {
          agrupado[val.mainSrc] = {
              mainSrc: val.mainSrc,
              leads: 0, nuevos: 0, gestionados: 0, cerrados: 0, abandonados: 0,
              sub: []
          };
      }
      agrupado[val.mainSrc].leads += val.leads;
      agrupado[val.mainSrc].nuevos += val.nuevos;
      agrupado[val.mainSrc].gestionados += val.gestionados;
      agrupado[val.mainSrc].cerrados += val.cerrados;
      agrupado[val.mainSrc].abandonados += val.abandonados;
      agrupado[val.mainSrc].sub.push(val);
  }

  const resultado = Object.values(agrupado).map(g => {
      const operados = g.gestionados + g.cerrados;
      g.contactabilidad = g.leads ? ((operados / g.leads) * 100).toFixed(1) + '%' : '0.0%';
      g.fuga = g.leads ? ((g.abandonados / g.leads) * 100).toFixed(1) + '%' : '0.0%';
      g.sub = g.sub.map(s => {
          const sOperados = s.gestionados + s.cerrados;
          s.contactabilidad = s.leads ? ((sOperados / s.leads) * 100).toFixed(1) + '%' : '0.0%';
          s.fuga = s.leads ? ((s.abandonados / s.leads) * 100).toFixed(1) + '%' : '0.0%';
          return s;
      }).sort((a,b) => b.leads - a.leads);
      return g;
  }).sort((a,b) => b.leads - a.leads);

  res.json(resultado);
});
app.get('/api/pipeline',auth(),async(req,res)=>{const cfg=await tRead(F.config,req.tenant,{});const all=await applySlaRules(req.tenant);const{s,e}=parseDateRange(req.query.start,req.query.end);let leads=byRole(all,req.user);if(s!==null||e!==null)leads=leads.filter(l=>inRange(l,s,e));if(req.query.seller&&req.user.role==='admin')leads=leads.filter(l=>l.assignedTo===req.query.seller);res.json((cfg.stages||[]).map(st=>({stage:st,leads:leads.filter(l=>l.status===st)})));});
app.get('/api/config',auth(),async(req,res)=>res.json(await tRead(F.config,req.tenant,{})));
app.put('/api/config',auth('admin'),async(req,res)=>{const u={...await tRead(F.config,req.tenant,{}),...req.body};await tWrite(F.config,req.tenant,u);res.json(u);});
const CANALES_DEFAULT=['WhatsApp','Chileautos','Yapo','MercadoLibre','Meta Ads','RMG Parts','Referido','Llamada','Duty','Otro'];
// Cuenta publicitaria RMG Parts (lubricantes industriales Vistony) — sin ID de cuenta en el payload de WhatsApp,
// se detecta por palabras del anuncio/mensaje. Ampliar esta lista si cambian los anuncios.
// dic-2026: en un carrusel CTX, Meta descarta el ?text= por tarjeta y rellena WhatsApp con su
// propio saludo, en ingles. El cliente lo manda tal cual y el modelo tiende a seguir ese idioma.
// Se neutraliza antes de construir el prompt: el contenido es nulo, solo arrastra idioma.
const SALUDO_ENLATADO_META_RE = /^\s*(hello|hi|hey)[!.,\s]*(can i get more info(rmation)? on this|i'?m interested in (this|your)[\w\s]*|more info(rmation)?)?[?!.\s]*$/i;
const SALUDO_ENLATADO_ES = 'Hola, quiero informacion sobre esto.';
const RMG_PARTS_KEYWORDS_RE = /vistony|\bopex\b|caja(s)?\s*reductora|rodamient|gr[uú]a(s)?|dossier\s*t[ée]cnico|parada\s*de\s*m[aá]quina|rmg\s*parts|lubricante\s*industrial/i;
// dic-2026: anuncios de compra de autos en Meta, por ad_id. El titular ya no es el unico
// criterio de enrutamiento: si el lead viene de uno de estos anuncios es Compra Directa si o si.
// dic-2026: red de seguridad deterministica. El prompt ya prohibe markdown y telefonos,
// pero gpt-4o-mini igual los mandaba (leads 1797190162467 y 1797218582975: negritas,
// [texto](url) y el celular del vendedor). Esto limpia la salida pase lo que pase.
// Cuida de NO tocar precios ($18.590.000) ni las URLs de rmgautos.cl.
function limpiarRespuestaCata(txt){
  if(!txt || typeof txt !== 'string') return txt;
  let t = txt;
  // [texto](url) -> url plana
  t = t.replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, '$2');
  // negritas / cursivas / titulos markdown
  t = t.replace(/\*\*([^*]+)\*\*/g, '$1');
  t = t.replace(/__([^_]+)__/g, '$1');
  t = t.replace(/^#{1,6}\s+/gm, '');
  // listas numeradas y vinetas al inicio de linea
  t = t.replace(/^\s*\d+[.)]\s+/gm, '');
  t = t.replace(/^\s*[-*\u2022]\s+/gm, '');
  // frase completa de derivacion telefonica, con numero incluido
  t = t.replace(/[,.]?\s*(?:puedes\s+)?escr[ií]b\w*\s+(?:directo\s+)?al\s*(?:\+?\s?56)?[\s.-]?9[\s.-]?\d{4}[\s.-]?\d{4}/gi, '');
  // telefonos sueltos: +56 9 1234 5678 / 56912345678 / 9 1234 5678
  t = t.replace(/(?:\+?\s?56)?[\s.-]?9[\s.-]?\d{4}[\s.-]?\d{4}/g, function(m, off, full){
    if(off > 0 && /[$.\d]/.test(full.charAt(off - 1))) return m; // es parte de un precio
    return '';
  });
  // guion huerfano que quedo donde estaba el telefono
  t = t.replace(/\s+[\u2014\u2013-]\s*(?=$|[\s]*[\u{1F300}-\u{1FAFF}])/gu, ' ');
  t = t.replace(/\s+al\s*([.,])/gi, '$1');
  // espacios y saltos sobrantes
  t = t.replace(/[ \t]{2,}/g, ' ');
  t = t.replace(/\n{3,}/g, '\n\n');
  t = t.replace(/\s+([.,;:!?])/g, '$1');
  t = t.replace(/\.\s*\./g, '.');
  return t.trim();
}

const ADS_COMPRA_RMG = {
  '120252582336930682': 'Carrusel Compra Navidad \u2014 Gift Card $100.000'
};
// dic-2026: RMG Conect — servicio de busqueda al comprador. Submundo propio en el CRM,
// asignado SIEMPRE a Luisa (Lzapata), fuera del rotativo de vendedores.
const ADS_CONECT_RMG = {
  '120252733300680682': 'RMG Conect \u2014 Carrusel Busqueda'
};
const CONECT_ASSIGNEE = 'Lzapata';
const HEADLINES_CONECT = ['rmg conect','tu proximo auto, a tu medida','tu pr\u00f3ximo auto, a tu medida','3 propuestas. tu decision','3 propuestas. tu decisi\u00f3n','elige con confianza'];
const MARCAS_RMG = ['toyota','hyundai','kia','chevrolet','nissan','mazda','suzuki','peugeot','citroen','renault','ford','volkswagen','vw','mitsubishi','subaru','honda','jeep','dodge','ram','fiat','mg','chery','great wall','haval','jac','maxus','ssangyong','changan','baic','dfsk','isuzu','mercedes','bmw','audi','volvo','opel','seat','skoda','land rover','mini','tesla','byd'];

// dic-2026: Cata pregunta marca/modelo, anio, km y patente, pero nada guardaba esas
// respuestas. Sin esto la columna "Vehiculo a vender" quedaba con el nombre de la campana,
// igual para todos los leads del carrusel. Solo rellena campos VACIOS: nunca pisa lo que
// haya escrito una persona en la ficha.
function extraerDatosVehiculo(chatHistory){
  const txt = (chatHistory||[]).filter(m=>m.role==='user').map(m=>String(m.content||'')).join(' \n ');
  if(!txt) return {};
  const out = {};
  const anio = txt.match(/\b(19[89]\d|20[0-3]\d)\b/);
  if(anio) out.year = anio[1];
  const km = txt.match(/\b(\d{1,3}(?:[.,]\d{3})+|\d{4,7})\s*(?:km|kms|kil[oó]metros)\b/i);
  if(km) out.km = km[1].replace(/[.,]/g,'');
  // patente chilena: 4 letras + 2 digitos (BBBB11), o el formato antiguo 2 letras + 4 digitos.
  // Hay que descartar falsos positivos: "Santa Fe 2015" y "hecha en 2011" calzan con el
  // patron antiguo, y palabras comunes de 4 letras seguidas de un numero calzan con el nuevo.
  const NO_PATENTE = ['auto','anos','tipo','hola','bien','para','pero','como','esta','este','todo','solo','mira','vale','creo','dije','sale','vendo','kilo'];
  const cand = txt.match(/\b([A-Za-z]{4}[\s-]?\d{2}|[A-Za-z]{2}[\s-]?\d{4})\b/g) || [];
  for(const c of cand){
    const limpio = c.replace(/[\s-]/g,'').toUpperCase();
    const letras = limpio.replace(/\d/g,'');
    const digitos = limpio.replace(/\D/g,'');
    if(digitos.length === 4 && /^(19|20)\d\d$/.test(digitos)) continue; // es un anio, no una patente
    if(NO_PATENTE.indexOf(letras.toLowerCase()) !== -1) continue;
    out.plate = limpio;
    break;
  }
  const low = txt.toLowerCase();
  for(const m of MARCAS_RMG){
    const i = low.indexOf(m);
    if(i !== -1){
      out.make = m === 'vw' ? 'Volkswagen' : m.replace(/\b\w/g, c=>c.toUpperCase());
      const resto = txt.slice(i + m.length).match(/^[\s]*([A-Za-z0-9ÁÉÍÓÚáéíóúÑñ.\-]{2,20})/);
      if(resto && !/^(19|20)\d\d$/.test(resto[1])){
        const mod = resto[1].trim();
        out.model = mod.charAt(0).toUpperCase() + mod.slice(1);
      }
      break;
    }
  }
  return out;
}

function adConectRmg(tr){
  if(!tr) return null;
  const ids=[tr.ad_id,tr.source_id].filter(Boolean).map(String);
  for(const id of ids){ if(ADS_CONECT_RMG[id]) return ADS_CONECT_RMG[id]; }
  return null;
}
function adCompraRmg(tr){
  if(!tr) return null;
  const ids=[tr.ad_id,tr.source_id].filter(Boolean).map(String);
  for(const id of ids){ if(ADS_COMPRA_RMG[id]) return ADS_COMPRA_RMG[id]; }
  return null;
}
app.get('/api/config/canales',auth(),async(req,res)=>{const cfg=await tRead(F.config,req.tenant,{});res.json(cfg.canales||CANALES_DEFAULT);});
app.put('/api/config/canales',auth('admin'),async(req,res)=>{const{canales}=req.body||{};if(!Array.isArray(canales)||!canales.length)return res.status(400).json({error:'canales debe ser un array no vacío'});const cfg={...await tRead(F.config,req.tenant,{}),canales};await tWrite(F.config,req.tenant,cfg);res.json(canales);});
app.get('/api/bot',auth('admin'),async(req,res)=>res.json(await tRead(F.bot,req.tenant,{})));
app.put('/api/bot',auth('admin'),async(req,res)=>{const u={...await tRead(F.bot,req.tenant,{}),...req.body};await tWrite(F.bot,req.tenant,u);res.json(u);});
app.get('/api/inventory',auth('admin','vendedor','supervisor','tasador'),async(req,res)=>res.json(await tRead(F.inventory,req.tenant)));

app.post('/api/force-sla',auth('admin'),async(req,res)=>{
  const leads=await tRead(F.leads,req.tenant);
  const ms=31*60000;let count=0;
  for(const l of leads){
    if(l.status==='Nuevo'){
      l.lastClientTs=new Date(new Date(l.lastClientTs||Date.now()).getTime()-ms).toISOString();
      l.lastInteraction=new Date(new Date(l.lastInteraction||Date.now()).getTime()-ms).toISOString();
      l.alertLevel=calcAlert(l);count++;
    }
  }
  await tWrite(F.leads,req.tenant,leads);
  const updated=await applySlaRules(req.tenant);
  res.json({ok:true,count,leads:updated.filter(l=>l.status==='Nuevo')});
});
app.post('/api/demo/fastforward',auth('admin'),async(req,res)=>{
  const{leadId,minutes=35}=req.body||{};const leads=await tRead(F.leads,req.tenant);const idx=leads.findIndex(x=>x.id==leadId);if(idx===-1)return res.status(404).json({error:'Lead no encontrado'});
  const ms=minutes*60000;leads[idx].lastClientTs=new Date(new Date(leads[idx].lastClientTs||Date.now()).getTime()-ms).toISOString();leads[idx].lastInteraction=new Date(new Date(leads[idx].lastInteraction||Date.now()).getTime()-ms).toISOString();leads[idx].alertLevel=calcAlert(leads[idx]);await tWrite(F.leads,req.tenant,leads);res.json({ok:true,lead:leads[idx]});
});

app.post('/api/chat',async(req,res)=>{
  const tenant=validT(req.body?.tenant||req.query.tenant);const{sessionId,message}=req.body||{};
  if(!sessionId||!message)return res.status(400).json({error:'sessionId y message requeridos'});
  const leads=await tRead(F.leads,tenant);const allUsers=await tRead(F.users,tenant);
  let sess=chatSessions.get(sessionId),captured=false,leadId;
  if(!sess){
    leadId=Date.now();const assignedObj=await rrNext(tenant);const assigned=assignedObj?.username||'vendedor1';const n=new Date().toISOString();
    leads.unshift({id:leadId,name:'Visitante',phone:'Pendiente',source:'Chat Web',status:'Nuevo',lastInteraction:n,lastClientTs:n,interest:message.slice(0,80),sessionId,assignedTo:assigned,botActive:true,alertLevel:'none',intentSignal:'NONE',unread:true,notes:[],chatHistory:[]});
    sess={tenant,leadId,step:0};chatSessions.set(sessionId,sess);captured=true;
    alertStaff(tenant, assignedObj, '🔔 Nuevo Lead', `🔔 NUEVO LEAD: "${message.slice(0,60)}" — atiéndelo en el CRM ahora.`);
  }else{leadId=sess.leadId;sess.step++;}
  const idx=leads.findIndex(l=>l.id===leadId);
  leads[idx].chatHistory=leads[idx].chatHistory||[];leads[idx].chatHistory.push({role:'user',content:message,ts:Date.now()});
  leads[idx].unread=true;
    // Marcar secuencia WA como respondida
    if (leads[idx].waSequence) leads[idx].waSequence.replied = true;
  if(leads[idx].botActive!==false){
    if(message.trim().toLowerCase()==='/reset'){leads.splice(idx,1);await tWrite(F.leads,tenant,leads);return res.json({reply:'🔄 Lead eliminado. Listo para nuevo ingreso desde Chileautos.',status:'eliminado',alertLevel:'none'});}
    const assignedUserChat=allUsers.find(u=>u.username===leads[idx].assignedTo)||RMG_VENDORS.find(v=>v.username===leads[idx].assignedTo);
    const assignedNameChat=leads[idx].botPersona||assignedUserChat?.name||'Cata';
    const assignedPhoneChat=assignedUserChat?.phone;
    const p=await marcela(tenant,leads[idx].chatHistory.slice(0,-1),message,leads[idx].notes,assignedNameChat,leads[idx].source,leads[idx].isCompraRmg,assignedPhoneChat);
    applySignal(leads[idx],p);
    
    if(p.schedule_detected && p.schedule_text) {
        leads[idx].notes = Array.isArray(leads[idx].notes) ? leads[idx].notes : [];
        leads[idx].notes.push({content: '🚨 CITA AGENDADA POR IA: ' + p.schedule_text, author: 'Sistema', ts: Date.now()});
        leads[idx].intentSignal = 'BLUE';
        leads[idx].nextAction = {text: '📞 Llamar al cliente: ' + p.schedule_text, date: new Date(Date.now()+60000).toISOString(), createdAt: new Date().toISOString(), delegateToIA: false, iaCompleted: false};
    }

    if(!p.reply || p.reply.trim() === '') {
        leads[idx].notes = Array.isArray(leads[idx].notes) ? leads[idx].notes : [];
        leads[idx].notes.push({content: '🤫 IA detectó fin de conversación.', author: 'Sistema', ts: Date.now()});
    } else {
        leads[idx].chatHistory.push({role:'bot',content:p.reply,ts:Date.now()});
    }
    if(esKeywordCalif(message)&&!leads[idx].keywordAlertSent){
      leads[idx].keywordAlertSent=true;
      leads[idx].intentSignal='BLUE';
      try{
        const histSnip=leads[idx].chatHistory.slice(-10).map(m=>(m.role==='user'?'Cliente':'Asesor')+': '+m.content).join('\n');
        const notasSnip=(leads[idx].notes||[]).filter(n=>n.author!=='Resumen IA').slice(-3).map(n=>n.author+': '+n.content).join('\n');
        const resComp=await openai.chat.completions.create({model:'gpt-4o-mini',temperature:0.4,max_tokens:200,messages:[{role:'system',content:'Eres un asistente comercial de automotora. Con el historial de chat y las notas del vendedor, redacta un BRIEFING narrativo de maximo 3 lineas: (1) [Nombre] consulta por [auto especifico]. (2) [Que dijo sobre financiamiento, retoma, fecha o acuerdo]. (3) Sugerencia: [accion concreta para el vendedor ahora]. Espanol directo, sin emojis, sin titulos, solo el parrafo.'},{role:'user',content:'NOMBRE: '+leads[idx].name+'\nHISTORIAL:\n'+histSnip+(notasSnip?'\nNOTAS DEL VENDEDOR:\n'+notasSnip:'')}]});
        const resumenIA=(resComp.choices?.[0]?.message?.content||'').trim()||'Interés detectado en crédito/retoma.';
        leads[idx].ai_summary=resumenIA;
        alertStaff(tenant, assignedUserChat, '✅ Lead Asignado', '✅ Lead Asignado: '+leads[idx].name+'. Resumen IA: '+resumenIA+' — Entra al CRM para cerrar.');
      }catch(eIA){
        console.error('[Resumen-Error /chat]', eIA);
        leads[idx].notes.push({content:'🧠 Cliente mencionó crédito/retoma/seguro. (OpenAI falló: '+eIA.message+')',author:'Resumen IA',ts:Date.now()});
        alertStaff(tenant, assignedUserChat, '✅ Lead Asignado', '✅ Lead Asignado: '+leads[idx].name+'. Lee el resumen en la bitácora del CRM.');
      }
    }
    if(p.reply&&p.reply.indexOf('rmgautos.cl')!==-1){leads[idx].nextAction={text:'¿Pudiste ver la ficha en el enlace? Fíjate en los detalles del equipamiento 👀 ¿Qué te pareció?',date:new Date(Date.now()+3*60000).toISOString(),createdAt:new Date().toISOString(),delegateToIA:true,iaCompleted:false};}
    leads[idx].alertLevel=calcAlert(leads[idx]);
    await tWrite(F.leads,tenant,leads);
    return res.json({reply:p.reply,sessionId,leadCaptured:captured,leadId,intentSignal:leads[idx].intentSignal,status:leads[idx].status});
  }
  await tWrite(F.leads,tenant,leads);res.json({reply:null,sessionId,leadCaptured:captured,leadId,botPaused:true});
});


app.post('/api/leads/inbound', async (req, res) => {
  try {
    const { tenant='demo_automotora', name, phone='Pendiente', source='Chileautos', interest='', status='esperando_respuesta_chileautos', botActive=false, externalId=null, notes:extraNotes=[] } = req.body;
    const n = new Date().toISOString();
    const leads = await tRead(F.leads, tenant);

    // Deduplicar por externalId (leadId de Chileautos) o por teléfono si no es Pendiente
    let exists = null;
    if (externalId) {
      exists = leads.find(l => l.externalId === externalId);
    } else if (phone && phone !== 'Pendiente') {
      const clean2 = phone.replace(/\D/g,'');
      exists = leads.find(l => l.phone && l.phone.replace(/\D/g,'').includes(clean2));
    }
    if (exists) return res.json({ ok: true, leadId: exists.id, skipped: true });

    const clean = phone !== 'Pendiente' ? phone.replace(/\D/g,'') : '';
    const assignedObj = await rrNext(tenant) || { username: 'vendedor1' };
    const initNotes = [{ content: `Lead recibido desde ${source}. En sala de espera.`, author: 'Bot', ts: Date.now() }];
    const allNotes = [...initNotes, ...extraNotes];
    const lead = {
      id: Date.now(),
      externalId,
      name: name || 'Lead Chileautos',
      phone: clean ? '+' + clean : 'Pendiente',
      source,
      interest,
      status,
      botActive,
      alertLevel: 'none',
      intentSignal: 'NONE',
      unread: true,
      assignedTo: assignedObj.username,
      lastInteraction: n,
      lastClientTs: n,
      notes: allNotes,
      chatHistory: [],
      media: []
    };
    leads.unshift(lead);
    await tWrite(F.leads, tenant, leads);
    alertStaff(tenant, assignedObj, '🔔 Nuevo Lead Chileautos', '🔔 NUEVO LEAD CHILEAUTOS asignado a ti. Entra a FunnelOS → Chileautos para verlo.');
    console.log('[INBOUND] Lead creado:', name, phone, status, externalId || '');
    res.json({ ok: true, leadId: lead.id });
  } catch(e) {
    console.error('[INBOUND]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── ENDPOINT: Crear lead manual desde el frontend ────────────────────────

// ── Prospeccion — antesala del lead (dic-2026) ─────────────
// El registro vive en prospeccion.json y no toca leads.json hasta que un ejecutivo
// lo convierte. Asi la analitica por canal y el SLA siguen midiendo solo leads reales.
function prospGuard(req,res){
  if(!prospOn(req.tenant)){res.status(404).json({error:'Modulo no habilitado para este tenant'});return false;}
  return true;
}
function prospVisible(p,user){
  if(user.role==='admin'||user.role==='supervisor')return true;
  return !p.ejecutivo||p.ejecutivo===user.username;
}
function prospListo(p){
  // Regla JC: contactado + al menos un interes marcado.
  return p.estado==='contactado' && Array.isArray(p.interes) && p.interes.length>0;
}

app.get('/api/prospeccion',auth(),async(req,res)=>{
  if(!prospGuard(req,res))return;
  const all=await tRead(F.prospeccion,req.tenant);
  let out=all.filter(p=>prospVisible(p,req.user));
  if(req.query.estado)out=out.filter(p=>p.estado===req.query.estado);
  if(req.query.ejecutivo)out=out.filter(p=>p.ejecutivo===req.query.ejecutivo);
  if(req.query.portal)out=out.filter(p=>p.portal===req.query.portal);
  if(req.query.pendientes==='1')out=out.filter(p=>!p.leadId&&p.estado!=='descartado'&&p.estado!=='abortado');
  res.json(out);
});

// Carga masiva desde la planilla nocturna. Deduplica por telefono contra prospeccion
// y contra leads: el mismo dueno aparece en los dos portales y en dias distintos.
// Importacion compartida: la usa la carga manual (con sesion) y la nocturna (con llave).
// Deduplica por telefono contra prospeccion y contra leads, porque el mismo dueno aparece
// en los dos portales y en dias distintos.
async function prospIngestar(tenant,filas,origen){
  const prosp=await tRead(F.prospeccion,tenant);
  const leads=await tRead(F.leads,tenant);
  const vistos=new Set();
  prosp.forEach(p=>{if(p.telefono)vistos.add(solodig(p.telefono));});
  leads.forEach(l=>{if(l.phone)vistos.add(solodig(l.phone));});
  let nuevos=0,dup=0,sinTel=0;
  const ts=new Date().toISOString();
  filas.forEach(f=>{
    const tel=solodig(f.telefono||f.Telefono||f['Teléfono']);
    if(!tel){sinTel++;return;}
    if(vistos.has(tel)){dup++;return;}
    vistos.add(tel);
    prosp.unshift({
      id:'P'+Date.now()+'_'+Math.random().toString(36).slice(2,7),
      avisoId:f.avisoId||f['ID aviso']||'',
      portal:f.portal||f.Portal||'',
      vehiculo:f.vehiculo||f['Vehículo']||f.Vehiculo||'',
      precioPublicado:Number(solodig(f.precio||f.Precio))||0,
      anno:Number(f.anno||f['Año']||f.Anno)||0,
      km:Number(solodig(f.km||f.Km))||0,
      comuna:f.comuna||f.Comuna||'',
      telefono:tel,
      linkAviso:f.linkAviso||f.Aviso||f.link||'',
      capturadoEl:f.capturadoEl||ts,
      importadoEl:ts,
      estado:'sin_contactar',
      ejecutivo:null,
      interes:[],
      precioPretendido:null,
      bitacora:[],
      nextAction:null,
      leadId:null
    });
    nuevos++;
  });
  await tWrite(F.prospeccion,tenant,prosp);
  console.log('[PROSPECCION] '+(origen||'import')+': '+nuevos+' nuevos, '+dup+' duplicados, '+sinTel+' sin telefono (tenant '+tenant+')');
  return {ok:true,nuevos:nuevos,duplicados:dup,sinTelefono:sinTel,total:prosp.length};
}

// Entrada automatica de la extraccion nocturna. Sin sesion: se autentica con una llave
// de Render. Si PROSPECCION_KEY no esta configurada el endpoint queda cerrado, para que
// un despliegue a medias no lo deje abierto a cualquiera.
app.post('/api/prospeccion/ingest',async(req,res)=>{
  const clave=(process.env.PROSPECCION_KEY||'').trim();
  if(!clave){console.warn('[PROSPECCION] ingest rechazado: falta PROSPECCION_KEY');return res.status(503).json({error:'Ingesta no configurada'});}
  if((req.header('X-Prospeccion-Key')||'')!==clave){console.warn('[PROSPECCION] ingest con llave invalida');return res.status(401).json({error:'Llave invalida'});}
  const tenant=(req.body&&req.body.tenant)||'demo_automotora';
  if(!prospOn(tenant))return res.status(400).json({error:'Tenant sin prospeccion'});
  const filas=Array.isArray(req.body&&req.body.filas)?req.body.filas:null;
  if(!filas)return res.status(400).json({error:'Falta filas[]'});
  if(filas.length>2000)return res.status(413).json({error:'Maximo 2000 filas por llamada'});
  try{
    const r=await prospIngestar(tenant,filas,'ingest');
    res.json(r);
  }catch(e){
    console.error('[PROSPECCION] ingest fallo:',e.message);
    res.status(500).json({error:e.message});
  }
});

app.post('/api/prospeccion/import',auth('admin','supervisor'),async(req,res)=>{
  if(!prospGuard(req,res))return;
  const filas=Array.isArray(req.body&&req.body.filas)?req.body.filas:null;
  if(!filas)return res.status(400).json({error:'Falta filas[]'});
  const r=await prospIngestar(req.tenant,filas,'import manual');
  res.json(r);
});

app.post('/api/prospeccion/:id/tomar',auth(),async(req,res)=>{
  if(!prospGuard(req,res))return;
  const prosp=await tRead(F.prospeccion,req.tenant);
  const i=prosp.findIndex(p=>p.id===req.params.id);
  if(i===-1)return res.status(404).json({error:'No encontrado'});
  if(prosp[i].ejecutivo&&prosp[i].ejecutivo!==req.user.username&&req.user.role!=='admin')
    return res.status(409).json({error:'Ya lo tomo '+prosp[i].ejecutivo});
  prosp[i].ejecutivo=req.user.username;
  prosp[i].tomadoEl=new Date().toISOString();
  await tWrite(F.prospeccion,req.tenant,prosp);
  res.json(prosp[i]);
});

app.patch('/api/prospeccion/:id',auth(),async(req,res)=>{
  if(!prospGuard(req,res))return;
  const prosp=await tRead(F.prospeccion,req.tenant);
  const i=prosp.findIndex(p=>p.id===req.params.id);
  if(i===-1)return res.status(404).json({error:'No encontrado'});
  if(!prospVisible(prosp[i],req.user))return res.status(403).json({error:'Sin permisos'});
  const b=req.body||{};
  if(b.estado!==undefined){
    if(!ESTADOS_PROSP.includes(b.estado))return res.status(400).json({error:'Estado invalido'});
    prosp[i].estado=b.estado;
  }
  if(b.interes!==undefined){
    if(!Array.isArray(b.interes))return res.status(400).json({error:'interes debe ser array'});
    const malo=b.interes.find(x=>!INTERESES_PROSP.includes(x));
    if(malo)return res.status(400).json({error:'Interes invalido: '+malo});
    prosp[i].interes=b.interes;
  }
  if(b.precioPretendido!==undefined)prosp[i].precioPretendido=Number(solodig(b.precioPretendido))||null;
  if(b.nextAction!==undefined)prosp[i].nextAction=b.nextAction;
  if(b.vehiculo!==undefined)prosp[i].vehiculo=b.vehiculo;
  if(b.nombre!==undefined)prosp[i].nombre=b.nombre;
  prosp[i].actualizadoEl=new Date().toISOString();
  await tWrite(F.prospeccion,req.tenant,prosp);
  res.json(prosp[i]);
});

// Abortar en masa: manda los prospectos seleccionados a la sub-pestana Abortados.
// No borra: deja traza en bitacora y es reversible con deshacer:true.
app.post('/api/prospeccion/abortar',auth(),async(req,res)=>{
  if(!prospGuard(req,res))return;
  const {ids,deshacer,motivo}=req.body||{};
  if(!Array.isArray(ids)||!ids.length)return res.status(400).json({error:'Faltan ids'});
  const prosp=await tRead(F.prospeccion,req.tenant);
  const destino=deshacer===true?'sin_contactar':'abortado';
  let tocados=0,sinPermiso=0;
  ids.forEach(id=>{
    const i=prosp.findIndex(p=>p.id===id);
    if(i===-1)return;
    if(!prospVisible(prosp[i],req.user)){sinPermiso++;return;}
    prosp[i].estado=destino;
    prosp[i].bitacora=prosp[i].bitacora||[];
    prosp[i].bitacora.push({resultado:destino==='abortado'?'Abortado':'Reactivado',nota:motivo||'',autor:req.user.username,ts:Date.now()});
    if(destino==='abortado'){prosp[i].abortadoEl=new Date().toISOString();prosp[i].abortadoPor=req.user.username;}
    else{delete prosp[i].abortadoEl;delete prosp[i].abortadoPor;}
    prosp[i].actualizadoEl=new Date().toISOString();
    tocados++;
  });
  await tWrite(F.prospeccion,req.tenant,prosp);
  console.log('[PROSPECCION] '+destino+': '+tocados+' prospectos ('+req.user.username+')');
  res.json({ok:true,tocados,sinPermiso,estado:destino});
});

app.post('/api/prospeccion/:id/bitacora',auth(),async(req,res)=>{
  if(!prospGuard(req,res))return;
  const {resultado,nota}=req.body||{};
  if(!resultado)return res.status(400).json({error:'Falta resultado'});
  const prosp=await tRead(F.prospeccion,req.tenant);
  const i=prosp.findIndex(p=>p.id===req.params.id);
  if(i===-1)return res.status(404).json({error:'No encontrado'});
  if(!prospVisible(prosp[i],req.user))return res.status(403).json({error:'Sin permisos'});
  prosp[i].bitacora=prosp[i].bitacora||[];
  prosp[i].bitacora.push({resultado:resultado,nota:nota||'',autor:req.user.username,ts:Date.now()});
  if(!prosp[i].ejecutivo)prosp[i].ejecutivo=req.user.username;
  prosp[i].actualizadoEl=new Date().toISOString();
  await tWrite(F.prospeccion,req.tenant,prosp);
  res.json(prosp[i]);
});

// Marca que se abrio WhatsApp con el mensaje listo para este prospecto.
// Ojo: WhatsApp Web no deja enviar desde afuera, el ejecutivo aprieta enviar.
// Por eso el estado es optimista y se puede devolver a mano desde la ficha.
app.post('/api/prospeccion/:id/wsp',auth(),async(req,res)=>{
  if(!prospGuard(req,res))return;
  const prosp=await tRead(F.prospeccion,req.tenant);
  const i=prosp.findIndex(p=>p.id===req.params.id);
  if(i===-1)return res.status(404).json({error:'No encontrado'});
  if(!prospVisible(prosp[i],req.user))return res.status(403).json({error:'Sin permisos'});
  prosp[i].estado='wsp_enviado';
  prosp[i].wspEnviadoEl=new Date().toISOString();
  prosp[i].wspEnviadoPor=req.user.username;
  prosp[i].bitacora=prosp[i].bitacora||[];
  prosp[i].bitacora.push({resultado:'WhatsApp enviado',nota:'',autor:req.user.username,ts:Date.now()});
  if(!prosp[i].ejecutivo)prosp[i].ejecutivo=req.user.username;
  prosp[i].actualizadoEl=new Date().toISOString();
  await tWrite(F.prospeccion,req.tenant,prosp);
  res.json(prosp[i]);
});

// Convertir en lead. El lead queda con el ejecutivo que lo trabajo: quien hizo la
// llamada en frio se queda con el caso, no vuelve al rotativo.
app.post('/api/prospeccion/:id/convertir',auth(),async(req,res)=>{
  if(!prospGuard(req,res))return;
  const prosp=await tRead(F.prospeccion,req.tenant);
  const i=prosp.findIndex(p=>p.id===req.params.id);
  if(i===-1)return res.status(404).json({error:'No encontrado'});
  const p=prosp[i];
  if(!prospVisible(p,req.user))return res.status(403).json({error:'Sin permisos'});
  if(p.leadId)return res.status(409).json({error:'Ya fue convertido (lead '+p.leadId+')'});
  if(!prospListo(p))return res.status(400).json({error:'Falta contactarlo y marcar al menos un interes'});
  const leads=await tRead(F.leads,req.tenant);
  const tel=solodig(p.telefono);
  const ya=leads.find(l=>l.phone&&solodig(l.phone).includes(tel));
  if(ya)return res.status(409).json({error:'Ya existe un lead con ese telefono (id '+ya.id+')'});
  const n=new Date().toISOString();
  const quiereVender=p.interes.includes('vender')||p.interes.includes('consignar');
  const notas=[{content:'Lead creado desde Prospeccion. Aviso '+(p.portal||'')+' '+(p.avisoId||'')+'. Publicado en $'+(p.precioPublicado||0)+(p.precioPretendido?', pide $'+p.precioPretendido:'')+'.',author:'Sistema',ts:Date.now()}];
  (p.bitacora||[]).forEach(b=>notas.push({content:'[Prospeccion] '+b.resultado+(b.nota?': '+b.nota:''),author:b.autor,ts:b.ts}));
  const lead={
    id:Date.now(),
    name:p.nombre||(p.vehiculo||'Prospecto')+' — '+(p.comuna||''),
    phone:p.telefono,
    source:'Prospección',
    interest:(p.vehiculo||'')+(p.anno?' '+p.anno:''),
    status:'Nuevo',
    botActive:false,
    isCompraRmg:quiereVender,
    alertLevel:'none',intentSignal:'NONE',unread:true,
    assignedTo:p.ejecutivo||req.user.username,
    lastInteraction:n,lastClientTs:n,createdAt:n,
    notes:notas,chatHistory:[],media:[],pastActions:[],
    nextAction:p.nextAction||null,
    prospeccionId:p.id,
    prospeccionInteres:p.interes,
    prospeccionPrecioPretendido:p.precioPretendido||null,
    prospeccionLinkAviso:p.linkAviso||''
  };
  leads.unshift(lead);
  await tWrite(F.leads,req.tenant,leads);
  prosp[i].leadId=lead.id;
  prosp[i].convertidoEl=n;
  await tWrite(F.prospeccion,req.tenant,prosp);
  try{
    const team=await tRead(F.users,req.tenant);
    const v=(team||[]).find(u=>u.username===lead.assignedTo);
    alertStaff(req.tenant,v,'🔔 Lead desde Prospeccion','🔔 '+lead.name+' paso de prospeccion a lead y quedo contigo.');
  }catch(_){}
  console.log('[PROSPECCION] convertido '+p.id+' -> lead '+lead.id+' ('+lead.assignedTo+')');
  res.json({ok:true,leadId:lead.id});
});

app.get('/api/prospeccion/resumen',auth(),async(req,res)=>{
  if(!prospGuard(req,res))return;
  const all=await tRead(F.prospeccion,req.tenant);
  const r={total:all.length,convertidos:0,sinTelefono:0};
  ESTADOS_PROSP.forEach(e=>r[e]=0);
  all.forEach(p=>{if(p.leadId)r.convertidos++;if(r[p.estado]!==undefined)r[p.estado]++;});
  res.json(r);
});

app.post('/api/leads/manual', auth('admin','vendedor','supervisor','tasador'),async (req, res) => {
  try {
    const tenant = req.tenant || 'demo_automotora';
    const { nombre, phone='Pendiente', canal='WhatsApp', asignado, interes='', nota='', status='Nuevo', isCompraRmg=false, isConsignacion=false } = req.body;
    if (!nombre) return res.status(400).json({ error: 'Nombre obligatorio' });
    const n = new Date().toISOString();
    const leads = await tRead(F.leads, tenant);
    if (phone !== 'Pendiente') {
      const clean2 = phone.replace(/\D/g,'');
      const exists = leads.find(l => l.phone && l.phone.replace(/\D/g,'').includes(clean2));
      if (exists) return res.status(400).json({ error: 'Ya existe un lead con ese telefono.' });
    }
    const initNotes = [];
    if (nota) initNotes.push({ content: nota, author: req.user?.username || 'Manual', ts: Date.now() });
    initNotes.push({ content: 'Lead creado manualmente. Canal: ' + canal, author: 'Sistema', ts: Date.now() });
    const lead = {
      id: Date.now(), name: nombre, phone, source: canal, interest: interes,
      status, botActive: status === 'Nuevo', isCompraRmg: isCompraRmg === true,
      alertLevel: 'none', intentSignal: 'NONE', unread: true,
      assignedTo: asignado || (esRotable(req.user) ? req.user.username
        : ((isCompraRmg === true || /compramos|compra directa/i.test(String(canal))) ? ((await getComprasAssignee(tenant)).username)
        : ((await rrNext(tenant))?.username || 'vendedor1'))),
      lastInteraction: n, lastClientTs: status === 'Nuevo' ? n : new Date().toISOString(), createdAt: n,
      notes: initNotes, chatHistory: [], media: [], pastActions: [], nextAction: { text: '📞 Llamar al cliente (Plantilla WA enviada)', date: new Date(Date.now() + 30 * 60000).toISOString(), createdAt: n, delegateToIA: false, iaCompleted: false },
      waSequence: { step: 1, lastSentAt: n, replied: false } };
    if(isConsignacion===true||canal==='Consignación'){lead.isConsignacion=true;lead.assignedTo=CONSIGNACION_ASSIGNEE;}
    leads.unshift(lead);
    await tWrite(F.leads, tenant, leads);
    const token = (process.env.WA_TOKEN || '').trim(), phoneId = (process.env.WA_PHONE_ID || '').trim();
    if (token && phoneId && phone !== 'Pendiente') {
      try {
        const phoneClean = phone.replace(/\D/g,'');
        const templateName = 'saludo1';
        const waRes = await fetch('https://graph.facebook.com/v19.0/' + phoneId + '/messages', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messaging_product: 'whatsapp', to: phoneClean, type: 'template',
            template: { name: templateName, language: { code: 'es' } }
          })
        });
        const waJson = await waRes.json();
        if (waRes.ok) {
          console.log('[LEAD-MANUAL] Plantilla WA enviada a', phone);
          const leads2 = await tRead(F.leads, tenant);
          const li = leads2.findIndex(l => l.id === lead.id);
          if (li !== -1) {
            leads2[li].chatHistory.push({ role: 'bot', content: '[PLANTILLA WA] Hola ' + nombre + ', te contactamos desde RMG Autos por el ' + (interes||'vehiculo') + '.', ts: Date.now() });
            await tWrite(F.leads, tenant, leads2);
          }
        } else { console.warn('[LEAD-MANUAL] Plantilla no enviada:', JSON.stringify(waJson)); }
      } catch(we) { console.error('[LEAD-MANUAL] WA exc:', we.message); }
    }
    const team = await tRead(F.users, tenant);
    const vend = (team||[]).find(u => u.username === lead.assignedTo);
    alertStaff(tenant, vend, '🔔 Nuevo Lead Manual', '🔔 NUEVO LEAD MANUAL [' + canal + ']: ' + nombre + ' asignado a ti en FunnelOS.');
    console.log('[LEAD-MANUAL] Creado:', nombre, phone, canal, status);
    res.json({ ok: true, leadId: lead.id });
  } catch(e) {
    console.error('[LEAD-MANUAL]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/chileautos/webhook', async (req, res) => {
  try {
    res.sendStatus(200);
    const payload = req.body;
    const tenant = 'demo_automotora';
    const prospect = payload.Prospect || payload.prospect || {};
    const vehicle  = payload.Vehicle  || payload.vehicle  || {};
    const firstName = prospect.FirstName || prospect.firstName || '';
    const lastName  = prospect.LastName  || prospect.lastName  || '';
    const name = (firstName + ' ' + lastName).trim() || 'Lead Chileautos';
    const phones = prospect.PhoneNumbers || prospect.phoneNumbers || [];
    let rawPhone = '';
    if (Array.isArray(phones) && phones.length) {
      const mob = phones.find(p => (p.Type||p.type||'').toLowerCase().includes('mobile')) || phones[0];
      rawPhone = mob.Number || mob.number || mob.Value || mob.value || '';
    }
    const clean = rawPhone.replace(/\D/g,'');
    const phone  = clean ? (clean.startsWith('56') ? '+'+clean : '+56'+clean) : 'Pendiente';
    const vehicleTitle = vehicle.Title || vehicle.title || vehicle.Make && (vehicle.Make+' '+vehicle.Model+' '+(vehicle.Year||'')).trim() || 'Vehículo consultado';
    const externalId = payload.LeadId || payload.leadId || payload.Id || null;
    const n = new Date().toISOString();
    const leads = await tRead(F.leads, tenant);
    const phoneClean = phone.replace(/\D/g,'');
    const existing = leads.findIndex(l => {
      if (externalId && l.externalId === externalId) return true;
      if (phone !== 'Pendiente' && l.phone && l.phone.replace(/\D/g,'').includes(phoneClean)) return true;
      return false;
    });
    if (existing !== -1) {
      const existingLead = leads[existing];
      // Si ya está en sala de espera CA, es multicotizante real
      if (existingLead.status === 'esperando_respuesta_chileautos') {
        leads[existing].isMulticotizante = true;
        leads[existing].interest = vehicleTitle;
        leads[existing].history = leads[existing].history || [];
        leads[existing].history.push({ ts: Date.now(), content: '[SISTEMA] Nueva cotización vía Chileautos: ' + vehicleTitle });
        leads[existing].lastInteraction = n;
        await tWrite(F.leads, tenant, leads);
        console.log('[CA-WEBHOOK] Multicotizante en sala espera actualizado:', name, phone);
        return;
      }
      // Si ya tiene conversación activa (no es sala de espera), registrar en historial
      if (existingLead.chatHistory && existingLead.chatHistory.length > 0) {
        leads[existing].isMulticotizante = true;
        leads[existing].interest = vehicleTitle;
        leads[existing].history = leads[existing].history || [];
        leads[existing].history.push({ ts: Date.now(), content: '[SISTEMA] Nueva cotización vía Chileautos: ' + vehicleTitle });
        leads[existing].lastInteraction = n;
        await tWrite(F.leads, tenant, leads);
        console.log('[CA-WEBHOOK] Multicotizante con chat activo:', name, phone);
        return;
      }
      // Lead existe pero sin conversación → moverlo a sala de espera CA
      leads[existing].status = 'esperando_respuesta_chileautos';
      leads[existing].interest = vehicleTitle;
      leads[existing].source = 'Chileautos';
      leads[existing].externalId = externalId;
      leads[existing].isMulticotizante = false;
      leads[existing].botActive = false;
      leads[existing].lastInteraction = n;
      leads[existing].lastClientTs = new Date().toISOString();
      leads[existing].history = [{ ts: Date.now(), content: 'Lead recibido desde Chileautos: ' + vehicleTitle }];
      leads[existing].notes = [{ content: 'Lead recibido desde Chileautos. Vehículo: ' + vehicleTitle, author: 'Bot', ts: Date.now() }];
      leads[existing].chatHistory = [];
      await tWrite(F.leads, tenant, leads);
      console.log('[CA-WEBHOOK] Lead existente movido a sala espera CA:', name, phone);
      // Disparar WA igualmente para este lead
    }
    const assignedObj = await rrNext(tenant) || { username: 'vendedor1' };
    const newLead = {
      id: Date.now(), externalId, name, phone, source: 'Chileautos',
      interest: vehicleTitle, status: 'esperando_respuesta_chileautos',
      botActive: false, isMulticotizante: false, alertLevel: 'none',
      intentSignal: 'NONE', unread: true, assignedTo: assignedObj.username,
      lastInteraction: n, lastClientTs: n,
      history: [{ ts: Date.now(), content: 'Lead recibido desde Chileautos: ' + vehicleTitle }],
      notes: [{ content: 'Lead recibido desde Chileautos. Vehículo: ' + vehicleTitle, author: 'Bot', ts: Date.now() }],
      chatHistory: [], media: []
    };
    leads.unshift(newLead);
    await tWrite(F.leads, tenant, leads);
    const token = (process.env.WA_TOKEN || '').trim(), phoneId = (process.env.WA_PHONE_ID || '').trim();
    if (token && phoneId && phone !== 'Pendiente') {
      try {
        const templateName = 'saludo1';
        const waRes = await fetch(`https://graph.facebook.com/v19.0/${phoneId}/messages`, {
          method: 'POST',
          headers: { Authorization: 'Bearer '+token, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messaging_product: 'whatsapp', to: phoneClean,
            type: 'template',
            template: { name: templateName, language: { code: 'es' } }
          })
        });
        const waJson = await waRes.json();
        if (waRes.ok) {
          console.log('[CA-WEBHOOK] ✅ Plantilla WA enviada a', phone, '| template:', templateName);
          const leads2 = await tRead(F.leads, tenant);
          const nIdx = leads2.findIndex(l => l.externalId === externalId || (phone !== 'Pendiente' && l.phone && l.phone.replace(/\D/g,'').includes(phoneClean)));
          if (nIdx !== -1) {
            leads2[nIdx].chatHistory = leads2[nIdx].chatHistory || [];
            leads2[nIdx].chatHistory.push({ role: 'bot', content: `[PLANTILLA WA ENVIADA] Hola ${firstName||name}, te contactamos desde RMG Autos sobre el ${vehicleTitle} que consultaste en Chileautos.`, ts: Date.now() });
            await tWrite(F.leads, tenant, leads2);
          }
        } else {
          console.error('[CA-WEBHOOK] WA error:', JSON.stringify(waJson));
        }
      } catch(we) { console.error('[CA-WEBHOOK] WA exc:', we.message); }
    } else if (phone === 'Pendiente') {
      console.log('[CA-WEBHOOK] Sin teléfono — plantilla WA no enviada');
    }
    alertStaff(tenant, assignedObj, '🔔 Nuevo Lead Chileautos', '🔔 NUEVO LEAD CHILEAUTOS: ' + name + ' interesado en ' + vehicleTitle);
    console.log('[CA-WEBHOOK] Lead creado:', name, phone, vehicleTitle);
  } catch(e) {
    console.error('[CA-WEBHOOK]', e.message);
  }
});

app.get('/webhook',(req,res)=>{const vt=process.env.WA_VERIFY_TOKEN||'zara_token_123';if(req.query['hub.mode']==='subscribe'&&req.query['hub.verify_token']===vt)return res.status(200).send(req.query['hub.challenge']);res.sendStatus(403);});

// --- PROXY DE MEDIA META ---
app.get('/api/media/:mediaId', async (req, res) => {
  try {
    const mediaId = req.params.mediaId;
    if (!mediaId || mediaId === 'undefined') return res.status(400).send('ID invalido');
    const token = (process.env.WA_TOKEN || '').trim();
    if (!token) return res.status(500).send('Error: Sin token WA_TOKEN configurado en el servidor');
    
    const uRes = await fetch(`https://graph.facebook.com/v19.0/${mediaId}`, { 
        headers: { 'Authorization': `Bearer ${token}` } 
    });
    const uData = await uRes.json();
    
    if (!uData.url) {
        console.error('Meta API Error:', uData);
        return res.status(404).send('Error de Meta: ' + JSON.stringify(uData));
    }
    
    const mRes = await fetch(uData.url, { 
        headers: { 'Authorization': `Bearer ${token}` } 
    });
    
    if (!mRes.ok) {
        const errText = await mRes.text();
        return res.status(mRes.status).send('Fallo al descargar archivo de Meta: ' + errText);
    }

    const buffer = await mRes.arrayBuffer();
    const contentType = mRes.headers.get('content-type');
    
    res.setHeader('Content-Type', contentType || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.send(Buffer.from(buffer));
  } catch (e) {
    console.error('Error en Proxy Multimedia:', e);
    res.status(500).send('Error interno en el servidor Node');
  }
});
// --- FIN PROXY ---

function detectSource(text){
  if(!text) return null;
  const t = text.toLowerCase();
  if(t.includes('chileautos')) return 'Chileautos';
  if(t.includes('yapo')) return 'Yapo';
  if(t.includes('mercadolibre')||t.includes('mercado libre')) return 'MercadoLibre';
  if(t.includes('facebook')||t.includes('meta')||t.includes('instagram')) return 'Meta Ads';
  if(t.includes('autocasion')||t.includes('auto casion')) return 'Autocasion';
  if(t.includes('dercocenter')||t.includes('derco')) return 'Derco';
  return null;
}
// ─── Número de prospección RMG Parts (+56 9 7286 4315) ─────────────────────────
// Está en la misma cuenta de WhatsApp que Cata, así que Meta manda sus mensajes a este mismo
// webhook. Cata NO los procesa: se reenvían al ERP de RMG Parts (pestaña "Para llamar" de Abril).
const RMG_PARTS_PHONE_ID = (process.env.RMG_PARTS_PHONE_ID || '1336974659509279').trim();
const RMG_PARTS_EVENTO_URL = (process.env.RMG_PARTS_EVENTO_URL || 'https://rmg-parts-erp.onrender.com/api/prospeccion-auto/evento').trim();
async function reenviarRmgParts(payload){
  const key=(process.env.PROSPECCION_CRON_KEY||'').trim();
  if(!key){console.error('[RMG-PARTS] Falta PROSPECCION_CRON_KEY en Render: el mensaje NO llegó al ERP',JSON.stringify(payload).slice(0,200));return;}
  for(let intento=1;intento<=3;intento++){
    try{
      const r=await fetch(RMG_PARTS_EVENTO_URL,{method:'POST',headers:{'Content-Type':'application/json','x-prospeccion-key':key},body:JSON.stringify(payload),signal:AbortSignal.timeout(20000)});
      if(r.ok)return;
      console.error('[RMG-PARTS] ERP respondió',r.status,(await r.text()).slice(0,200));
      if(r.status<500)return;
    }catch(e){console.error('[RMG-PARTS] intento',intento,e.message);}
    await new Promise(ok=>setTimeout(ok,3000*intento));   // el ERP en Render puede estar despertando
  }
}
async function webhookRmgParts(val){
  for(const st of (val.statuses||[])) await reenviarRmgParts({tipo:'estado',wamid:st.id,estado:st.status});
  for(const m of (val.messages||[])){
    const texto=m.button?.text||m.interactive?.button_reply?.title||m.interactive?.list_reply?.title||m.text?.body
      ||(m.type?`[${m.type}]`:'[mensaje]');
    const tipo=(m.type==='button'||m.type==='interactive')?'boton':'texto';
    await reenviarRmgParts({telefono:m.from,tipo,texto,nombre:val.contacts?.[0]?.profile?.name||null,wamid:m.id});
    console.log('[RMG-PARTS] reenviado al ERP:',m.from,tipo,String(texto).slice(0,60));
  }
}

app.post('/webhook',async(req,res)=>{
  if(!req.body.object)return res.sendStatus(404);res.sendStatus(200);
  try{
    const val=req.body.entry?.[0]?.changes?.[0]?.value;
    if(val?.metadata?.phone_number_id===RMG_PARTS_PHONE_ID){await webhookRmgParts(val);return;}
    const msg=val?.messages?.[0];if(!msg)return;
    const from=msg.from;
    // Extracción robusta: cubre text, button, interactive (reply/list), template, order y sticker
    let body=
      msg.text?.body                                        // mensaje de texto normal
      || msg.button?.text                                   // clic en botón rápido
      || msg.interactive?.button_reply?.title               // botón interactivo
      || msg.interactive?.list_reply?.title                 // selección de lista
      || (msg.interactive?.nfm_reply?.response_json         // formulario (lead gen)
            ? (() => { try { const d=JSON.parse(msg.interactive.nfm_reply.response_json); return Object.entries(d).map(([k,v])=>k+': '+v).join('\n'); } catch(e){return null;} })()
            : null)
      || (msg.type==='order' ? '[ORDEN RECIBIDA]' : null)   // orden de catálogo
      || (msg.type==='sticker' ? '[STICKER]' : null)        // sticker — no null para no perder el lead
      || null;

    // Guarda el objeto original del formulario nativo (WhatsApp Flow) sin pasar por regex de texto —
    // los nombres de campo dependen de cómo se armó el Flow en Meta y pueden no calzar con las etiquetas
    // "Full Name:", "Marca y Modelo:", etc. que espera parseFormularioComprasRMG. Con el objeto crudo
    // nunca se pierde el dato, aunque el parser de texto no reconozca las etiquetas.
    let nfmFormData = null;
    if (msg.interactive?.nfm_reply?.response_json) {
      try {
        nfmFormData = JSON.parse(msg.interactive.nfm_reply.response_json);
        console.log('[WH-NFM-FORM] Formulario nativo recibido de', from, '— campos:', JSON.stringify(nfmFormData));
      } catch(eNfm) {
        console.warn('[WH-NFM-FORM] No se pudo parsear response_json:', eNfm.message);
      }
    }
    // Si el tipo es template el portal ya envió plantilla — creamos lead de todas formas
    if(req.body.entry?.[0]?.changes?.[0]?.value?.statuses) return res.sendStatus(200);
    if(!body && msg.type==='template') body='[Mensaje de plantilla automática]';
    // Log de tipos desconocidos para debugging
    if(!body && msg.type && !['image','audio','video','document'].includes(msg.type)){
      console.warn('[WH-UNKNOWN-TYPE] Tipo de mensaje no capturado:',msg.type,'from:',from,'payload:',JSON.stringify(msg).slice(0,200));
    }

    // R2: Captura referral de Meta Ads (WhatsApp Business API)
    const referral=msg.referral||null;
    const adTracing=referral?{
      ad_id:referral.headline_id||referral.source_id||referral.ad_id||null,
      headline:referral.headline||null,
      source_url:referral.source_url||null,
      source_type:referral.source_type||null,
      media_type:referral.media_type||null,
    }:null;

    // dic-2026: diagnostico de entradas desde anuncio CTX.
    // Si el referral llega, se registra entero. Si no llega pero el mensaje tiene la
    // forma del saludo de bienvenida de Meta, se vuelca el payload crudo para saber
    // si WhatsApp no lo manda o si se esta perdiendo antes de este punto.
    if (referral) {
      console.log('[WH-REF-OK]', from, JSON.stringify(referral).slice(0, 400));
    } else {
      const _tx = (msg.text && msg.text.body ? msg.text.body : '')
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (_tx.indexOf('quiero mas informacion') !== -1 || _tx.indexOf('me interesa') !== -1) {
        console.warn('[WH-REF-MISS]', from, 'mensaje tipo anuncio sin referral. payload:',
          JSON.stringify(msg).slice(0, 800));
      }
    }

    // --- PDF ENTREGA/RECEPCIÓN HANDLER ---
    if (msg.type === 'document') {
      try {
        const docId = msg.document?.id;
        const docName = msg.document?.filename || '';
        const tenant = 'demo_automotora';

        // Solo procesar PDFs con nombre que sugiera acta de entrega
        const isPDF = (msg.document?.mime_type || '').includes('pdf') || docName.toLowerCase().endsWith('.pdf');
        if (isPDF) {
          // Descargar el PDF desde Meta
          const metaUrlRes = await fetch(`https://graph.facebook.com/v19.0/${docId}`, {
            headers: { Authorization: `Bearer ${(process.env.WA_TOKEN || '').trim()}` }
          });
          const metaUrlData = await metaUrlRes.json();
          let patenteEncontrada = null;

          if (metaUrlData.url) {
            const pdfRes = await fetch(metaUrlData.url, {
              headers: { Authorization: `Bearer ${(process.env.WA_TOKEN || '').trim()}` }
            });
            const pdfBuffer = Buffer.from(await pdfRes.arrayBuffer());

            // Intentar extraer texto del PDF con pdf-parse
            try {
              const pdfParse = require('pdf-parse');
              const pdfData = await pdfParse(pdfBuffer);
              const text = pdfData.text || '';
              // Buscar patente chilena: 2-4 letras + 2-4 dígitos (o formato antiguo XX-NNNN)
              const match = text.match(/\b([A-Z]{2,4}[-\s]?\d{2,4})\b/i);
              if (match) patenteEncontrada = match[1].replace(/[-\s]/g,'').toUpperCase();
              console.log('[PDF-ACTA] Texto extraído, patente detectada:', patenteEncontrada, '| chars:', text.length);
            } catch (parseErr) {
              // Intentar extraer patente del nombre del archivo como fallback
              const matchName = docName.match(/Acta_([A-Z]{2,4}\d{2,4})_/i);
              if (matchName) patenteEncontrada = matchName[1].toUpperCase();
              console.log('[PDF-ACTA] pdf-parse falló, patente desde nombre:', patenteEncontrada, '|', parseErr.message);
            }

            // Buscar el lead por patente
            if (patenteEncontrada) {
              const ld = await read(F.leads);
              if (!ld[tenant]) ld[tenant] = [];
              const pClean = patenteEncontrada.replace(/\W/g,'').toUpperCase();
              const idx = ld[tenant].findIndex(l => {
                // Busca en patente de retoma (tradeIn.plate), luego patente principal del lead
                const retomaPat = (l.tradeIn?.plate || '').replace(/\W/g,'').toUpperCase();
                const mainPat = (l.plate || l.patente || l.interest || l.vehiculo || '').replace(/\W/g,'').toUpperCase();
                const lp = retomaPat || mainPat;
                return lp && lp.includes(pClean);
              });

              if (idx !== -1) {
                if (!ld[tenant][idx].media) ld[tenant][idx].media = [];
                ld[tenant][idx].media.push({ type: 'document', url: docId, text: `Acta PDF: ${docName}`, ts: Date.now() });
                ld[tenant][idx].notes = ld[tenant][idx].notes || [];
                ld[tenant][idx].notes.push({ text: `📄 Acta de entrega/recepción recibida (${docName})`, ts: Date.now(), user: 'bot' });
                ld[tenant][idx].lastInteraction = new Date().toISOString();
                await tWrite(F.leads, tenant, ld[tenant]);
                await sendWA(from, `✅ Acta recibida para *${patenteEncontrada}* y asociada al lead de *${ld[tenant][idx].name || 'cliente'}*. Queda registrado en el CRM.`);
                console.log('[PDF-ACTA] Acta asociada al lead:', ld[tenant][idx].name, '| patente:', patenteEncontrada);
              } else {
                await sendWA(from, `⚠️ Recibí el acta para patente *${patenteEncontrada}* pero no encontré un lead activo con esa patente. Verifica que el lead exista en FunnelOS.`);
                console.log('[PDF-ACTA] No se encontró lead para patente:', patenteEncontrada);
              }
            } else {
              await sendWA(from, `⚠️ Recibí el PDF pero no pude detectar la patente. Asegúrate de que el archivo se llame *Acta_PATENTE_fecha.pdf* o que el PDF tenga texto seleccionable.`);
            }
          }
        } else {
          // Documento no PDF — ignorar silenciosamente o loguear
          console.log('[PDF-ACTA] Documento recibido no es PDF:', docName, msg.document?.mime_type);
        }
      } catch (docErr) {
        console.error('[PDF-ACTA] Error procesando documento:', docErr.message);
      }
      return; // no continuar flujo principal
    }

    // --- MULTIMEDIA HANDLER V4 ---
    if (msg.type === 'image' || msg.type === 'audio') {
      const contactName = val.contacts?.[0]?.profile?.name || 'WhatsApp Lead';
      const tenant = 'demo_automotora';
      const ld = await read(F.leads);
      if (!ld[tenant]) ld[tenant] = [];
      let idx = ld[tenant].findIndex(l => l.phone && l.phone.replace(/\D/g, '').includes(from.replace(/\D/g, '')));
      // Reingreso tras cierre (ver misma lógica en el handler de texto): un lead 'Cerrado' que vuelve
      // a escribir (aunque sea con una foto/audio) se trata como lead nuevo.
      if (idx !== -1 && ld[tenant][idx].status === 'Cerrado') {
        ld[tenant][idx].notes = (ld[tenant][idx].notes || []).concat({
          content: '♻️ El cliente volvió a escribir después del cierre. Se creó un lead nuevo para este reingreso — revísalo en la pestaña Leads.',
          author: 'Sistema', ts: Date.now()
        });
        idx = -1;
      }
      
      if (idx === -1) {
        const assignedObj = await rrNext(tenant) || {username: 'vendedor1'};
        const n = new Date().toISOString();
        ld[tenant].unshift({id: Date.now(), name: contactName, phone: '+' + from, source: ((() => {
        const txt = (typeof body === 'string' ? body : '').toLowerCase();
        if(!txt) return 'WhatsApp';
        if(txt.includes('mercadolibre') || txt.includes('mlc-')) return 'Mercado Libre';
        if(txt.includes('chileautos')) return 'Chileautos';
        if(txt.includes('yapo')) return 'Yapo';
        if(txt.includes('facebook') || txt.includes('instagram') || txt.includes('fb.me') || txt.includes('vi tu anuncio') || txt.includes('vi este anuncio')) return 'Meta Ads';
        return 'WhatsApp';
    })()), status: 'Nuevo', lastInteraction: n, lastClientTs: n, interest: msg.type === 'image' ? '[Foto Recibida]' : '[Audio Recibido]', assignedTo: assignedObj.username, botActive: true, alertLevel: 'none', intentSignal: 'NONE', unread: true, notes: [], chatHistory: [], media: []});
        idx = 0;
      }

      if (!ld[tenant][idx].media) ld[tenant][idx].media = [];
      
      if (msg.type === 'image') {
        const mediaId = msg.image.id;
        const caption = msg.image.caption || '';
        ld[tenant][idx].media.push({ type: 'image', url: mediaId, text: caption, ts: Date.now() });

        // Contar fotos de retoma acumuladas
        const photoCount = ld[tenant][idx].media.filter(m => m.type === 'image').length;
        const faltan = Math.max(0, 4 - photoCount);

        let photoBody = caption ? `[FOTO RECIBIDA] ${caption}` : `[FOTO RECIBIDA]`;

        ld[tenant][idx].chatHistory = ld[tenant][idx].chatHistory || [];
        ld[tenant][idx].chatHistory.push({ role: 'user', content: `[FOTO RECIBIDA]${caption ? ' — ' + caption : ''}`, ts: Date.now() });

        if (ld[tenant][idx].botActive !== false) {
          const allUsersIMG = await tRead(F.users, tenant);
          const assignedUserIMG = allUsersIMG.find(u => u.username === ld[tenant][idx].assignedTo) || RMG_VENDORS.find(v => v.username === ld[tenant][idx].assignedTo);
          const assignedNameIMG = ld[tenant][idx].botPersona || assignedUserIMG?.name || 'Cata';
          const assignedPhoneIMG = assignedUserIMG?.phone;
          const pImg = await marcela(tenant, ld[tenant][idx].chatHistory.slice(0, -1), photoBody, ld[tenant][idx].notes, assignedNameIMG, ld[tenant][idx].source, ld[tenant][idx].isCompraRmg, assignedPhoneIMG);
          if (pImg.reply && pImg.reply.trim()) {
            ld[tenant][idx].chatHistory.push({ role: 'bot', content: pImg.reply, ts: Date.now() });
            await tWrite(F.leads, tenant, ld[tenant]);
            await sendWA(from, pImg.reply);
            console.log('[WH-MEDIA] Foto procesada por bot. Fotos acumuladas:', photoCount);
          } else {
            await tWrite(F.leads, tenant, ld[tenant]);
          }
        } else {
          await tWrite(F.leads, tenant, ld[tenant]);
        }
        return; // evita doble procesamiento en flujo principal
      }

      if (msg.type === 'audio') {
        try {
          const audioId = msg.audio.id;
          const metaUrlRes = await fetch(`https://graph.facebook.com/v19.0/${audioId}`, { headers: { Authorization: `Bearer ${(process.env.WA_TOKEN || '').trim()}` } });
          const metaUrlData = await metaUrlRes.json();
          
          if (metaUrlData.url) {
            const audioRes = await fetch(metaUrlData.url, { headers: { Authorization: `Bearer ${(process.env.WA_TOKEN || '').trim()}` } });
            const arrayBuffer = await audioRes.arrayBuffer();
            const audioBuffer = Buffer.from(arrayBuffer);
            
            const { Readable } = require('stream');
            const readableStream = Readable.from(audioBuffer);
            readableStream.path = 'audio.ogg';
            
            const transcriptionRes = await openai.audio.transcriptions.create({ file: readableStream, model: 'whisper-1' });
            const transcription = transcriptionRes.text || '[Sin transcripción]';
            
            body = `[AUDIO TRANSCRITO]: "${transcription}". Responde al cliente considerando esto.`;
            ld[tenant][idx].chatHistory.push({ role: 'user', content: `[AUDIO RECIBIDO] 🎤 "${transcription}"`, ts: Date.now() });
          } else {
            throw new Error('URL de audio no encontrada');
          }
        } catch (err) {
          console.error('Error Whisper:', err.message);
          body = '[AUDIO RECIBIDO] El cliente envió una nota de voz, dile que en un momento lo escuchas.';
          ld[tenant][idx].chatHistory.push({ role: 'user', content: `[AUDIO RECIBIDO - Transcripción falló]`, ts: Date.now() });
        }
      }
      
      ld[tenant][idx].lastClientTs=new Date().toISOString();
      ld[tenant][idx].unread=true;ld[tenant][idx].lastClientTs=new Date().toISOString();
      await tWrite(F.leads, tenant, ld[tenant]);
      console.log('[WH-MEDIA] Guardado media para',from);
    }
// --- FIN MULTIMEDIA HANDLER V4 ---
    
    // Si body sigue null pero hay referral (clic desde anuncio), creamos lead igual
    if(!body && adTracing) body='[Contacto desde anuncio]';
    if(!body)return;
    if(isShield(body)){await sendWA(from,SHIELD_R);return;}

    // ── CATA APRENDE: comando de entrenamiento vía WhatsApp ──
    if(from.replace(/\D/g,'').includes('56983302067') && body.toLowerCase().startsWith('cata aprende')) {
      const conocimiento = body.replace(/^cata aprende[,:\s]*/i,'').trim();
      if(conocimiento) {
        const botData = await read(F.bot);
        if(!botData.demo_automotora) botData.demo_automotora = {};
        if(!botData.demo_automotora.knowledge || Array.isArray(botData.demo_automotora.knowledge)) {
          botData.demo_automotora.knowledge = { inventario: [], promociones: [], comportamiento: [] };
        }
        const txt = conocimiento;
        if(/^campaña[,\s]/i.test(txt)) {
          // A) Campaña estructurada
          const sinPrefijo = txt.replace(/^campaña[,\s]*/i,'');
          const segs = sinPrefijo.split(',').map(s => s.trim()).filter(Boolean);
          const nombre = segs[0] || 'Sin nombre';
          let vigencia = 'sin definir';
          const condicionesParts = [];
          const vehiculos = [];
          for(let i = 1; i < segs.length; i++) {
            const seg = segs[i];
            if(/hasta/i.test(seg)) { vigencia = seg.replace(/^.*?hasta\s*/i,'').trim(); continue; }
            const precioM = seg.match(/^([A-Z]{4}\d{2})\s+lista\s+(\S+)\s+ahora\s+(\S+)/i);
            if(precioM) { vehiculos.push({ patente: precioM[1], lista: precioM[2], promo: precioM[3] }); continue; }
            const pats = seg.match(/\b([A-Z]{4}\d{2})\b/g);
            if(pats && !/lista|ahora/i.test(seg)) {
              pats.forEach(p => { if(!vehiculos.find(v => v.patente === p)) vehiculos.push({ patente: p, lista: null, promo: null }); });
              continue;
            }
            condicionesParts.push(seg);
          }
          const entrada = { tipo: 'campaña', nombre, vigencia, condiciones: condicionesParts.join(', '), vehiculos, content: `campaña: ${nombre}`, ts: new Date().toISOString() };
          botData.demo_automotora.knowledge.promociones.push(entrada);
          await write(F.bot, botData);
          await sendWA(from, `✅ Campaña '${nombre}' registrada con ${vehiculos.length} vehículo(s). Vigencia: hasta ${vigencia}.`);
        } else if(/^promo[,\s]/i.test(txt) && !/^promoci/i.test(txt)) {
          // B) Promo general
          const condicion = txt.replace(/^promo[,\s]*/i,'').trim();
          const vigMatch = condicion.match(/hasta\s+([^,]+)/i);
          const vigencia = vigMatch ? vigMatch[1].trim() : 'sin definir';
          const entrada = { tipo: 'general', condicion, vigencia, content: condicion, ts: new Date().toISOString() };
          botData.demo_automotora.knowledge.promociones.push(entrada);
          await write(F.bot, botData);
          await sendWA(from, `✅ Promo general registrada: ${condicion}.`);
        } else if(/\b[A-Z]{4}\d{2}\b/.test(txt)) {
          // C) Nota de inventario con patente
          const patenteMatch = txt.match(/\b([A-Z]{4}\d{2})\b/);
          const patente = patenteMatch[1];
          const nota = txt.replace(patente,'').replace(/^[,:\s]+|[,:\s]+$/g,'').trim();
          const entrada = { patente, nota, content: `${patente}: ${nota}`, ts: new Date().toISOString() };
          botData.demo_automotora.knowledge.inventario.push(entrada);
          await write(F.bot, botData);
          await sendWA(from, `✅ Inventario actualizado: ${patente} → ${nota}`);
        } else {
          // D) Comportamiento
          const entrada = { content: txt, ts: new Date().toISOString() };
          botData.demo_automotora.knowledge.comportamiento.push(entrada);
          await write(F.bot, botData);
          await sendWA(from, '✅ Aprendido (🧠 comportamiento). Ya tengo esa info.');
        }
      } else {
        await sendWA(from, '⚠️ No entendí qué debo aprender. Usa: *cata aprende, [información]*');
      }
      return;
    }

    // ── CATA OLVIDA TODO: borra todo el knowledge ──
    if(from.replace(/\D/g,'').includes('56983302067') && body.toLowerCase().startsWith('cata olvida todo')) {
      const botData = await read(F.bot);
      if(botData.demo_automotora) {
        botData.demo_automotora.knowledge = { inventario: [], promociones: [], comportamiento: [] };
      }
      await write(F.bot, botData);
      await sendWA(from, '🗑️ Listo, borré todo lo que había aprendido.');
      return;
    }

    // ── CATA OLVIDA, [texto]: búsqueda selectiva con confirmación ──
    if(from.replace(/\D/g,'').includes('56983302067') && /^cata olvida,/i.test(body)) {
      const query = body.replace(/^cata olvida,\s*/i,'').trim().toLowerCase();
      const botData = await read(F.bot);
      const kw = botData.demo_automotora?.knowledge;
      const inv   = Array.isArray(kw) ? [] : (kw?.inventario || []);
      const promo = Array.isArray(kw) ? [] : (kw?.promociones || []);
      const comp  = Array.isArray(kw) ? (kw || []) : (kw?.comportamiento || []);
      const matches = [];
      inv.forEach((k,i)   => { if(k.content.toLowerCase().includes(query)) matches.push({ cat:'inventario',    idx:i, content:k.content }); });
      promo.forEach((k,i) => { if(k.content.toLowerCase().includes(query)) matches.push({ cat:'promociones',   idx:i, content:k.content }); });
      comp.forEach((k,i)  => { if(k.content.toLowerCase().includes(query)) matches.push({ cat:'comportamiento',idx:i, content:k.content }); });
      if(!matches.length) {
        await sendWA(from, 'No encontré nada relacionado con eso. Usa *cata qué sabes* para ver todo lo que tengo.');
      } else {
        const lista = matches.map((m,i) => `${i+1}. [${m.cat}] ${m.content.slice(0,80)}${m.content.length>80?'…':''}`).join('\n');
        pendingOlvida.set(from, { matches, ts: Date.now() });
        await sendWA(from, `🔍 Encontré ${matches.length} coincidencia(s):\n${lista}\nResponde con el número que quieres que olvide, o *todos* para eliminar todas, o *cancelar*.`);
      }
      return;
    }

    // ── RESPUESTA A PENDING OLVIDA ──
    if(from.replace(/\D/g,'').includes('56983302067') && pendingOlvida.has(from)) {
      const pending = pendingOlvida.get(from);
      if(Date.now() - pending.ts > 120000) {
        pendingOlvida.delete(from);
      } else {
        const resp = body.trim().toLowerCase();
        if(resp === 'cancelar') {
          pendingOlvida.delete(from);
          await sendWA(from, '👌 No olvidé nada.');
          return;
        }
        const botData = await read(F.bot);
        if(!botData.demo_automotora?.knowledge || Array.isArray(botData.demo_automotora.knowledge)) {
          botData.demo_automotora.knowledge = { inventario: [], promociones: [], comportamiento: [] };
        }
        let toDelete = [];
        if(resp === 'todos') {
          toDelete = pending.matches;
        } else {
          const n = parseInt(resp);
          if(!isNaN(n) && n >= 1 && n <= pending.matches.length) toDelete = [pending.matches[n-1]];
        }
        if(toDelete.length) {
          for(const cat of ['inventario','promociones','comportamiento']) {
            const idxs = toDelete.filter(m => m.cat === cat).map(m => m.idx);
            if(idxs.length) {
              botData.demo_automotora.knowledge[cat] = botData.demo_automotora.knowledge[cat].filter((_,i) => !idxs.includes(i));
            }
          }
          await write(F.bot, botData);
          pendingOlvida.delete(from);
          await sendWA(from, toDelete.length === 1
            ? `🗑️ Olvidé: ${toDelete[0].content.slice(0,80)}`
            : `🗑️ Olvidé ${toDelete.length} entrada(s).`);
          return;
        }
        // número inválido: deja pasar al flujo normal
      }
    }

    // ── CATA QUÉ SABES: lista el knowledge actual por categoría ──
    if(from.replace(/\D/g,'').includes('56983302067') && body.toLowerCase().startsWith('cata qué sabes')) {
      const botData = await read(F.bot);
      const know  = botData.demo_automotora?.knowledge;
      const inv   = Array.isArray(know) ? [] : (know?.inventario || []);
      const promo = Array.isArray(know) ? [] : (know?.promociones || []);
      const comp  = Array.isArray(know) ? (know || []) : (know?.comportamiento || []);
      if(!inv.length && !promo.length && !comp.length) {
        await sendWA(from, 'No tengo conocimiento adicional guardado aún.');
      } else {
        let msg = '📦 INVENTARIO:\n';
        msg += inv.length
          ? inv.map((k,i) => `${i+1}. ${k.patente ? k.patente + ' → ' + k.nota : k.content}`).join('\n')
          : 'Sin entradas';
        msg += '\n\n🏷️ PROMOCIONES:\n';
        msg += promo.length
          ? promo.map((k,i) => {
              if(k.tipo === 'campaña') return `${i+1}. 🎯 Campaña "${k.nombre}" (hasta ${k.vigencia}) - ${(k.vehiculos||[]).length} vehículos`;
              if(k.tipo === 'general') return `${i+1}. 📌 General: ${k.condicion} (hasta ${k.vigencia})`;
              return `${i+1}. ${k.content || JSON.stringify(k)}`;
            }).join('\n')
          : 'Sin entradas';
        msg += '\n\n🧠 COMPORTAMIENTO:\n';
        msg += comp.length
          ? comp.map((k,i) => `${i+1}. ${k.content}`).join('\n')
          : 'Sin entradas';
        await sendWA(from, msg);
      }
      return;
    }
    const contactName=val.contacts?.[0]?.profile?.name||'WhatsApp Lead';const tenant='demo_automotora';
    const ld=await read(F.leads);if(!ld[tenant])ld[tenant]=[];
    let idx=ld[tenant].findIndex(l=>l.phone&&l.phone.replace(/\D/g,'').includes(from.replace(/\D/g,'')));
    // Reingreso tras cierre: un lead que llegó a 'Cerrado' y vuelve a escribir se trata como un lead
    // NUEVO (no se reutiliza el registro cerrado). Se conserva el historial del lead cerrado y se
    // deja trazabilidad de ambos lados vía reingresoDeLeadId.
    let leadCerradoPrevioId = null;
    if (idx !== -1 && ld[tenant][idx].status === 'Cerrado') {
      leadCerradoPrevioId = ld[tenant][idx].id;
      ld[tenant][idx].notes = (ld[tenant][idx].notes || []).concat({
        content: '♻️ El cliente volvió a escribir después del cierre. Se creó un lead nuevo para este reingreso — revísalo en la pestaña Leads.',
        author: 'Sistema', ts: Date.now()
      });
      idx = -1;
    }
    if(idx===-1){
      const assignedObj=await getDefaultAssignee(tenant);const n=new Date().toISOString();

      // ── Formulario Compras RMG (Meta) — prioridad sobre portales ──
      if (esFormularioComprasRMG(body) || nfmFormData) {
        // Preferir el objeto crudo del WhatsApp Flow (si llegó uno) sobre el parser de texto por
        // etiquetas — el Flow no siempre usa las etiquetas "Full Name:", "Marca y Modelo:", etc.,
        // así que el parser de texto solo entra como respaldo cuando no hay nfm_reply.
        const datosNativo = nfmFormData ? extraerDeFormularioNativo(nfmFormData) : null;
        const datosTexto = parseFormularioComprasRMG(body);
        // Combina ambos: toma el dato nativo cuando existe, si no cae al parseado por texto.
        const datos = {
          nombre: (datosNativo && datosNativo.nombre) || datosTexto.nombre,
          marcaModelo: (datosNativo && datosNativo.marcaModelo) || datosTexto.marcaModelo,
          año: (datosNativo && datosNativo.año) || datosTexto.año,
          km: (datosNativo && datosNativo.km) || datosTexto.km,
          precio: (datosNativo && datosNativo.precio) || datosTexto.precio,
          patente: (datosNativo && datosNativo.patente) || datosTexto.patente,
          email: (datosNativo && datosNativo.email) || datosTexto.email,
          telefono: (datosNativo && datosNativo.telefono) || datosTexto.telefono,
        };
        const nombreReal = datos.nombre || contactName;
        const detalleVehiculo = [
          datos.marcaModelo,
          datos.año,
          datos.km ? datos.km + ' km' : '',
          datos.patente ? 'Patente ' + datos.patente : ''
        ].filter(Boolean).join(' · ');
        const comprasObj = await getComprasAssignee(tenant);
        // Si no se pudo mapear ningún campo reconocible pero sí llegó el formulario nativo,
        // vuelca el JSON crudo en la nota para no perder el dato mientras se afina el mapeo de campos.
        const huboCampoReconocido = Object.values(datos).some(v => v);
        const notaFormulario = huboCampoReconocido
          ? `📋 Lead Compras RMG (formulario Meta):\n• Nombre: ${datos.nombre}\n• Vehículo: ${datos.marcaModelo}\n• Año: ${datos.año}\n• KM: ${datos.km}\n• Patente: ${datos.patente}\n• Precio esperado: ${datos.precio}\n• Email: ${datos.email}`
          : `📋 Lead Compras RMG (formulario Meta) — no reconocí los campos automáticamente, datos crudos recibidos:\n${nfmFormData ? JSON.stringify(nfmFormData, null, 2) : body}`;
        // Auto-llenado de "Detalles de Retoma": el formulario de Meta ya trae marca/modelo/año/km/patente
        // (datos), así que en vez de dejar la ficha vacía para carga manual, se pre-llena tradeIn con lo
        // que se pudo reconocer. marcaModelo llega como texto libre (ej. "Toyota Yaris"), así que se
        // separa heurísticamente en marca (primera palabra) y modelo (el resto) — el vendedor puede
        // corregirlo a mano si el split no calzó.
        const _mmParts = (datos.marcaModelo || '').trim().split(/\s+/).filter(Boolean);
        const tradeInAuto = {
          make: _mmParts[0] || '',
          model: _mmParts.slice(1).join(' ') || '',
          year: datos.año || '',
          plate: datos.patente || '',
          km: datos.km || '',
          status: 'Pendiente'
        };
        const nuevoLeadIdComprasRMG = Date.now();
        ld[tenant].unshift({
          id: nuevoLeadIdComprasRMG,
          name: nombreReal,
          phone: '+' + from,
          source: 'Compramos tu Auto',
          isCompraRmg: true,
          status: 'Nuevo',
          interest: detalleVehiculo || 'Vehículo a tasar',
          formData: datos,
          formDataRaw: nfmFormData || null,
          tradeIn: tradeInAuto,
          lastInteraction: n,
          lastClientTs: n,
          createdAt: n,
          ...(leadCerradoPrevioId ? { reingresoDeLeadId: leadCerradoPrevioId } : {}),
          assignedTo: comprasObj.username,
          botActive: true,
          alertLevel: 'none',
          intentSignal: 'NONE',
          unread: true,
          notes: [{
            content: notaFormulario,
            author: 'Sistema',
            ts: Date.now()
          }],
          chatHistory: [],
          adTracing: adTracing
        });
        alertStaff(tenant, comprasObj, '🚗 Nuevo Lead Compras RMG',
          `🚗 NUEVO LEAD COMPRAS RMG asignado a ti: ${nombreReal} — ${detalleVehiculo || 'revisa la ficha, datos crudos en notas'}. Revísalo en pestaña Compras RMG.`);
        await tWrite(F.leads, tenant, ld[tenant]);
        // Precio sugerido: solo para este lead NUEVO, en segundo plano, nunca bloquea ni corre en batch.
        calcularPrecioSugeridoAsync(tenant, nuevoLeadIdComprasRMG, tradeInAuto);
        return;
      }

      // ── Detectar origen portal (Yapo, MercadoLibre, Chileautos WA directo) ──
      let detectedSource = 'WhatsApp';
      let detectedInterest = body.slice(0, 80);
      let portalNote = null;

      const yapoMatch = body.match(/(?:Me interesa el anuncio\s*"([^"]+)"|hola[^.]*(?:yapo|anuncio)[^.]*?([A-Z][A-Z0-9 ]{5,40}))/i);
      const mlMatch   = body.match(/(?:publicaci[oó]n en Mercado Libre[^:\-]*[:\-]?\s*(.{0,60})|MLC-\d+|mercado libre[^.]*?([A-Z][A-Z0-9 ]{5,40}))/i);
      const caMatch   = body.match(/(?:auto en Chileautos[^:\-]*[:\-]?\s*(.{0,60})|chileautos[^.]*?([A-Z][A-Z0-9 ]{5,40}))/i);
      const metaMatchText = body.match(/anuncio en Meta|vi su anuncio|Mundialera/i);
      const hasReferral = (adTracing && adTracing.source_type === 'ad');
      
      if (hasReferral || metaMatchText) {
        detectedSource = 'Meta Ads';
        const titularAd = hasReferral ? (adTracing.headline || '') : '';
        const adId = hasReferral ? (adTracing.ad_id || adTracing.source_id || '') : '';

        const HEADLINES_COMPRA = ['compramos tu auto','vende tu auto','te compramos tu auto','vende tu auto hoy'];
        const esRmgPartsAd = RMG_PARTS_KEYWORDS_RE.test(titularAd) || (typeof body === 'string' && RMG_PARTS_KEYWORDS_RE.test(body));
        const campanaCompraAd = adCompraRmg(adTracing);
        const campanaConectAd = adConectRmg(adTracing);
        if (esRmgPartsAd) {
            detectedSource = 'RMG Parts';
        } else if (campanaCompraAd || HEADLINES_COMPRA.some(h => titularAd.toLowerCase().includes(h))) {
            // nov-2026: se quita el match por palabras sueltas en el body ("tasar", "retoma",
            // "vender mi auto", etc.) — misrouteaba leads de venta normal que mencionaban esas
            // palabras sin venir de un anuncio de compra. Ahora depende solo del anuncio de Meta.
            detectedSource = 'Compra Directa';
        } else if (campanaConectAd || HEADLINES_CONECT.some(h => titularAd.toLowerCase().includes(h))) {
            detectedSource = 'RMG Conect';
        }

        if (detectedSource === 'RMG Conect') {
            detectedInterest = 'Encargo de busqueda';
            portalNote = `Lead desde el anuncio de RMG CONECT (ID: ${adId}) \u2014 ${campanaConectAd || titularAd}. Es un encargo de BUSQUEDA: el cliente no compra del patio, nos pide buscar un auto en el mercado. Cata debe tomar uso, presupuesto y plazo, explicar el 50/50 (50% al contratar, 50% cuando el auto ya es suyo) y derivar a Luisa. Mensaje inicial: "${body.slice(0, 100)}"`;
        } else if (detectedSource === 'RMG Parts') {
            detectedInterest = titularAd || 'Anuncio RMG Parts';
            portalNote = `Lead desde Meta Ads — cuenta publicitaria RMG Parts (lubricantes industriales / Vistony). Anuncio: "${detectedInterest}". Mensaje inicial: "${body.slice(0, 100)}"`;
        } else {

        // dic-2026: la Promo Mundialera termino. Este bloque se disparaba con cualquier
        // titular que contuviera "Peugeot", "TV" o "Transf", reescribia el interes a
        // "Peugeot 3008 Hybrid" y le ordenaba a Cata hablar de ese auto, aunque la lamina
        // clicada fuera otra. Ahora solo actua si el titular nombra la promo explicitamente;
        // en cualquier otro caso manda el titular real de la lamina (referral.headline).
        let isMundialera = /mundialera/i.test(titularAd);
        let autoClicado = '';

        if (isMundialera) {
             detectedInterest = titularAd || 'Promoción Mundialera';
             if (autoClicado) {
                 portalNote = `Lead desde Meta Ads. Hizo clic en la lámina del: ${autoClicado}. INSTRUCCIÓN CRÍTICA IA: NO preguntes qué auto busca. Dile que viste su interés en el ${autoClicado} por la Promo Mundialera, confirma stock y ofrece beneficio. Mensaje del cliente: "${body.slice(0, 100)}"`;
             } else {
                 portalNote = `Lead desde Meta Ads. Promo Mundialera. INSTRUCCIÓN IA: Ofrece los 3 modelos de la promo (3008, Silverado, Landtrek). Mensaje del cliente: "${body.slice(0, 100)}"`;
             }
        } else {
             // El nombre de la campana NO va en interest: esa columna muestra el vehiculo.
             // La campana queda registrada en portalNote y en adTracing.
             detectedInterest = campanaCompraAd ? 'Vehiculo a tasar' : (titularAd || 'Anuncio Meta Ads');
             portalNote = campanaCompraAd
               ? `Lead desde el anuncio de COMPRA de autos (ID: ${adId}) — ${campanaCompraAd}. Cata debe tomar marca/modelo, año, kilometraje y patente, y luego derivar a la compradora. Mensaje inicial: "${body.slice(0, 100)}"`
               : (titularAd
                   ? `Lead desde Meta Ads (ID: ${adId}). Lámina clicada: "${titularAd}". INSTRUCCIÓN IA: saluda, reconoce la campaña y PREGUNTA si ese es el auto que busca — no lo des por hecho, el cliente pudo haber visto otra lámina. Cuando confirme, responde sus dudas de ese auto con datos reales del inventario y cierra diciendo que el ejecutivo lo llama. Mensaje del cliente: "${body.slice(0, 100)}"`
                   : `Lead Meta Ads (ID: ${adId}) — sin titular de lámina. Mensaje inicial: "${body.slice(0, 100)}"`);
        }
        } // fin else (no es RMG Parts)
      } else if (yapoMatch) {
        detectedSource   = 'Yapo';
        detectedInterest = (yapoMatch[1] || yapoMatch[2] || '').trim() || body.slice(0, 80);
        portalNote = `Lead ingresó desde Yapo. Vehículo consultado: ${detectedInterest}`;
      } else if (mlMatch) {
        detectedSource   = 'MercadoLibre';
        detectedInterest = (mlMatch[1] || mlMatch[2] || '').trim() || body.slice(0, 80);
        portalNote = `Lead ingresó desde MercadoLibre. Interés: ${detectedInterest}`;
      } else if (caMatch) {
        detectedSource   = 'Chileautos';
        detectedInterest = (caMatch[1] || caMatch[2] || '').trim() || body.slice(0, 80);
        portalNote = `Lead ingresó desde Chileautos vía WA directo. Interés: ${detectedInterest}`;
      }

      let initNotes = portalNote
        ? [{ content: portalNote, author: 'Sistema', ts: Date.now() }]
        : [];
      if (leadCerradoPrevioId) {
        initNotes = initNotes.concat({ content: '♻️ Reingreso: este lead vuelve a contactar después de un cierre anterior (lead previo #' + leadCerradoPrevioId + ').', author: 'Sistema', ts: Date.now() });
      }

      // nov-2026: RMG Parts se discontinúa como canal — ya no se auto-asigna a 'gerente' (Juan Carlos)
      // ni a nadie en particular. Si llega un lead marcado RMG Parts (ads residuales u otra vía), se
      // asigna igual que cualquier otro lead de Meta Ads (rotativo de vendedores activos), nunca a gerencia.
      const esCompra = detectedSource === 'Compra Directa';
      const esRmgParts = detectedSource === 'RMG Parts';
      const esConect = detectedSource === 'RMG Conect';
      // nov-2026: antes iba hardcodeado al username literal 'comprador', bypaseando la config de
      // asignación de compras. Ahora usa getComprasAssignee() — mismo criterio que el formulario web
      // "Compramos tu Auto" — así respeta a quien esté configurado (hoy: Robert Fuentes / Rfuentes).
      const compraAssigneeObj = esCompra ? await getComprasAssignee(tenant) : null;
      const conectAssigneeObj = esConect ? await getConectAssignee(tenant) : null;
      const assignedFinal = esCompra ? compraAssigneeObj.username : (esConect ? conectAssigneeObj.username : assignedObj.username);

      ld[tenant].unshift({
        id: Date.now(), name: contactName, phone: '+'+from,
        source: detectedSource, status: 'Nuevo',
        lastInteraction: n, lastClientTs: n, createdAt: n,
        ...(leadCerradoPrevioId ? { reingresoDeLeadId: leadCerradoPrevioId } : {}),
        interest: detectedInterest,
        isRmgParts: esRmgParts,
        isConect: esConect,
        assignedTo: assignedFinal, botActive: true,
        alertLevel: 'none', intentSignal: 'NONE', unread: true,
        notes: initNotes, chatHistory: [],
        adTracing: adTracing
      });
      idx = 0;
      const srcTag = detectedSource !== 'WhatsApp' ? ` [${detectedSource}]` : '';
      if (esConect) {
        alertStaff(tenant, conectAssigneeObj, 'Nuevo Lead Conect', `NUEVO ENCARGO RMG CONECT: ${contactName} — "${detectedInterest.slice(0,60)}".`);
      } else       if (esCompra) {
        alertStaff(tenant, compraAssigneeObj, '🛍 Nuevo Lead Compra', `🛍 NUEVO LEAD COMPRA: ${contactName} — "${detectedInterest.slice(0,60)}".`);
      } else {
        alertStaff(tenant, assignedObj, '🔔 Nuevo Lead WA', `🔔 NUEVO LEAD WA${srcTag}: ${contactName} — "${detectedInterest.slice(0,60)}" — atiéndelo ahora.`);
      }
    }
    if(ld[tenant][idx].status==='esperando_respuesta_chileautos'||ld[tenant][idx].status==='esperando_respuesta_general'){
      const prevSrc = ld[tenant][idx].status==='esperando_respuesta_chileautos' ? 'Chileautos' : (ld[tenant][idx].source||'Canal');
      ld[tenant][idx].status='Nuevo';
      ld[tenant][idx].botActive=true;
      ld[tenant][idx].unread=true;
      const _nowActivated=new Date().toISOString();
      ld[tenant][idx].lastClientTs=_nowActivated;
      ld[tenant][idx].lastInteraction=_nowActivated;
      ld[tenant][idx].alertLevel='none';
      ld[tenant][idx].notes=(ld[tenant][idx].notes||[]).concat({content:'✅ Cliente respondió. Activado en embudo desde sala de espera ('+prevSrc+').',author:'Sistema',ts:Date.now()});
      const _au=await tRead(F.users,tenant);
      const _av=_au.find(u=>u.username===ld[tenant][idx].assignedTo)||RMG_VENDORS.find(v=>v.username===ld[tenant][idx].assignedTo);
      alertStaff(tenant, _av, '🔔 Lead respondió', '🔔 '+prevSrc+': '+ld[tenant][idx].name+' respondió! Ya está en tu embudo.');
    }
    
    const mt_yapo = (body || '').match(/(?:Me interesa el anuncio\s*"([^"]+)"|hola[^.]*(?:yapo|anuncio)[^.]*?([A-Z][A-Z0-9 ]{5,40}))/i);
    const mt_ml   = (body || '').match(/(?:publicaci[oó]n en Mercado Libre[^:\-]*[:\-]?\s*(.{0,60})|MLC-\d+|mercado libre[^.]*?([A-Z][A-Z0-9 ]{5,40}))/i);
    const mt_meta = (adTracing && adTracing.source_type === 'ad') || (body || '').match(/anuncio en Meta|vi su anuncio|Mundialera|Promo/i);
    
    let newSource = null;
    let newInterest = null;

    const mt_rmgparts = RMG_PARTS_KEYWORDS_RE.test((adTracing && adTracing.headline) || '') || RMG_PARTS_KEYWORDS_RE.test(body || '');

    if (mt_rmgparts) {
        newSource = 'RMG Parts';
        newInterest = (adTracing && adTracing.headline) ? adTracing.headline : 'Consulta RMG Parts';
    } else if (mt_meta) {
        const _HEADLINES_COMPRA = ['compramos tu auto','vende tu auto','te compramos tu auto','vende tu auto hoy'];
        const _campCompra = adCompraRmg(adTracing);
        const _campConect = adConectRmg(adTracing);
        const _esConectRe = !!_campConect || !!(adTracing && adTracing.headline && HEADLINES_CONECT.some(h => adTracing.headline.toLowerCase().includes(h)));
        newSource = (_campCompra || (adTracing && adTracing.headline && _HEADLINES_COMPRA.some(h => adTracing.headline.toLowerCase().includes(h)))) ? 'Compra Directa' : (_esConectRe ? 'RMG Conect' : 'Meta Ads');
        newInterest = _campCompra ? 'Vehiculo a tasar' : (_esConectRe ? 'Encargo de busqueda' : ((adTracing && adTracing.headline) ? adTracing.headline : 'Anuncio Meta Ads'));
        // dic-2026: se quita la reescritura por marca de la Promo Mundialera, que pisaba
        // el titular real de la lamina en los reingresos. newInterest ya trae adTracing.headline.
    } else if (mt_yapo) {
        newSource = 'Yapo';
        newInterest = (mt_yapo[1] || mt_yapo[2] || 'Anuncio en Yapo').trim();
    } else if (mt_ml) {
        newSource = 'MercadoLibre';
        newInterest = (mt_ml[1] || mt_ml[2] || 'Anuncio en MercadoLibre').trim();
    }

    if (newSource && ld[tenant][idx].source !== newSource) {
        const oldSource = ld[tenant][idx].source || 'Desconocido';
        ld[tenant][idx].source = newSource;
        ld[tenant][idx].interest = newInterest;
        ld[tenant][idx].status = 'Nuevo';
        if (newSource === 'RMG Parts') {
            ld[tenant][idx].isRmgParts = true;
            const _rpPick = await rrNext(tenant);
            if (_rpPick) ld[tenant][idx].assignedTo = _rpPick.username;
        } else if (newSource === 'Compra Directa') {
            // dic-2026: faltaba esta rama. Un lead de venta que reingresaba por el anuncio
            // de compra cambiaba de canal pero se quedaba con el vendedor que lo tenia.
            const _cpPick = await getComprasAssignee(tenant);
            if (_cpPick) ld[tenant][idx].assignedTo = _cpPick.username;
        }
        ld[tenant][idx].history = ld[tenant][idx].history || [];
        ld[tenant][idx].history.push({
            ts: Date.now(),
            content: `♻️ [Reingreso Multicanal] El cliente volvió a contactar. Origen anterior: ${oldSource}. Nuevo origen: ${newSource}. Interés: ${newInterest}`
        });
        ld[tenant][idx].notes = ld[tenant][idx].notes || [];
        ld[tenant][idx].notes.push({
            content: `♻️ Reingreso detectado desde ${newSource}. Interés actualizado a: ${newInterest}`,
            author: 'Sistema',
            ts: Date.now()
        });
        const _au = await tRead(F.users, tenant);
        const _av = _au.find(u => u.username === ld[tenant][idx].assignedTo) || RMG_VENDORS.find(v => v.username === ld[tenant][idx].assignedTo);
        if (_av && _av.phone) {
            alertStaff(tenant, _av, '🔔 Reingreso', `🔔 REINGRESO MULTICANAL: ${ld[tenant][idx].name} volvió a cotizar. Nuevo origen: ${newSource} (${newInterest}). Revisa el CRM.`);
        }
    }
    if(adTracing) ld[tenant][idx].adTracing = adTracing;
    
    ld[tenant][idx].chatHistory=ld[tenant][idx].chatHistory||[];ld[tenant][idx].chatHistory.push({role:'user',content:body,ts:Date.now()});
    ld[tenant][idx].unread=true;ld[tenant][idx].lastClientTs=new Date().toISOString();
    if(ld[tenant][idx].botActive!==false){
      if(body.trim().toLowerCase()==='/reset'){ld[tenant].splice(idx,1);await tWrite(F.leads,tenant,ld[tenant]);console.log('[RESET] Lead eliminado para',from,'— listo para nuevo ingreso');return;}

      // ── DEBOUNCE 5s ──
      if(msg?.id && processedMsgIds.has(msg.id)){console.log('[WH-DUP] Duplicado ignorado:',msg.id);return;}
      if(msg?.id){processedMsgIds.add(msg.id);setTimeout(()=>processedMsgIds.delete(msg.id),60000);}
      // dic-2026 FIX DUPLICADOS: el callback borraba la llave al ENTRAR y recien despues
      // esperaba a OpenAI (3-6s). Un segundo evento en esa ventana no encontraba nada que
      // cancelar y abria un timer nuevo -> Cata respondia dos veces (leads 1797020341272 y
      // 1797190162467). Ahora la llave se libera al TERMINAR: lock enVuelo mientras piensa,
      // y lo que llegue durante el vuelo se atiende UNA sola vez al final via pendiente.
      const acc = botDebounce.get(from) || { messages: [] };
      if (acc.enVuelo) {
        acc.pendiente = true;
        botDebounce.set(from, acc);
        console.log('[WH-ENVUELO] Mensaje encolado, Cata ya esta respondiendo a', from);
        ld[tenant][idx].lastInteraction=new Date().toISOString();ld[tenant][idx].alertLevel=calcAlert(ld[tenant][idx]);
        await write(F.leads,ld); return;
      }
      if (acc.timer) clearTimeout(acc.timer);
      const correrCata = async () => {
        acc.enVuelo = true;
        try {
          const _tok=(process.env.WA_TOKEN||'').trim(), _pid=(process.env.WA_PHONE_ID||'').trim();
          if(_tok&&_pid) fetch(`https://graph.facebook.com/v19.0/${_pid}/messages`,{method:'POST',headers:{Authorization:'Bearer '+_tok,'Content-Type':'application/json'},body:JSON.stringify({messaging_product:'whatsapp',status:'read',message_id:msg.id})}).catch(()=>{});
          const ldF=await read(F.leads); if(!ldF[tenant]) return;
          const idxF=ldF[tenant].findIndex(l=>l.phone&&l.phone.replace(/\D/g,'').includes(from.replace(/\D/g,'')));
          if(idxF===-1) return;
          const allUsersWH=await tRead(F.users,tenant);
          const assignedUserWH=allUsersWH.find(u=>u.username===ldF[tenant][idxF].assignedTo)||RMG_VENDORS.find(v=>v.username===ldF[tenant][idxF].assignedTo);
          const assignedNameWH=ldF[tenant][idxF].botPersona||assignedUserWH?.name||'Cata';
          const assignedPhoneWH=assignedUserWH?.phone;
          const fullHistory = ldF[tenant][idxF].chatHistory;
          const lastUserMsg = fullHistory.filter(m=>m.role==='user').slice(-1)[0]?.content || body;
          const p=await marcela(tenant,fullHistory.slice(0,-1),lastUserMsg,ldF[tenant][idxF].notes,assignedNameWH,ldF[tenant][idxF].source,ldF[tenant][idxF].isCompraRmg,assignedPhoneWH);
          applySignal(ldF[tenant][idxF],p);
          // dic-2026: handoff a la compradora. Cata cierra la toma de datos con la marca [[PILAR]];
          // se limpia del texto que ve el cliente y el bot queda silenciado para ese lead.
          let _handoffPilar = false;
          if (p && typeof p.reply === 'string' && p.reply.indexOf('[[PILAR]]') !== -1) {
            _handoffPilar = true;
            p.reply = p.reply.split('[[PILAR]]').join('').replace(/\n{3,}/g, '\n\n').trim();
          }
          // dic-2026: espejo del handoff de compras para RMG Conect. Cata cierra el encargo con
          // la marca [[LUISA]]; se limpia del texto y el bot queda silenciado para ese lead.
          let _handoffLuisa = false;
          if (p && typeof p.reply === 'string' && p.reply.indexOf('[[LUISA]]') !== -1) {
            _handoffLuisa = true;
            p.reply = p.reply.split('[[LUISA]]').join('').replace(/\n{3,}/g, '\n\n').trim();
          }
          if(p.schedule_detected&&p.schedule_text){ldF[tenant][idxF].notes=(ldF[tenant][idxF].notes||[]);ldF[tenant][idxF].notes.push({content:'🚨 CITA AGENDADA POR IA: '+p.schedule_text,author:'Sistema',ts:Date.now()});ldF[tenant][idxF].intentSignal='BLUE';ldF[tenant][idxF].nextAction={text:'📞 Llamar al cliente: '+p.schedule_text,date:new Date(Date.now()+60000).toISOString(),createdAt:new Date().toISOString(),delegateToIA:false,iaCompleted:false};}
          let _isEnd=false;
          if(!p.reply||p.reply.trim()===''){ldF[tenant][idxF].notes=(ldF[tenant][idxF].notes||[]);ldF[tenant][idxF].notes.push({content:'🤫 IA detectó fin de conversación.',author:'Sistema',ts:Date.now()});_isEnd=true;}
          else{ldF[tenant][idxF].chatHistory.push({role:'bot',content:p.reply,ts:Date.now()});if(p.reply.indexOf('rmgautos.cl')!==-1&&!(ldF[tenant][idxF].nextAction&&!ldF[tenant][idxF].nextAction.iaCompleted)){ldF[tenant][idxF].nextAction={text:'¿Pudiste ver la ficha en el enlace? Fíjate en los detalles del equipamiento 👀 ¿Qué te pareció?',date:new Date(Date.now()+3*60000).toISOString(),createdAt:new Date().toISOString(),delegateToIA:true,iaCompleted:false};}}
          if(esKeywordCalif(body)&&!ldF[tenant][idxF].keywordAlertSent){ldF[tenant][idxF].keywordAlertSent=true;ldF[tenant][idxF].intentSignal='BLUE';ldF[tenant][idxF].notes=(ldF[tenant][idxF].notes||[]);try{const hSW=ldF[tenant][idxF].chatHistory.slice(-10).map(m=>(m.role==='user'?'Cliente':'Asesor')+': '+m.content).join('\n');const rCW=await openai.chat.completions.create({model:'gpt-4o-mini',temperature:0.4,max_tokens:200,messages:[{role:'system',content:'Briefing 3 líneas: (1) nombre y auto. (2) lo que dijo. (3) acción para el vendedor.'},{role:'user',content:'NOMBRE: '+ldF[tenant][idxF].name+'\nHISTORIAL:\n'+hSW}]});const rIAWH=(rCW.choices?.[0]?.message?.content||'').trim()||'Interés detectado.';ldF[tenant][idxF].ai_summary=rIAWH;alertStaff(tenant,assignedUserWH,'✅ Lead Asignado','✅ Lead: '+ldF[tenant][idxF].name+'. Resumen: '+rIAWH+' — Entra al CRM.');}catch(eW){ldF[tenant][idxF].notes.push({content:'🧠 IA falló: '+eW.message,author:'Sistema',ts:Date.now()});alertStaff(tenant,assignedUserWH,'✅ Lead Asignado','✅ Lead: '+ldF[tenant][idxF].name+'. Revisa bitácora.');}}
          if(!_isEnd) await sendWA(from,p.reply);
          if (_handoffPilar) {
            ldF[tenant][idxF].botActive = false;
            ldF[tenant][idxF].unread = true;
            ldF[tenant][idxF].intentSignal = 'BLUE';
            ldF[tenant][idxF].notes = (ldF[tenant][idxF].notes || []);
            ldF[tenant][idxF].notes.push({content:'\ud83e\udd1d Cata tomo los datos del vehiculo. Bot silenciado: el lead espera a la compradora.',author:'IA \u00b7 Cata',ts:Date.now()});
            try {
              const _cmp = await getComprasAssignee(tenant);
              alertStaff(tenant,_cmp,'\ud83d\udecd Lead listo para tasar','\ud83d\udecd '+ldF[tenant][idxF].name+' entrego los datos de su auto. Contactalo ahora.');
            } catch(_) {}
          }
          if (_handoffLuisa) {
            ldF[tenant][idxF].botActive = false;
            ldF[tenant][idxF].unread = true;
            ldF[tenant][idxF].intentSignal = 'BLUE';
            ldF[tenant][idxF].notes = (ldF[tenant][idxF].notes || []);
            ldF[tenant][idxF].notes.push({content:'\ud83e\udd1d Cata tomo el encargo de busqueda. Bot silenciado: el lead espera a Luisa.',author:'IA \u00b7 Cata',ts:Date.now()});
            try {
              const _cnt = await getConectAssignee(tenant);
              alertStaff(tenant,_cnt,'\ud83d\udd0e Encargo Conect listo','\ud83d\udd0e '+ldF[tenant][idxF].name+' entrego uso, presupuesto y plazo. Contactalo ahora.');
            } catch(_) {}
          }
          ldF[tenant][idxF].lastInteraction=new Date().toISOString();ldF[tenant][idxF].alertLevel=calcAlert(ldF[tenant][idxF]);
          // dic-2026: si es lead de compra, rescatar los datos del vehiculo que el cliente
          // le dio a Cata y dejarlos en la ficha. Solo campos vacios.
          try {
            const _lc = ldF[tenant][idxF];
            if (esLeadCompra(_lc)) {
              const _d = extraerDatosVehiculo(_lc.chatHistory);
              if (Object.keys(_d).length) {
                _lc.tradeIn = _lc.tradeIn || { status: 'Pendiente' };
                // dic-2026: se anota cual campo llena la IA para poder registrarlo en la bitacora.
                const _camposIA = [];
                ['make','model','year','km','plate'].forEach(k=>{
                  if(_d[k] && !_lc.tradeIn[k]) { _lc.tradeIn[k] = _d[k]; _camposIA.push(k); }
                });
                const _ti = _lc.tradeIn;
                const _resumen = [ [_ti.make,_ti.model].filter(Boolean).join(' '), _ti.year,
                                   _ti.km ? _ti.km + ' km' : '', _ti.plate ? 'Patente ' + _ti.plate : '' ]
                                 .filter(Boolean).join(' \u00b7 ');
                if (_resumen && (!_lc.interest || _lc.interest === 'Vehiculo a tasar' || _lc.interest === 'Veh\u00edculo a tasar')) {
                  _lc.interest = _resumen;
                }
                // dic-2026: traza en la bitacora. Sin esto la IA escribe en la ficha de retoma
                // y en el historial no queda quien lo hizo ni con que datos.
                if (_camposIA.length) {
                  const _ETIQ = { make:'marca', model:'modelo', year:'a\u00f1o', km:'km', plate:'patente' };
                  const _detalle = _camposIA.map(function(k){ return _ETIQ[k] + ' ' + _lc.tradeIn[k]; }).join(' \u00b7 ');
                  _lc.notes = Array.isArray(_lc.notes) ? _lc.notes : [];
                  _lc.notes.push({
                    content: 'Datos capturados en el chat: ' + _detalle + '. Escritos en la ficha de retoma.',
                    author: 'IA \u00b7 Cata',
                    ts: Date.now()
                  });
                }
              }
            }
          } catch(eEx) { console.error('[extraerDatosVehiculo]', eEx.message); }
          // RACE-FIX dic-2026: ldF se leyo antes de marcela(), OpenAI y sendWA — segundos atras.
          // Escribirlo entero pisaria los cambios de cualquier otra conversacion atendida en paralelo.
          // Se relee el archivo y se vuelca unicamente el lead de esta conversacion.
          {
            const _fr=await read(F.leads);
            if(!_fr[tenant]) _fr[tenant]=[];
            const _leadAct=ldF[tenant][idxF];
            const _k=_fr[tenant].findIndex(l=>l.id===_leadAct.id);
            if(_k!==-1) _fr[tenant][_k]=_leadAct; else _fr[tenant].unshift(_leadAct);
            await write(F.leads,_fr);
            try{await notifyTenantPush(tenant,_fr[tenant]||[],_leadAct);}catch(_){}
          }
        }catch(eDeb){console.error('[DEBOUNCE-ERR]',eDeb.message);}
        finally{
          acc.enVuelo = false;
          if(acc.pendiente){ acc.pendiente = false; acc.timer = setTimeout(correrCata, 1500); botDebounce.set(from, acc); }
          else botDebounce.delete(from);
        }
      };
      acc.timer = setTimeout(correrCata, 5000);
      botDebounce.set(from,acc);
      ld[tenant][idx].lastInteraction=new Date().toISOString();ld[tenant][idx].alertLevel=calcAlert(ld[tenant][idx]);
      await write(F.leads,ld); return;
    }
    // Bot pausado — solo guardar
    ld[tenant][idx].lastInteraction=new Date().toISOString();ld[tenant][idx].alertLevel=calcAlert(ld[tenant][idx]);
    await write(F.leads,ld);try{await notifyTenantPush(tenant,ld[tenant]||[],ld[tenant][idx]);}catch(_){}
  }catch(e){console.error('Webhook:',e);}
});

// ── NUEVO: endpoint para actualizar inventario desde el navegador ──
app.post('/api/inventory/push', async (req, res) => {
  // nov-2026: desactivado. El inventario viene solo del ERP; este endpoint no tenía login y su clave estaba en el código.
  return res.status(410).json({ error: 'desactivado: el inventario se lee del ERP' });
  if(req.headers['x-push-key'] !== (process.env.PUSH_KEY||'rmg2025push')) return res.status(401).json({error:'key invalida'});
  try {
    const items = req.body;
    if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'Array vacio' });
    const pSign = String.fromCharCode(36);
    const dataStr = items.map(i =>
      '- ' + i.model + (i.year ? ' ' + i.year : '') + (i.km ? ' | ' + i.km : '') +
      ' | ' + pSign + (i.price ? parseInt(i.price).toLocaleString('es-CL') : 'consultar') +
      (i.link ? ' | ' + i.link : '')
    ).join('\n');
    scrapeCache = { ts: Date.now(), data: dataStr, items };
    // req.tenant es undefined porque este endpoint no usa auth() — forzar demo_automotora
    const pushTenant = req.tenant || 'demo_automotora';
    await tWrite(F.inventory, pushTenant, items);
    console.log('[INV-PUSH] ' + items.length + ' autos actualizados en tenant: ' + pushTenant);
    res.json({ ok: true, count: items.length });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/inventory/scraper',auth('admin','vendedor','supervisor','tasador'),async(req,res)=>{
  let dbInv = await tRead(F.inventory,req.tenant);
  if(!Array.isArray(dbInv)) dbInv = [];
  const webItems = (scrapeCache.items && scrapeCache.items.length) ? scrapeCache.items : [];
  const finalInv = webItems.length > 0 ? webItems : dbInv;
  if (webItems.length > 0) {
    try { await tWrite(F.inventory, req.tenant, webItems); } catch(e) { console.error('[INV-SYNC]', e.message); }
  }
  res.json({ts:scrapeCache.ts, raw:scrapeCache.data||'', structured: finalInv});
});
setInterval(async()=>{
  for(const t of TENANTS){
    try{
      const leads=await tRead(F.leads,t);let changed=false;
      for(const lead of leads){
        if(FINAL_ST.has(lead.status))continue;
        const na=lead.nextAction;
                continue; // IA PROACTIVA ELIMINADA DE RAIZ
        if(!na||!na.date||!na.text||na.iaCompleted===true)continue;
        if(new Date(na.date)>new Date())continue;
        try{
          const histSnip=(lead.chatHistory||[]).slice(-10).map(m=>(m.role==='user'?'Cliente':m.role==='agent'?'Vendedor':'IA')+': '+m.content).join('\n');
          const comp=await openai.chat.completions.create({model:'gpt-4o-mini',temperature:0.6,max_tokens:160,messages:[{role:'user',content:'Eres Cata, asesora de RMG Autos. Redacta mensaje breve de seguimiento en español chileno (max 2 oraciones). Instrucción: "'+na.text+'". Historial:\n'+histSnip+'\n\nREGLA CRÍTICA: TIENES ESTRICTAMENTE PROHIBIDO INVENTAR PRECIOS, TASAR VEHÍCULOS O NEGOCIAR VALORES DE RETOMA. Jamás des una oferta de dinero por un auto en parte de pago. Limítate al seguimiento sin involucrar montos.'}]});
          const iaMsg=(comp.choices?.[0]?.message?.content||'').trim();
          if(!iaMsg)continue;
          const phone=(lead.phone||'').replace(/\D/g,'');
          if(phone)await sendWA(phone,iaMsg).catch(()=>{});
          lead.chatHistory=lead.chatHistory||[];
          lead.chatHistory.push({role:'ia_proactiva',content:iaMsg,ts:Date.now(),agentName:'IA Proactiva'});
          na.iaCompleted=true;na.iaCompletedAt=new Date().toISOString();
          lead.lastInteraction=new Date().toISOString();changed=true;
          console.log('[IA-Proactiva] Enviado a '+lead.name);
        }catch(eP){console.error('[IA-Proactiva]',lead.name,eP.message);}
      }
      if(changed)await tWrite(F.leads,t,leads);
    }catch(eT){console.error('[IA-Proactiva-cron]',eT.message);}
  }
},60000);

// ════════════════════════════════════════════════════════════════════════════
// CRON Sprint 3 — Alertas SLA Riesgo (20m) + Retargeting Post-Link (2m)
// Corre cada 30 segundos. Cada lead lleva flags para evitar repeticion.
// ════════════════════════════════════════════════════════════════════════════
setInterval(async () => {
  for (const t of TENANTS) {
    try {
      const leads = await tRead(F.leads, t);
      const users = await tRead(F.users, t);
      let changed = false;

      for (const lead of leads) {
        if (FINAL_ST.has(lead.status)) continue;

        /* SLA CONGELADO — modelo cambió a asignador único con reasignación manual
        // ─── TAREA 1: Alerta SLA riesgo a los 20 min sin atencion ──────────
        if (enHorarioHabil()) {
          if (lead.status === 'Nuevo' && !lead.reassigned && !lead.riskAlertSent) {
            const ref = lead.lastClientTs || lead.lastInteraction;
            if (ref) {
              const minsSinAtencion = businessMinutesBetween(ref, new Date());
              if (minsSinAtencion >= 20 && minsSinAtencion < 30) {
                const assigned = users.find(u => u.username === lead.assignedTo)
                              || RMG_VENDORS.find(v => v.username === lead.assignedTo);
                if (assigned && assigned.phone) {
                  const msg = '🚨 ALERTA: El lead [' + lead.name + '] lleva 20 min sin atención. '
                            + 'Te quedan 10 min antes de que el sistema lo reasigne.';
                  sendWA(assigned.phone, msg).catch(() => {});
                  console.log('[SLA-Risk] Alerta 20m enviada a', assigned.username, 'por lead', lead.name);
                }
                lead.riskAlertSent = true;
                changed = true;
              }
            }
          }
        }
        */

        /* ─── TAREA 2: ANULADA ─── 
 Choque de trenes resuelto. IA Proactiva maneja el retargeting ahora. 
*/
      }

      if (changed) await tWrite(F.leads, t, leads);
    } catch (e) {
      console.error('[Sprint3-Cron]', t, e.message);
    }
  }
}, 30000);


app.post('/api/leads/bulk-delete',auth('admin'),async(req,res)=>{const ids=req.body.ids||[];if(!ids.length)return res.status(400).json({error:'vacio'});let leads=await tRead(F.leads,req.tenant);const before=leads.length;leads=leads.filter(l=>!ids.includes(l.id));await tWrite(F.leads,req.tenant,leads);res.json({ok:true,deleted:before-leads.length});});

app.delete('/api/leads/wipe',auth('admin'),async(req,res)=>{
  const leads=await read(F.leads);
  const tenant=req.tenant||'demo_automotora';
  const prev=(leads[tenant]||[]).length;
  leads[tenant]=[];
  if(req.query.all==='true'){
    for(const t of TENANTS){leads[t]=[];}
  }
  await write(F.leads,leads);
  console.log('[WIPE] Leads eliminados:',prev,'tenant:',tenant);
  res.json({ok:true,deleted:prev,tenant});
});


app.put('/api/config/password',auth('admin'),async(req,res)=>{
  const{newPassword}=req.body||{};
  if(!newPassword||newPassword.length<3)return res.status(400).json({error:'Clave muy corta'});
  const users=await tRead(F.users,req.tenant);
  users.forEach(u=>{u.password=newPassword;});
  await tWrite(F.users,req.tenant,users);
  console.log('[CONFIG] Clave actualizada para tenant:',req.tenant);
  res.json({ok:true,updated:users.length});
});

app.get('/api/config/routing',auth('admin'),async(req,res)=>{
  try{
    const cfg=await readConfigWithRouting(req.tenant);
    res.json(cfg[req.tenant].leadRouting||{defaultAssignee:null,comprasAssignees:[]});
  }catch(e){res.status(500).json({error:e.message});}
});
app.put('/api/config/routing',auth('admin'),async(req,res)=>{
  try{
    const{defaultAssignee,comprasAssignees}=req.body||{};
    const cfg=await readConfigWithRouting(req.tenant);
    cfg[req.tenant].leadRouting={defaultAssignee:defaultAssignee||null,comprasAssignees:Array.isArray(comprasAssignees)?comprasAssignees:[]};
    await write(F.config,cfg);
    res.json({ok:true});
  }catch(e){res.status(500).json({error:e.message});}
});

// ── INSPECCIONES DE VEHÍCULOS ────────────────────────────────────────────
// Insertar ANTES de: app.use(express.static(path.join(__dirname,'public')));
// ─────────────────────────────────────────────────────────────────────────

const inspDir = path.join(__dirname,'public','uploads','inspecciones');
if(!fsSync.existsSync(inspDir)) fsSync.mkdirSync(inspDir,{recursive:true});
const uploadInsp = multer({
  dest: inspDir,
  limits:{fileSize:10*1024*1024},
  fileFilter:(_req,file,cb)=>{ if(/^image\//i.test(file.mimetype))cb(null,true); else cb(new Error('Solo imágenes')); }
});
F.inspecciones = path.join(DATA,'inspecciones.json');

// GET /api/inspecciones  — lista todas para el tenant (filtro ?patente=XX opcional)
app.get('/api/inspecciones',auth('admin','vendedor','tasador','supervisor'),async(req,res)=>{
  try{
    const all=await tRead(F.inspecciones,req.tenant,{});
    let list=Object.values(all);
    if(req.query.patente){
      const p=req.query.patente.toUpperCase().replace(/\s/g,'');
      list=list.filter(r=>r.patente===p);
    }
    res.json(list);
  }catch(e){res.status(500).json({error:e.message});}
});

// GET /api/inspecciones/:patente  — ficha completa de un vehículo
app.get('/api/inspecciones/:patente',auth('admin','vendedor','tasador','supervisor'),async(req,res)=>{
  try{
    const pat=req.params.patente.toUpperCase().replace(/\s/g,'');
    const all=await tRead(F.inspecciones,req.tenant,{});
    const rec=all[pat];
    if(!rec)return res.status(404).json({error:'No encontrado',patente:pat});
    res.json(rec);
  }catch(e){res.status(500).json({error:e.message});}
});

// PUT /api/inspecciones/:patente  — crear o actualizar INGRESO o SALIDA
app.put('/api/inspecciones/:patente',auth('admin','vendedor','tasador','supervisor'),async(req,res)=>{
  try{
    const pat=req.params.patente.toUpperCase().replace(/\s/g,'');
    const{modo,...campos}=req.body||{};
    if(!modo||!['ingreso','salida'].includes(modo))return res.status(400).json({error:'modo debe ser ingreso o salida'});
    const all=await tRead(F.inspecciones,req.tenant,{});
    if(!all[pat])all[pat]={patente:pat,creadoEn:new Date().toISOString(),creadoPor:req.user};
    all[pat][modo]={...campos,guardadoEn:new Date().toISOString(),guardadoPor:req.user};
    all[pat].updatedAt=new Date().toISOString();
    await tWrite(F.inspecciones,req.tenant,all);
    // ── Nota automática en el lead que tenga esta patente en tradeIn ──
    try{
      const leads=await tRead(F.leads,req.tenant,[]);
      const lIdx=leads.findIndex(l=>l.tradeIn&&(l.tradeIn.plate||'').toUpperCase().replace(/\s/g,'')=== pat);
      if(lIdx!==-1){
        const modoLabel=modo==='ingreso'?'INGRESO':'SALIDA';
        const autor=req.user.name||req.user.username||'Sistema';
        leads[lIdx].notes=Array.isArray(leads[lIdx].notes)?leads[lIdx].notes:[];
        // evitar duplicado en misma hora
        const ya=leads[lIdx].notes.some(n=>n.content&&n.content.includes('Inspección '+modoLabel)&&n.content.includes(pat)&&(Date.now()-n.ts)<60000);
        if(!ya) leads[lIdx].notes.push({content:`🚗 Inspección ${modoLabel} registrada para patente ${pat} por ${autor}`,author:'Sistema',ts:Date.now()});
        await tWrite(F.leads,req.tenant,leads);
      }
    }catch(eN){console.warn('[insp nota lead]',eN.message);}
    res.json({ok:true,record:all[pat]});
  }catch(e){res.status(500).json({error:e.message});}
});

// GET /api/inspecciones/by-plate/:patente — devuelve si existe inspección (para badge en modal lead)
app.get('/api/inspecciones/by-plate/:patente',auth('admin','vendedor','tasador','supervisor'),async(req,res)=>{
  try{
    const pat=req.params.patente.toUpperCase().replace(/\s/g,'');
    const all=await tRead(F.inspecciones,req.tenant,{});
    const rec=all[pat]||null;
    res.json({exists:!!rec,hasIngreso:!!(rec&&rec.ingreso),hasSalida:!!(rec&&rec.salida),record:rec});
  }catch(e){res.status(500).json({error:e.message});}
});

// POST /api/inspecciones/upload  — sube foto(s), devuelve URL(s)
app.post('/api/inspecciones/upload',auth('admin','vendedor','tasador','supervisor'),uploadInsp.array('fotos',10),async(req,res)=>{
  try{
    const urls=(req.files||[]).map(f=>{
      const ext=(f.originalname||'img').split('.').pop().toLowerCase()||'jpg';
      const newName=f.filename+'.'+ext;
      fsSync.renameSync(f.path,path.join(inspDir,newName));
      return '/uploads/inspecciones/'+newName;
    });
    res.json({ok:true,urls});
  }catch(e){res.status(500).json({error:e.message});}
});
// ── fin INSPECCIONES ──────────────────────────────────────────────────────



// ===========================================================================
// AGENDA DE VISITAS -- monitor de sala estilo aeropuerto (nov-2026)
// La cita vive en su propio campo l.cita y NO usa l.status para el estado del
// dia: status sigue manejando pipeline/SLA. Guardar una cita si fuerza
// status='Agendado'. Cada cambio deja nota author:'Sistema' en la bitacora.
// ===========================================================================
const CITA_ESTADOS=new Set(['agendada','confirmada','llego','proceso','cerrada','falla','reagendada']);
const CITA_LABEL={agendada:'Agendada',confirmada:'Confirmada',llego:'Llego a sucursal',proceso:'En negociacion',cerrada:'Venta cerrada',falla:'No asistio',reagendada:'Reagendada'};
const CITA_ST_ABIERTOS=new Set(['Nuevo','En Proceso','Contactado','Calificado','Seguimiento','Agendado']);
function esLeadCompra(l){return l.isCompraRmg===true||l.source==='Compramos tu Auto'||l.source==='Compra Directa';}
// dic-2026: los encargos de RMG Conect son un submundo propio. Igual que los de compra,
// no entran al rotativo de ventas: su duena es Luisa (Lzapata), que esta en NO_ROTAR.
function esLeadConect(l){return l.isConect===true||l.source==='RMG Conect';}
// dic-2026: Consignacion es un submundo DENTRO de Compras RMG: mismo pipe de estados,
// dueña unica Luisa (Lzapata). No entra al rotativo ni al SLA de 30 min.
const CONSIGNACION_ASSIGNEE='Lzapata';
function esLeadConsignacion(l){return l.isConsignacion===true||l.source==='Consignación';}
// Dia calendario de Santiago (no del proceso, que en Render corre en UTC).
function santiagoDiaStr(offsetDias){
  const d=new Date(Date.now()+(offsetDias||0)*86400000);
  try{return new Intl.DateTimeFormat('en-CA',{timeZone:TZ_NEGOCIO,year:'numeric',month:'2-digit',day:'2-digit'}).format(d);}
  catch(e){return new Date(d.getTime()-180*60000).toISOString().slice(0,10);}
}
function citaFechaOk(s){return /^\d{4}-\d{2}-\d{2}$/.test(String(s||''));}
function citaHoraOk(s){return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s||''));}
function citaFechaCorta(f,h){try{const p=String(f).split('-');return p[2]+'/'+p[1]+' '+h;}catch(e){return f+' '+h;}}

// --- POST /api/leads/:id/cita ---------------------------------------------
// Dos usos: (a) agendar/reagendar -> body {fecha,hora,patente,vehiculo,link}
//           (b) cambiar estado del dia -> body {estado,motivo}
app.post('/api/leads/:id/cita',auth(),async(req,res)=>{
  const leads=await tRead(F.leads,req.tenant);
  const idx=leads.findIndex(x=>x.id==req.params.id);
  if(idx===-1)return res.status(404).json({error:'No encontrado'});
  const l=leads[idx];
  if(req.user.role==='vendedor'&&l.assignedTo!==req.user.username)return res.status(403).json({error:'Sin permisos'});
  if(req.user.role==='tasador'&&!esLeadCompra(l)&&l.assignedTo!==req.user.username)return res.status(403).json({error:'Sin permisos'});

  const b=req.body||{};
  const quien=req.user.name||req.user.username;
  const estado=String(b.estado||'agendada');
  if(!CITA_ESTADOS.has(estado))return res.status(400).json({error:'Estado de cita invalido'});
  l.notes=Array.isArray(l.notes)?l.notes:[];
  l.citasPrevias=Array.isArray(l.citasPrevias)?l.citasPrevias:[];
  const prev=l.cita||null;
  const nota=(txt)=>l.notes.push({content:txt,author:'Sistema',ts:Date.now()});

  // Borrar la cita vigente (limpieza / error de carga). No toca el status.
  if(b.borrar===true){
    if(!prev)return res.json(l);
    l.citasPrevias.push(Object.assign({},prev,{estado:'anulada',cerradaAt:new Date().toISOString()}));
    l.cita=null;
    nota('[CITA ANULADA] Se elimino la visita del '+citaFechaCorta(prev.fecha,prev.hora)+'. Por: '+quien);
    await tWrite(F.leads,req.tenant,leads);
    return res.json(l);
  }

  if(b.fecha!==undefined||b.hora!==undefined){
    // ---- (a) agendar o reagendar -----------------------------------------
    if(!citaFechaOk(b.fecha))return res.status(400).json({error:'Fecha invalida (YYYY-MM-DD)'});
    if(!citaHoraOk(b.hora))return res.status(400).json({error:'Hora invalida (HH:MM)'});
    const esReagenda=!!(prev&&(prev.fecha!==b.fecha||prev.hora!==b.hora));
    if(esReagenda){
      l.citasPrevias.push(Object.assign({},prev,{estado:prev.estado==='agendada'||prev.estado==='confirmada'?'reagendada':prev.estado,cerradaAt:new Date().toISOString()}));
    }
    l.cita={
      fecha:String(b.fecha),hora:String(b.hora),
      patente:String(b.patente||'').toUpperCase().trim(),
      vehiculo:String(b.vehiculo||'').trim(),
      link:String(b.link||'').trim(),
      estado:CITA_ESTADOS.has(String(b.estado||''))&&b.estado!=='agendada'?String(b.estado):'agendada',
      por:quien,creadaAt:(prev&&prev.creadaAt)||new Date().toISOString(),updatedAt:new Date().toISOString()
    };
    const detalle=(l.cita.vehiculo||'Vehiculo por definir')+(l.cita.patente?' ('+l.cita.patente+')':'');
    nota((esReagenda?'[REAGENDADA] Visita movida a ':'[AGENDADA] Visita ')+citaFechaCorta(l.cita.fecha,l.cita.hora)+' - '+detalle+'. Por: '+quien);
    if(CITA_ST_ABIERTOS.has(l.status))l.status='Agendado';
  }else{
    // ---- (b) cambio de estado del dia ------------------------------------
    if(!prev)return res.status(400).json({error:'Este lead no tiene una visita agendada'});
    if((estado==='falla'||estado==='reagendada')&&!String(b.motivo||'').trim())
      return res.status(400).json({error:'Debes indicar el motivo'});
    if(estado==='falla'||estado==='reagendada'){
      l.citasPrevias.push(Object.assign({},prev,{estado:estado,motivo:String(b.motivo).trim(),cerradaAt:new Date().toISOString()}));
      l.cita=null;
      if(CITA_ST_ABIERTOS.has(l.status))l.status='Seguimiento';
      nota('['+CITA_LABEL[estado].toUpperCase()+'] Visita del '+citaFechaCorta(prev.fecha,prev.hora)+'. Motivo: '+String(b.motivo).trim()+'. Por: '+quien);
    }else{
      l.cita=Object.assign({},prev,{estado:estado,updatedAt:new Date().toISOString(),porEstado:quien});
      nota('['+CITA_LABEL[estado].toUpperCase()+'] Visita del '+citaFechaCorta(prev.fecha,prev.hora)+'. Por: '+quien);
      if(estado==='proceso'&&CITA_ST_ABIERTOS.has(l.status))l.status='Negociación';
    }
  }
  if(String(b.nota||'').trim())l.notes.push({content:String(b.nota).trim(),author:quien,ts:Date.now()});
  l.alertLevel=calcAlert(l);
  await tWrite(F.leads,req.tenant,leads);
  res.json(l);
});

// --- POST /api/leads/:id/cita/preparado -----------------------------------
// Tick del preparador: carril paralelo al estado de la cita (el auto puede estar
// listo mucho antes de que llegue el cliente).
app.post('/api/leads/:id/cita/preparado',auth(),async(req,res)=>{
  const leads=await tRead(F.leads,req.tenant);
  const idx=leads.findIndex(x=>x.id==req.params.id);
  if(idx===-1)return res.status(404).json({error:'No encontrado'});
  const l=leads[idx];
  if(!l.cita)return res.status(400).json({error:'Este lead no tiene una visita agendada'});
  const ok=req.body&&req.body.ok===false?false:true;
  const quien=req.user.name||req.user.username;
  l.notes=Array.isArray(l.notes)?l.notes:[];
  l.cita.preparado=ok?{ok:true,por:quien,ts:Date.now()}:null;
  l.notes.push({content:(ok?'[AUTO LISTO] ':'[AUTO PENDIENTE] ')+(l.cita.vehiculo||'')+(l.cita.patente?' ('+l.cita.patente+')':'')+' para la visita del '+citaFechaCorta(l.cita.fecha,l.cita.hora)+'. Por: '+quien,author:'Sistema',ts:Date.now()});
  await tWrite(F.leads,req.tenant,leads);
  res.json(l);
});

// --- GET /api/monitor ------------------------------------------------------
// Lectura del tablero. Dos vias de acceso: token de la TV (solo lectura) o sesion
// del CRM. Incluye las citas vigentes y tambien las archivadas (no asistidas y
// reagendadas) para que el dia quede completo y no se borre lo que paso.
app.get('/api/monitor',async(req,res)=>{
  try{
    const sess=sessions.get(req.header('X-Auth-Token')||'');
    const tenant=sess?sess.tenant:String(req.query.tenant||'demo_automotora');
    const cfg=await tRead(F.config,tenant,{});
    const tok=cfg.monitorToken||process.env.MONITOR_TOKEN||'';
    if(!sess&&(!tok||String(req.query.t||'')!==String(tok)))return res.status(401).json({error:'Token invalido'});

    // Rango de fechas: desde/hasta mandan; si no, el atajo d=ayer|hoy|manana|YYYY-MM-DD
    let desde,hasta,rango=false;
    if(citaFechaOk(req.query.desde)||citaFechaOk(req.query.hasta)){
      desde=citaFechaOk(req.query.desde)?String(req.query.desde):'0000-01-01';
      hasta=citaFechaOk(req.query.hasta)?String(req.query.hasta):'9999-12-31';
      rango=desde!==hasta;
    }else{
      const d=String(req.query.d||'hoy');
      if(d==='semana'){
        // Semana corrida de Santiago: lunes a domingo
        const hoyS=santiagoDiaStr(0);
        const dow=(new Date(hoyS+'T12:00:00').getDay()+6)%7; // 0 = lunes
        desde=santiagoDiaStr(-dow); hasta=santiagoDiaStr(6-dow); rango=true;
      }else{
        const f=d==='manana'?santiagoDiaStr(1):(d==='ayer'?santiagoDiaStr(-1):(citaFechaOk(d)?d:santiagoDiaStr(0)));
        desde=hasta=f;
      }
    }
    const fVend=String(req.query.vendedor||'').trim();
    const fEst=String(req.query.estado||'').trim();

    const leads=await tRead(F.leads,tenant);
    const users=await tRead(F.users,tenant,[]);
    const insp=await tRead(F.inspecciones,tenant,{});
    const nom=(u)=>{const x=(users||[]).find(y=>y.username===u);return x?(x.name||u):(u||'Sin asignar');};
    // Inspeccion del auto (pestania Inspeccion del CRM): verde si ya tiene ingreso tomado
    const inspDe=(pat)=>{
      const p=String(pat||'').toUpperCase().replace(/\s/g,'');
      const r=p?insp[p]:null;
      if(!r||!r.ingreso)return{ok:false,fecha:''};
      return{ok:true,fecha:r.ingreso.guardadoEn||r.creadoEn||'',salida:!!r.salida};
    };

    // Seguimiento de una cita cerrada sin asistencia: la etiqueta no la elige el
    // vendedor, se deduce de lo que paso despues. Si hubo un agendamiento posterior
    // esta recuperada; si el lead se cerro, tambien; si nadie hizo nada, esta perdida
    // (y en las primeras 24 h, todavia a tiempo).
    const ST_GANADOS=new Set(['Cerrado','Reservado','Comprado']);
    const seguimientoDe=(l,c,todas)=>{
      if(c.estado!=='falla'&&c.estado!=='reagendada')return null;
      const cerr=c.cerradaAt?Date.parse(c.cerradaAt):0;
      const post=todas.find(o=>o!==c&&o.creadaAt&&Date.parse(o.creadaAt)>cerr);
      if(post)return{tipo:'reagendada',detalle:citaFechaCorta(post.fecha,post.hora)};
      if(ST_GANADOS.has(l.status))return{tipo:'recuperada',detalle:l.status};
      const hrs=cerr?(Date.now()-cerr)/3600000:999;
      if(hrs<24)return{tipo:'sin_gestion',detalle:Math.max(1,Math.round(hrs))+' h sin gestion'};
      return{tipo:'perdida',detalle:Math.round(hrs/24)+' d sin gestion'};
    };

    const filas=[];
    (leads||[]).forEach(l=>{
      if(!l)return;
      const todas=[l.cita].concat(Array.isArray(l.citasPrevias)?l.citasPrevias:[]).filter(Boolean);
      const add=(c,arch)=>{
        if(!c||!c.fecha||c.fecha<desde||c.fecha>hasta)return;
        const seg=arch?seguimientoDe(l,c,todas):null;
        const ins=inspDe(c.patente);
        filas.push({
          seguimiento:seg?seg.tipo:'',seguimientoDetalle:seg?seg.detalle:'',
          inspeccion:ins.ok,inspeccionFecha:ins.fecha||'',inspeccionSalida:!!ins.salida,
          id:l.id,fecha:c.fecha,hora:c.hora||'',tipo:esLeadCompra(l)?'compra':'venta',
          cliente:l.name||'Cliente',vehiculo:c.vehiculo||'Por definir',patente:c.patente||'',
          vendedor:nom(l.assignedTo),vendedorUser:l.assignedTo||'',
          estado:c.estado||'agendada',archivada:!!arch,motivo:c.motivo||'',
          creadaAt:c.creadaAt||'',agendoPor:c.por||'',
          preparado:!!(c.preparado&&c.preparado.ok),
          preparadoPor:(c.preparado&&c.preparado.por)||'',
          preparadoTs:(c.preparado&&c.preparado.ts)||0
        });
      };
      add(l.cita,false);
      (Array.isArray(l.citasPrevias)?l.citasPrevias:[]).forEach(c=>add(c,true));
    });

    const citas=filas
      .filter(x=>!fVend||x.vendedorUser===fVend)
      // Los filtros que empiezan con "_" son de seguimiento, no de estado
      .filter(x=>!fEst||(fEst.charAt(0)==='_'?x.seguimiento===fEst.slice(1):x.estado===fEst))
      .sort((a2,b2)=>(a2.fecha+a2.hora).localeCompare(b2.fecha+b2.hora));

    // Preparacion: solo ventas vigentes con patente, agrupadas por auto.
    const prep={};
    citas.filter(x=>!x.archivada&&x.tipo==='venta'&&x.patente).forEach(x=>{
      if(!prep[x.patente])prep[x.patente]={patente:x.patente,vehiculo:x.vehiculo,horas:[],clientes:[],preparado:false,ids:[],creadaAt:'',preparadoTs:0,preparadoPor:'',inspeccion:false,inspeccionFecha:''};
      const p=prep[x.patente];
      p.horas.push(x.hora);p.clientes.push(x.cliente);p.ids.push(x.id);
      // creadaAt del grupo = el agendamiento mas reciente (el que deja menos margen)
      if(x.creadaAt&&x.creadaAt>p.creadaAt)p.creadaAt=x.creadaAt;
      p.inspeccion=x.inspeccion;p.inspeccionFecha=x.inspeccionFecha;
      if(x.preparado){p.preparado=true;p.preparadoTs=x.preparadoTs||0;p.preparadoPor=x.preparadoPor||'';}
    });

    const c=(f)=>citas.filter(f).length;
    const vendedores=(users||[])
      .filter(u=>u&&u.username&&['vendedor','vendedor_jr','tasador','admin','supervisor'].indexOf(u.role)>-1)
      .map(u=>({user:u.username,name:u.name||u.username}))
      .sort((x,y)=>x.name.localeCompare(y.name));

    res.json({fecha:desde,desde,hasta,rango,generado:new Date().toISOString(),citas,vendedores,
      preparacion:Object.keys(prep).map(k=>prep[k]).sort((x,y)=>String(x.horas[0]).localeCompare(String(y.horas[0]))),
      resumen:{total:citas.length,ventas:c(x=>x.tipo==='venta'),compras:c(x=>x.tipo==='compra'),
        presentes:c(x=>x.estado==='llego'||x.estado==='proceso'),cerradas:c(x=>x.estado==='cerrada'),
        fallas:c(x=>x.estado==='falla'),reagendadas:c(x=>x.seguimiento==='reagendada'),
        perdidas:c(x=>x.seguimiento==='perdida'),sinGestion:c(x=>x.seguimiento==='sin_gestion'),
        listos:c(x=>x.preparado),sinInspeccion:c(x=>x.tipo==='venta'&&x.patente&&!x.inspeccion)}});
  }catch(e){console.error('[MONITOR]',e.message);res.status(500).json({error:'Error interno'});}
});

// --- GET /api/monitor/token ------------------------------------------------
// Crea el token la primera vez y devuelve la URL para pegar en la TV.
app.get('/api/monitor/token',auth('admin','supervisor'),async(req,res)=>{
  const cfg=await tRead(F.config,req.tenant,{});
  if(!cfg.monitorToken){cfg.monitorToken=crypto.randomBytes(12).toString('hex');await tWrite(F.config,req.tenant,cfg);}
  res.json({token:cfg.monitorToken,url:'/monitor.html?t='+cfg.monitorToken+'&tenant='+req.tenant});
});

app.use(express.static(path.join(__dirname,'public')));
app.get('/tmp-media/:name', (req, res) => {
  const fp = require('path').join('/tmp', req.params.name);
  if (!fsSync.existsSync(fp)) return res.status(404).send('Not found');
  const ext = fp.split('.').pop().toLowerCase();
  const mimeMap = { jpg:'image/jpeg', jpeg:'image/jpeg', png:'image/png', gif:'image/gif', webp:'image/webp', mp4:'video/mp4', mov:'video/quicktime', pdf:'application/pdf', doc:'application/msword', docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
  const mime = mimeMap[ext] || 'application/octet-stream';
  res.setHeader('Content-Type', mime);
  res.sendFile(fp);
});
app.get('/api/push/vapid-public-key',(req,res)=>{
  const key=process.env.VAPID_PUBLIC_KEY;
  if(!key)return res.status(503).json({error:'VAPID no configurado'});
  res.json({publicKey:key});
});


// ═══════════════════════════════════════════════════
// PRECIO SUGERIDO RETOMA — scraper Chileautos (solo para leads NUEVOS de Compras RMG,
// nunca en batch/masivo sobre leads existentes)
// ═══════════════════════════════════════════════════
function slugChileautos(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // quitar tildes
    .trim().split(/\s+/)[0] // chileautos usa el nombre base del modelo (ej. "yaris", no "yaris cross")
    .replace(/[^a-z0-9]+/g, '')
    .trim();
}

async function buscarPrecioSugeridoChileautos(marca, modelo, anioObjetivo) {
  try {
    const sMarca = slugChileautos(marca), sModelo = slugChileautos(modelo);
    const anio = parseInt(anioObjetivo, 10);
    if (!sMarca || !sModelo || isNaN(anio)) return null;
    const url = `https://www.chileautos.cl/vehiculos/${sMarca}/${sModelo}/`;
    const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!r.ok) { console.warn('[PrecioSugerido] HTTP', r.status, url); return null; }
    const html = await r.text();
    // HTML → texto plano tolerante a marcado (mismo criterio que ve un usuario en la página),
    // así no dependemos de clases/estructura interna que chileautos puede cambiar en cualquier momento.
    const texto = html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, '\n');
    const lineas = texto.split('\n').map(l => l.trim()).filter(Boolean);
    const comparables = [];
    for (let i = 0; i < lineas.length - 1; i++) {
      const mAnio = lineas[i].match(/^(19|20)\d{2}\b/);
      if (!mAnio) continue;
      const anioListado = parseInt(mAnio[0], 10);
      if (Math.abs(anioListado - anio) > 2) continue; // ventana ±2 años
      for (let j = i + 1; j < Math.min(i + 8, lineas.length); j++) {
        const mPrecio = lineas[j].match(/^\$\s?([\d.]+)\s*CLP$/);
        if (mPrecio) {
          const val = parseInt(mPrecio[1].replace(/\./g, ''), 10);
          if (val >= 1000000 && val <= 100000000) comparables.push(val);
          break;
        }
      }
    }
    if (comparables.length < 3) {
      console.warn('[PrecioSugerido] Comparables insuficientes:', comparables.length, sMarca, sModelo, anio);
      return null;
    }
    comparables.sort((a, b) => a - b);
    const top6 = comparables.slice(0, 6);
    const mid = Math.floor(top6.length / 2);
    const mediana = top6.length % 2 === 0 ? Math.round((top6[mid - 1] + top6[mid]) / 2) : top6[mid];
    const suggestedPrice = Math.round(mediana * 0.75);
    return { comparables: top6, mediana, suggestedPrice, ts: new Date().toISOString() };
  } catch (e) {
    console.warn('[PrecioSugerido] Error:', e.message);
    return null;
  }
}

// Dispara el cálculo en segundo plano para UN lead recién creado — nunca bloquea la respuesta al
// cliente ni se usa en batch. Si falla o no hay datos suficientes, solo deja constancia en notas.
function calcularPrecioSugeridoAsync(tenant, leadId, tradeIn) {
  if (!tradeIn || !tradeIn.make || !tradeIn.year) return;
  buscarPrecioSugeridoChileautos(tradeIn.make, tradeIn.model, tradeIn.year)
    .then(async (info) => {
      const leads = await tRead(F.leads, tenant);
      const idx = leads.findIndex(l => l.id === leadId);
      if (idx === -1) return;
      leads[idx].tradeIn = leads[idx].tradeIn || {};
      if (info) {
        leads[idx].tradeIn.suggestedPrice = info.suggestedPrice;
        leads[idx].tradeIn.marketMedian = info.mediana;
        leads[idx].tradeIn.marketComparables = info.comparables;
        leads[idx].tradeIn.marketCheckedAt = info.ts;
        leads[idx].notes = (leads[idx].notes || []).concat({
          content: `💰 Precio sugerido calculado desde Chileautos: $${info.suggestedPrice.toLocaleString('es-CL')} (mediana de ${info.comparables.length} comparables: $${info.mediana.toLocaleString('es-CL')}, menos 25%).`,
          author: 'Sistema', ts: Date.now()
        });
      } else {
        leads[idx].notes = (leads[idx].notes || []).concat({
          content: '💰 No se pudo calcular un precio sugerido automático (sin suficientes comparables en Chileautos o el sitio no respondió). Se puede completar manualmente.',
          author: 'Sistema', ts: Date.now()
        });
      }
      await tWrite(F.leads, tenant, leads);
    })
    .catch(e => console.warn('[PrecioSugerido-Async]', leadId, e.message));
}

// ═══════════════════════════════════════════════════
// AGENTE PRECIOS MERCADO — scraper Chileautos + Yapo
// ═══════════════════════════════════════════════════
let precioCache={ts:0,data:{}};
const PRECIO_TTL=6*60*60*1000;

async function scrapePreciosMercado(modelos){
  const now=Date.now();
  if(Object.keys(precioCache.data).length&&(now-precioCache.ts)<PRECIO_TTL)return precioCache.data;
  const res2={};
  for(const m of modelos){
    try{
      const q=encodeURIComponent(m.query);
      const r1=await fetch('https://www.chileautos.cl/vehiculos/?q='+q+'&sort=precio_asc',{signal:AbortSignal.timeout(12000),headers:{'User-Agent':'Mozilla/5.0'}});
      if(r1.ok){const h=await r1.text();const pp=[];const re=/[$]\s?([\d.]+)/g;let x;while((x=re.exec(h))!==null){const v=parseInt(x[1].replace(/\./g,''),10);if(v>=2000000&&v<=80000000)pp.push(v);}if(pp.length){pp.sort((a,b)=>a-b);res2[m.id]=res2[m.id]||{};res2[m.id].chileautos={min:pp[0],max:pp[pp.length-1],median:pp[Math.floor(pp.length/2)],count:pp.length};}}
      await new Promise(r=>setTimeout(r,1100));
      const r2=await fetch('https://www.yapo.cl/chile/autos_y_camionetas?q='+q+'&order=price_asc',{signal:AbortSignal.timeout(12000),headers:{'User-Agent':'Mozilla/5.0'}});
      if(r2.ok){const h=await r2.text();const pp=[];const re=/[$]\s?([\d.]+)/g;let x;while((x=re.exec(h))!==null){const v=parseInt(x[1].replace(/\./g,''),10);if(v>=2000000&&v<=80000000)pp.push(v);}if(pp.length){pp.sort((a,b)=>a-b);res2[m.id]=res2[m.id]||{};res2[m.id].yapo={min:pp[0],max:pp[pp.length-1],median:pp[Math.floor(pp.length/2)],count:pp.length};}}
      await new Promise(r=>setTimeout(r,1100));
    }catch(e){console.warn('[PrecioAgent]',m.id,e.message);}
  }
  precioCache={ts:Date.now(),data:res2};
  console.log('[PrecioAgent] OK:',Object.keys(res2).length,'modelos');
  return res2;
}

app.get('/api/precios/mercado',auth('admin','vendedor','supervisor','tasador'),async(req,res)=>{
  try{
    if(req.query.refresh==='1')precioCache.ts=0;
    await scrapeRMG();
    const inv=(scrapeCache.items&&scrapeCache.items.length)?scrapeCache.items:[];
    const modelos=inv.map(i=>({id:i.id,brand:i.brand,model:i.model,year:i.year,precio_lista:i.precio_lista,precio_credito:i.precio_credito,km:i.km,link:i.link,query:(i.brand+' '+(i.model||'').split(' ').slice(0,2).join(' ')+' '+(i.year||'')).trim()}));
    const precios=await scrapePreciosMercado(modelos);
    const data=modelos.map(m=>{
      const p=precios[m.id]||{};
      const ref=p.chileautos?.median||p.yapo?.median||null;
      const diff=ref?Math.round((m.precio_lista-ref)/ref*100):null;
      return{...m,mercado:p,mercado_ref:ref,diff_pct:diff,posicion:diff===null?'sin datos':diff<-5?'bajo mercado':diff>5?'sobre mercado':'en mercado',ts:new Date(precioCache.ts||Date.now()).toISOString()};
    });
    res.json({ok:true,count:data.length,data,cache_ts:precioCache.ts});
  }catch(e){res.status(500).json({error:e.message});}
});

// Salud del inventario: dice si Cata tiene stock del ERP cargado y, si no, por qué.
app.get('/api/inventario/estado', auth('admin', 'supervisor'), async (req, res) => {
  const items = scrapeCache.items || [];
  res.json({
    ok: invEstado.ok && items.length > 0,
    fuente: scrapeCache.fuente || 'ninguna',
    autos_en_cache: items.length,
    disponibles: items.filter(i => i.estado === 'disponible').length,
    reservados: items.filter(i => i.estado === 'reservado').length,
    ultima_lectura_ok: invEstado.ts ? new Date(invEstado.ts).toISOString() : null,
    variable_secreto: invEstado.variable,
    error: invEstado.error || null,
    gateway: process.env.ERP_GATEWAY_URL || 'https://rmg-mcp-gateway.onrender.com/erp-rmg'
  });
});

app.get('/api/precios/inventario',auth('admin','vendedor','supervisor','tasador'),async(req,res)=>{
  try{
    await scrapeRMG();
    let inv = (scrapeCache.items && scrapeCache.items.length) ? scrapeCache.items : [];
    // Fallback a inventory.json si scrape falla o devuelve vacío
    if (!inv.length) {
      const dbInv = await tRead(F.inventory, req.tenant);
      if (Array.isArray(dbInv) && dbInv.length) {
        inv = dbInv;
        console.log('[INV] scrape vacío — usando inventory.json:', inv.length, 'autos');
      }
    }
    res.json({ok:true, count:inv.length, data:inv, ts:scrapeCache.ts||Date.now()});
  }
  catch(e){res.status(500).json({error:e.message});}
});

// ── ANÁLISIS IA DE LEADS ────────────────────────────────────────
app.post('/api/leads/analisis-ia', auth('admin','vendedor','supervisor','tasador'),async (req, res) => {
  try {
    const { leadIds, filtros } = req.body || {};
    const allLeads = await tRead(F.leads, req.tenant);
    const allUsers = await tRead(F.users, req.tenant);
    let leads = allLeads;
    if (leadIds && leadIds.length) {
      leads = allLeads.filter(l => leadIds.includes(String(l.id)));
    } else if (filtros) {
      if (filtros.sources && filtros.sources.length) leads = leads.filter(l => filtros.sources.includes(l.source));
      else if (filtros.source) leads = leads.filter(l => l.source === filtros.source);
      if (filtros.status) leads = leads.filter(l => l.status === filtros.status);
      if (filtros.assignedTo) leads = leads.filter(l => l.assignedTo === filtros.assignedTo);
      if (filtros.desde) leads = leads.filter(l => new Date(l.lastInteraction||l.createdAt||0) >= new Date(filtros.desde));
      if (filtros.hasta) leads = leads.filter(l => new Date(l.lastInteraction||l.createdAt||0) <= new Date(filtros.hasta));
    }
    if (!leads.length) return res.status(400).json({ error: 'No hay leads con esos criterios' });
    const contexto = leads.map(l => {
      const vendedor = allUsers.find(u => u.username === l.assignedTo)?.name || l.assignedTo || 'Sin asignar';
      const diasSinResp = l.lastClientTs ? Math.floor((Date.now() - new Date(l.lastClientTs).getTime()) / 86400000) : '?';
      const diasEnCRM = l.createdAt ? Math.floor((Date.now() - new Date(l.createdAt).getTime()) / 86400000) : '?';
      const chat = (l.chatHistory || []).slice(-5).map(m => `[${m.role==='user'?'Cliente':'Asesor'}]: ${(m.content||'').slice(0,120)}`).join('\n');
      const notas = (l.notes || []).slice(-3).map(n => `${n.author||'?'}: ${(n.content||'').slice(0,100)}`).join(' | ');
      const agenda = l.nextAction?.text ? `Agenda: ${l.nextAction.text} (${l.nextAction.date||'sin fecha'})` : '';
      const creado = l.createdAt ? new Date(l.createdAt).toLocaleDateString('es-CL') : '?';
      const ultimaAct = l.lastClientTs ? new Date(l.lastClientTs).toLocaleDateString('es-CL') : '?';
      return `---\nLEAD: ${l.name} | TEL: ${l.phone} | ORIGEN: ${l.source} | ESTADO: ${l.status}\nVENDEDOR: ${vendedor} | CREADO: ${creado} | ULTIMA ACT: ${ultimaAct} | DIAS SIN RESP: ${diasSinResp}d | DIAS EN CRM: ${diasEnCRM}d\nINTERES: ${(l.interest||'No especificado').slice(0,100)}${agenda?'\n'+agenda:''}\nNOTAS: ${notas||'Sin notas'}\nCHAT:\n${chat||'Sin historial'}`;
    }).join('\n\n');
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write('data: ' + JSON.stringify({type:'start', total: leads.length}) + '\n\n');
    const stream = await openai.chat.completions.create({
      model: 'gpt-4o-mini', temperature: 0.3, max_tokens: 8000, stream: true,
      messages: [{ role: 'user', content: 'Eres un analista comercial senior de una automotora chilena. Analiza estos ' + leads.length + ' leads del CRM.\n\nPara cada lead entrega:\n**Nombre** | Estado | Origen | Vendedor | Dias sin respuesta\n- Diagnostico: que esta pasando con este lead especificamente\n- Estancamiento: por que no avanza (basate en el chat y notas reales)\n- Accion HOY: que hacer hoy, especifico con nombre del cliente y auto\n- Urgencia: Alta / Media / Baja\n\nFinal del reporte: resumen por vendedor con sus leads y top 5 prioridades del dia.\n\n' + contexto + '\n\nEspanol. Se especifico con los nombres reales, autos mencionados y conversaciones. No uses frases genericas.' }]
    });
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content || '';
      if (delta) res.write('data: ' + JSON.stringify({type:'delta', text: delta}) + '\n\n');
    }
    res.write('data: ' + JSON.stringify({type:'done', total: leads.length}) + '\n\n');
    res.end();
  } catch(e) {
    console.error('[ANALISIS-IA]', e.message);
    try { res.write('data: ' + JSON.stringify({type:'error', error: e.message}) + '\n\n'); res.end(); } catch(_) {}
  }
});

// ── ANÁLISIS DE CALIDAD DE LEADS (IA estructurada): interés real vs. calidad de gestión ──
// Lee chat + bitácora + interés de cada lead (mismo contexto que /api/leads/analisis-ia) y le pide a
// GPT-4o-mini una clasificación estructurada por lead, en vez de un score rígido por reglas. El resultado
// se guarda en el propio lead (l.calidadIA) para no tener que re-analizar en cada carga del dashboard —
// el frontend solo pide análisis para los leads que aún no lo tienen ("Sin analizar"), vía botón manual.
const CALIDAD_NIVELES = new Set(['Alto', 'Medio', 'Bajo']);
const CALIDAD_DIAGNOSTICOS = new Set(['oportunidad_perdida', 'bien_gestionado', 'baja_calidad', 'a_validar']);
app.post('/api/leads/calidad-ia', auth('admin', 'vendedor', 'supervisor', 'tasador'), async (req, res) => {
  try {
    const { leadIds } = req.body || {};
    if (!leadIds || !leadIds.length) return res.status(400).json({ error: 'Falta leadIds' });
    const allLeads = await tRead(F.leads, req.tenant);
    const allUsers = await tRead(F.users, req.tenant);
    const targets = allLeads.filter(l => leadIds.includes(String(l.id)));
    if (!targets.length) return res.status(404).json({ error: 'No se encontraron esos leads' });

    const CHUNK = 15;
    const resultados = [];
    for (let i = 0; i < targets.length; i += CHUNK) {
      const chunk = targets.slice(i, i + CHUNK);
      const contexto = chunk.map(l => {
        const vendedor = allUsers.find(u => u.username === l.assignedTo)?.name || l.assignedTo || 'Sin asignar';
        const chat = (l.chatHistory || []).slice(-6).map(m => `[${m.role === 'user' ? 'Cliente' : 'Asesor'}]: ${(m.content || '').slice(0, 150)}`).join('\n');
        const notas = (l.notes || []).filter(n => n.author !== 'Sistema' && n.author !== 'Bot' && n.author !== 'Resumen IA').slice(-5).map(n => `${n.author || '?'}: ${(n.content || '').slice(0, 150)}`).join(' | ');
        const motivo = l.abandonReason ? ABANDON_REASON_LABELS[l.abandonReason] || l.abandonReason : '';
        return `---\nID: ${l.id}\nESTADO: ${l.status}${motivo ? ' | MOTIVO ABANDONO: ' + motivo : ''}\nVENDEDOR: ${vendedor}\nINTERES DECLARADO: ${(l.interest || 'No especificado').slice(0, 150)}\nNOTAS DE BITACORA DEL VENDEDOR: ${notas || 'Sin notas'}\nCHAT (bot/cliente):\n${chat || 'Sin historial de chat'}`;
      }).join('\n\n');
      const r = await openai.chat.completions.create({
        model: 'gpt-4o-mini', temperature: 0.2, max_tokens: 3000,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'Eres un analista comercial senior de una automotora chilena (RMG Autos). Tu trabajo es leer el chat y la bitácora real de cada lead y juzgar, con criterio humano, dos cosas por separado:\n\n1) NIVEL DE INTERES DEL CLIENTE (independiente de si compró o no lo que pidió originalmente): ¿la intención de compra es clara? Señales de interés alto: pregunta por un auto específico, entrega datos de un vehículo para parte de pago, pregunta por financiamiento o precio, pide agendar visita, manda fotos/documentos, responde activamente. Un lead que buscaba un auto que no había en stock SIGUE siendo interés alto si la intención de compra era real — eso no es un lead malo, es una oportunidad de venta cruzada. Si el lead terminó Cerrado o Reservado, el interés es Alto siempre (compró = máxima prueba de interés). Si terminó Abandonado/Perdido, evalúa si el cliente se apagó solo mucho antes del cierre (interés bajó) o si seguía respondiendo activamente hasta el final (interés se mantiene, el problema fue de gestión).\n\n2) DIAGNOSTICO DE GESTION DEL VENDEDOR: si el interés del cliente fue Bajo, el diagnóstico es siempre "baja_calidad" (no es responsabilidad del vendedor si la intención nunca existió). Si el interés fue Medio (señal ambigua), el diagnóstico es "a_validar". Si el interés fue Alto, evalúa la bitácora y el chat: ¿el vendedor dio seguimiento oportuno, respondió rápido, y si no había stock del vehículo pedido ofreció una alternativa? Si sí → "bien_gestionado". Si el vendedor no dio seguimiento adecuado, se demoró mucho, o no ofreció alternativa cuando correspondía → "oportunidad_perdida".\n\nResponde EXCLUSIVAMENTE con un objeto JSON con la forma {"resultados":[{"id":<id del lead, número>,"nivelInteres":"Alto"|"Medio"|"Bajo","diagnostico":"oportunidad_perdida"|"bien_gestionado"|"baja_calidad"|"a_validar","razon":"una frase breve y específica, con hechos reales del chat/bitácora, no genérica"}]}. Un objeto por cada lead del contexto, en el mismo orden, usando el ID exacto que te doy. Sin texto fuera del JSON.' },
          { role: 'user', content: contexto }
        ]
      });
      let parsed;
      try { parsed = JSON.parse(r.choices?.[0]?.message?.content || '{}'); } catch (e) { parsed = {}; }
      const items = Array.isArray(parsed.resultados) ? parsed.resultados : [];
      items.forEach(it => {
        const id = String(it.id);
        if (!chunk.some(l => String(l.id) === id)) return;
        if (!CALIDAD_NIVELES.has(it.nivelInteres) || !CALIDAD_DIAGNOSTICOS.has(it.diagnostico)) return;
        resultados.push({ id, nivelInteres: it.nivelInteres, diagnostico: it.diagnostico, razon: String(it.razon || '').slice(0, 300) });
      });
    }

    const now = new Date().toISOString();
    const byId = new Map(resultados.map(r => [r.id, r]));
    const leadsFull = await tRead(F.leads, req.tenant);
    let escritos = 0;
    leadsFull.forEach(l => {
      const r = byId.get(String(l.id));
      if (!r) return;
      l.calidadIA = { nivelInteres: r.nivelInteres, diagnostico: r.diagnostico, razon: r.razon, analizadoEn: now };
      escritos++;
    });
    await tWrite(F.leads, req.tenant, leadsFull);
    res.json({ ok: true, analizados: escritos, resultados });
  } catch (e) {
    console.error('[CALIDAD-IA]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── MIGRAR LEADS COMPRA A RMINO ────────────────────────────────────────────
app.post('/api/leads/migrar-compras', auth('admin'), async (req, res) => {
  try {
    const leads = await tRead(F.leads, req.tenant);
    const FUENTES_COMPRA = ['Compra Directa', 'Compramos tu Auto', 'Compramos tu auto'];
    let migrados = 0;
    leads.forEach(l => {
      if (FUENTES_COMPRA.includes(l.source) && l.assignedTo !== 'Rmino') {
        l.assignedTo = 'comprador';
        l.notes = l.notes || [];
        l.notes.push({ content: 'Lead migrado a Compras RMG — asignado a Raúl Miño.', author: 'Sistema', ts: Date.now() });
        migrados++;
      }
    });
    await tWrite(F.leads, req.tenant, leads);
    console.log(`[MIGRAR-COMPRAS] ${migrados} leads migrados a Rmino`);
    res.json({ ok: true, migrados });
  } catch(e) {
    console.error('[MIGRAR-COMPRAS]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ─── BACKUPS: listar y descargar ─────────────────────────────────────────────
app.get('/api/backups/list', auth('admin'), async (req, res) => {
  try {
    const dir = require('path').join(DATA, 'backups');
    if (!fsSync.existsSync(dir)) return res.json({ backups: [] });
    const files = fsSync.readdirSync(dir)
      .filter(f => f.endsWith('.tar.gz'))
      .map(f => {
        const st = fsSync.statSync(require('path').join(dir, f));
        return { name: f, size: st.size, mtime: st.mtime };
      })
      .sort((a, b) => new Date(b.mtime) - new Date(a.mtime));
    res.json({ backups: files });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/backups/download/:filename', auth('admin'), (req, res) => {
  try {
    const dir = require('path').join(DATA, 'backups');
    const file = require('path').join(dir, req.params.filename);
    if (!fsSync.existsSync(file)) return res.status(404).json({ error: 'No encontrado' });
    res.download(file, req.params.filename);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ── RESTAURACION MANUAL DE LEADS (uso excepcional, solo admin) ─────────────
// Recibe un array completo de leads para un tenant y REEMPLAZA lo que haya
// en disco. Antes de escribir, guarda una copia de seguridad del estado
// actual (por si el propio estado actual, aunque luzca corrupto, tuviera
// algo rescatable) en /var/data/backups/. Usa opts.force para saltar el
// guard anti-borrado de tWrite(), ya que esta es una restauracion explicita
// y deliberada, no una escritura automatica del sistema.
app.post('/api/admin/restore-leads', auth('admin'), async (req, res) => {
  try {
    const { tenant, leads } = req.body || {};
    if (!tenant || !TENANTS.includes(tenant)) return res.status(400).json({ error: 'tenant invalido' });
    if (!Array.isArray(leads)) return res.status(400).json({ error: 'leads debe ser un array' });

    // Backup de seguridad del estado actual antes de sobreescribir
    try {
      const dirBak = require('path').join(DATA, 'backups');
      if (!fsSync.existsSync(dirBak)) fsSync.mkdirSync(dirBak, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const estadoActual = await read(F.leads);
      fsSync.writeFileSync(require('path').join(dirBak, `pre-restore-${ts}.json`), JSON.stringify(estadoActual, null, 2));
    } catch (e) { console.error('[RESTORE-LEADS] No se pudo respaldar el estado previo:', e.message); }

    const antes = (await tRead(F.leads, tenant, [])).length;
    await tWrite(F.leads, tenant, leads, { force: true });
    console.log(`[RESTORE-LEADS] Tenant=${tenant} restaurado por ${req.user.username}: ${antes} -> ${leads.length} leads.`);
    res.json({ ok: true, tenant, leads_antes: antes, leads_despues: leads.length });
  } catch (e) {
    console.error('[RESTORE-LEADS] Error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── MIGRACIÓN: rellenar Detalles de Retoma (tradeIn) desde formData ya capturado, solo campos vacíos ──
app.post('/api/admin/fix-tradein-from-formdata', auth('admin'), async (req, res) => {
  try {
    const tenant = req.tenant;
    const leads = await tRead(F.leads, tenant);
    let fixed = 0;
    leads.forEach(l => {
      if (!l.formData) return;
      const d = l.formData;
      if (!d.marcaModelo && !d.año && !d.km && !d.patente) return;
      const ti = l.tradeIn || {};
      const mmParts = (d.marcaModelo || '').trim().split(/\s+/).filter(Boolean);
      let tocado = false;
      if (!ti.make && mmParts[0]) { ti.make = mmParts[0]; tocado = true; }
      if (!ti.model && mmParts.slice(1).join(' ')) { ti.model = mmParts.slice(1).join(' '); tocado = true; }
      if (!ti.year && d.año) { ti.year = d.año; tocado = true; }
      if (!ti.plate && d.patente) { ti.plate = d.patente; tocado = true; }
      if (!ti.km && d.km) { ti.km = d.km; tocado = true; }
      if (tocado) { l.tradeIn = ti; fixed++; }
    });
    await tWrite(F.leads, tenant, leads);
    console.log(`[FIX-TRADEIN] tenant=${tenant} corregidos=${fixed}`);
    res.json({ ok: true, tenant, fixed, total: leads.length });
  } catch (e) {
    console.error('[FIX-TRADEIN] Error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── MIGRACIÓN: rellenar createdAt faltante usando id (Date.now() al crear) ──
app.post('/api/admin/fix-created-at', auth('admin'), async (req, res) => {
  try {
    const tenant = req.tenant;
    const leads = await tRead(F.leads, tenant);
    let fixed = 0;
    leads.forEach(l => {
      if (!l.createdAt && l.id) {
        const ts = typeof l.id === 'number' ? l.id : parseInt(l.id);
        if (!isNaN(ts) && ts > 1000000000000) { // validar que sea ms epoch razonable
          l.createdAt = new Date(ts).toISOString();
          fixed++;
        }
      }
    });
    await tWrite(F.leads, tenant, leads);
    console.log(`[FIX-CREATED-AT] tenant=${tenant} corregidos=${fixed}`);
    res.json({ ok: true, tenant, fixed, total: leads.length });
  } catch (e) {
    console.error('[FIX-CREATED-AT] Error:', e.message);
    res.status(500).json({ error: e.message });
  }
});



app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'public','index.html')));
setInterval(async()=>{for(const t of TENANTS){try{await applySlaRules(t);}catch(e){console.error('SLA',t,e.message);}}},60000);

// ── SPRINT 4: Tasación Request ──────────────────────────────────────────────
app.post('/api/tasacion/request', auth('admin','vendedor','supervisor','tasador'),async (req, res) => {
  try {
    const tenant = req.tenant;
    const { leadId } = req.body;
    const leads = await tRead(F.leads, tenant, []);
    const lead = leads.find(l => l.id == leadId);
    if (!lead) return res.status(404).json({ error: 'Lead no encontrado' });

    const ti = lead.tradeIn || {};
    const texto = `📋 SOLICITUD DE TASACIÓN\n👤 Cliente: ${lead.name}\n📱 Tel: ${lead.phone||'?'}\n\n🚗 Vehículo en retoma:\n• Marca/Modelo: ${ti.make||'?'} ${ti.model||'?'}\n• Año: ${ti.year||'?'}\n• Patente: ${ti.plate||'?'}\n• Color: ${ti.color||'?'}\n• Km: ${ti.km||'?'}\n• Versión: ${ti.version||'?'}\n\nPor favor evaluar y registrar la oferta en el CRM.`;

    const users = await tRead(F.users, tenant, []);
    const admins = users.filter(u => u.role === 'admin' && u.status === 'Activo');
    let notifiedCount = 0;
    for (const admin of admins) {
      if (admin.phone) {
        const ti7 = lead.tradeIn || {};
        await sendWATemplate(admin.phone, 'alerta_tasacion', [
          lead.name || 'S/N',
          String(lead.phone || '').replace(/\D/g, ''),
          ti7.make || '?',
          ti7.model || '?',
          ti7.color || '?',
          ti7.plate || '?'
        ]).catch(()=>{});
        notifiedCount++;
      }
    }
    res.json({ ok: true, notified: notifiedCount });
  } catch (err) {
    console.error('/api/tasacion/request error:', err);
    res.status(500).json({ error: err.message });
  }
});


// ── SPRINT 4: Tasación Offer ─────────────────────────────────────────────────
app.post('/api/tasacion/offer', auth('admin','supervisor','tasador'),async (req, res) => {
  try {
    const tenant = req.tenant;
    const { leadId, offerAmount } = req.body;
    const leads = await tRead(F.leads, tenant, []);
    const lead = leads.find(l => String(l.id) == String(leadId));
    if (!lead) return res.status(404).json({ error: 'Lead no encontrado' });

    if (!lead.tradeIn) lead.tradeIn = { make:'', model:'', year:'', color:'', status:'Pendiente', offer:0 };
    // offerAmount puede ser número o rango string como "$7.000.000 - $8.000.000"
    const esRango = typeof offerAmount === 'string' && offerAmount.includes('-');
    lead.tradeIn.offer = esRango ? 0 : Number(offerAmount);
    lead.tradeIn.rangoPrecio = esRango ? offerAmount : null;
    lead.tradeIn.status = 'Evaluado';

    await tWrite(F.leads, tenant, leads);

    const fmt = esRango ? offerAmount : new Intl.NumberFormat('es-CL', { style:'currency', currency:'CLP', maximumFractionDigits:0 }).format(lead.tradeIn.offer);
    if (lead.assignedTo) {
      const users = await tRead(F.users, tenant, []);
      const vendedor = users.find(u => u.username === lead.assignedTo);
      if (!vendedor) {
        console.warn(`[TASACION-WA] vendedor no encontrado para assignedTo=${lead.assignedTo}`);
      } else if (!vendedor.phone) {
        console.warn(`[TASACION-WA] vendedor sin telefono: ${vendedor.username}`);
      } else {
        const msg = `✅ TASACIÓN LISTA\nLead: ${lead.name}\nRetoma: ${lead.tradeIn.make} ${lead.tradeIn.model} ${lead.tradeIn.year}\nRango estimado: ${fmt}\nYa puedes informar al cliente.`;
        try {
          await sendWA(vendedor.phone, msg);
        } catch (waErr) {
          console.error(`[TASACION-WA-FAIL] assignedTo=${lead.assignedTo} phone=${vendedor.phone} — ${waErr.message} (probable: ventana 24h cerrada, usar plantilla Meta aprobada como alerta_sla_riesgo/alerta_reasignacion)`);
        }
      }
    }
    // Registrar rango en notas de bitácora
    lead.notes = lead.notes || [];
    lead.notes.push({ content: `Rango de compra registrado: ${fmt}`, author: 'Sistema', ts: Date.now() });
    await tWrite(F.leads, tenant, leads);
    res.json({ ok: true, offer: lead.tradeIn.offer, rangoPrecio: lead.tradeIn.rangoPrecio, status: lead.tradeIn.status });
  } catch (err) {
    console.error('/api/tasacion/offer error:', err);
    res.status(500).json({ error: err.message });
  }
});


// ── ENVIAR PRECIO AL CLIENTE (registra en chat + bitácora) ─────────────────
app.post('/api/tasacion/enviar-precio', auth('admin','supervisor','tasador'),async (req, res) => {
  try {
    const tenant = req.tenant;
    const { leadId, rango, mensajeRechazo } = req.body;
    if (!leadId || !rango) return res.status(400).json({ error: 'leadId y rango requeridos' });
    const leads = await tRead(F.leads, tenant, []);
    const lead = leads.find(l => String(l.id) == String(leadId));
    if (!lead) return res.status(404).json({ error: 'Lead no encontrado' });
    const phone = (lead.phone || '').replace(/\D/g, '');
    if (!phone) return res.status(400).json({ error: 'Lead sin teléfono' });
    // Precio $0 = el vehiculo no califica: se envia un mensaje de rechazo en vez del template de precio
    // (antes esto mandaba literalmente "estima un valor de *0*" al cliente, un bug reportado por el usuario)
    const esRechazo = String(rango) === '0';
    const MSG_RECHAZO_DEFAULT = `Estimado/a ${lead.name}, lamentablemente su vehículo está fuera de las políticas de compra de nuestra empresa. Agradecemos su interés y quedamos a su disposición para cualquier otra consulta.`;
    const msg = esRechazo
      ? (mensajeRechazo && String(mensajeRechazo).trim() ? mensajeRechazo : MSG_RECHAZO_DEFAULT)
      : `Estimado/a ${lead.name}, nuestro equipo de compras ha revisado los antecedentes de su vehículo y estima un valor de *${rango}*, sujeto a revisión física. ¿Le parece adecuado continuar con el proceso?`;
    await sendWA(phone, msg);
    // Registrar en chatHistory para que aparezca en el chat
    lead.chatHistory = lead.chatHistory || [];
    lead.chatHistory.push({ role: 'assistant', content: msg, agentName: 'Equipo Compras', ts: Date.now() });
    lead.lastInteraction = new Date().toISOString();
    // Registrar en bitácora
    lead.notes = lead.notes || [];
    lead.notes.push({ content: esRechazo ? 'Rechazo (fuera de políticas de compra) enviado al cliente' : `Precio enviado al cliente: ${rango}`, author: req.user?.name || req.user?.username || 'Admin', ts: Date.now() });
    // Nota con author 'Sistema' — esta SÍ entra a <CONTEXTO_DEL_PORTAL> que lee Cata (marcela() solo
    // toma notas de author 'Sistema'/'Bot'). Sin esto la IA no sabía que ya se le envió una oferta o
    // un rechazo al vendedor, y ante cualquier mensaje nuevo del cliente volvía a arrancar el embudo
    // desde el Paso 1 en vez de reconocer que la conversación ya llegó a su etapa final.
    lead.notes.push({ content: esRechazo ? 'Ya se le envió al cliente el rechazo de la tasación (fuera de políticas de compra) — la conversación de compra ya concluyó, no reinicies el embudo.' : `Ya se le envió al cliente la oferta de compra por ${rango} y quedó esperando su confirmación — la conversación ya está en etapa final, no reinicies el embudo.`, author: 'Sistema', ts: Date.now() });
    // Al enviar una oferta (precio != 0) el lead pasa automáticamente a "Oferta Lanzada" en el
    // pipeline de Compras RMG — se guarda libre, sin pasar por la exigencia de nota+agenda del modal
    // (esa validación es solo del botón "Guardar cambios" del frontend, este endpoint no la usa).
    if (!esRechazo) lead.status = 'Oferta Lanzada';
    await tWrite(F.leads, tenant, leads);
    console.log('[PRECIO-CLIENTE]', esRechazo ? 'RECHAZO enviado a' : 'Enviado a', lead.name, ':', esRechazo ? '(fuera de politicas)' : rango);
    res.json({ ok: true });
  } catch (e) {
    console.error('[PRECIO-CLIENTE]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── SPRINT 4: PATCH tradeIn fields ──────────────────────────────────────────
app.patch('/api/leads/:id/tradein', auth('admin','vendedor','supervisor','tasador'),async (req, res) => {
  try {
    const tenant = req.tenant;
    const leads = await tRead(F.leads, tenant, []);
    const lead = leads.find(l => String(l.id) === String(req.params.id));
    if (!lead) return res.status(404).json({ error: 'Lead no encontrado' });

    if (!lead.tradeIn) lead.tradeIn = { make:'', model:'', year:'', color:'', status:'Pendiente', offer:0 };
    const { make, model, year, color, plate, km, version } = req.body;
    if (make    !== undefined) lead.tradeIn.make    = make;
    if (model   !== undefined) lead.tradeIn.model   = model;
    if (year    !== undefined) lead.tradeIn.year    = year;
    if (color   !== undefined) lead.tradeIn.color   = color;
    if (plate   !== undefined) lead.tradeIn.plate   = plate;
    if (km      !== undefined) lead.tradeIn.km      = km;
    if (version !== undefined) lead.tradeIn.version = version;
    lead.notes = Array.isArray(lead.notes) ? lead.notes : [];
    lead.notes.push({ content: `🚗 Datos retoma: ${make||'?'} ${model||'?'} ${year||'?'} | Patente: ${plate||'?'} | Km: ${km||'?'} | Versión: ${version||'?'} | Color: ${color||'?'}`, author: req.user?.name||'Sistema', ts: Date.now() });
    await tWrite(F.leads, tenant, leads);
    res.json({ ok: true, tradeIn: lead.tradeIn });
  } catch (err) {
    console.error('/api/leads/:id/tradein PATCH error:', err);
    res.status(500).json({ error: err.message });
  }
});




// ── PUSH endpoints ────────────────────────────────────────────────
app.post('/api/push/subscribe',auth(),async(req,res)=>{
  const{subscription}=req.body;
  if(!subscription||!subscription.endpoint)return res.status(400).json({error:'subscription requerida'});
  const key=req.tenant+':'+req.user.username;
  _pushSubs[key]=_pushSubs[key]||[];
  if(!_pushSubs[key].some(s=>s.endpoint===subscription.endpoint)){_pushSubs[key].push(subscription);await _saveSubs();}
  res.json({ok:true});
});
app.post('/api/push/unsubscribe',auth(),async(req,res)=>{
  const{endpoint}=req.body;
  const key=req.tenant+':'+req.user.username;
  if(_pushSubs[key]){_pushSubs[key]=_pushSubs[key].filter(s=>s.endpoint!==endpoint);await _saveSubs();}
  res.json({ok:true});
});
// ── fin PUSH endpoints ────────────────────────────────────────────


app.post('/markAsRead', express.json(), (req, res) => {
    const { id } = req.body;
    const leads = JSON.parse(fsSync.readFileSync(F.leads, 'utf8'));
    let found = false;
    for (let tenant in leads) {
        leads[tenant].forEach(l => {
            if (l.id == id) { l.unread = false; found = true; }
        });
    }
    if (found) fsSync.writeFileSync(F.leads, JSON.stringify(leads, null, 2));
    res.json({ success: true });
});


// ─── ARQUITECTURA OFICIAL DE REGLAS DE NEGOCIO (MAPA JC) ─────────────────

// [PUNTOS 7, 8, 9]: Motor de envío Meta con soporte de variables dinámicas
async function sendWATemplate(phone, templateName, params, languageCode = 'es') {
  const token = (process.env.WA_TOKEN || '').trim(), phoneId = (process.env.WA_PHONE_ID || '').trim();
  if (!token || !phoneId || !phone) return false;

  let components = [];
  if (params && params.length > 0) {
    components = [{
      type: 'body',
      parameters: params.map(p => ({ type: 'text', text: String(p || '') }))
    }];
  }
  const pClean = String(phone).replace(/\D/g, '');
  const templateBody = { name: templateName, language: { code: languageCode } };
  if (components.length > 0) templateBody.components = components;
  const res = await fetch(`https://graph.facebook.com/v19.0/${phoneId}/messages`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: pClean, type: 'template', template: templateBody })
  });
  if (!res.ok) console.error(`[META ERR ${templateName}]:`, await res.text());
  return res.ok;
}

// [PUNTO 9]: Disparo manual por botón verde desde el CRM
app.post('/api/leads/:id/send-template', auth(), async (req, res) => {
  try {
    const templateName = req.body.templateName || req.body.template;
    const params = req.body.params || req.body.variables || [];
    if (!templateName) return res.status(400).json({ error: 'Falta template' });
    const leads = await tRead(F.leads, req.tenant);
    const idx = leads.findIndex(x => x.id == req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Lead no encontrado' });
    const pClean = String(leads[idx].phone || '').replace(/\D/g, '');
    const ok = await sendWATemplate(pClean, templateName, params || []);
    if (ok) {
        leads[idx].chatHistory = leads[idx].chatHistory || [];
        leads[idx].chatHistory.push({ role: 'agent', content: `[META] Plantilla ${templateName} enviada manualmente`, ts: Date.now() });
        leads[idx].notes = leads[idx].notes || [];
        leads[idx].notes.push({ content: '📤 Plantilla WA enviada: ' + templateName, author: req.user.username, ts: Date.now() });
        leads[idx].lastInteraction = new Date().toISOString();
        await tWrite(F.leads, req.tenant, leads);
        return res.json({ ok: true, success: true });
    } else {
        return res.status(500).json({ error: 'Rechazo de Meta al disparar plantilla' });
    }
  } catch(e) { console.error('[SEND-TEMPLATE]', e.message); return res.status(500).json({ error: e.message }); }
});

// [PUNTOS 1 al 8]: Super-Cron Maestro de Lógica Comercial
setInterval(async () => {
  try {
    for (const t of TENANTS) {
      const leads = await tRead(F.leads, t);
      const users = await tRead(F.users, t);
      let changed = false;

      // nov-2026: toda esta reportería interna (lead nuevo, tasación, reserva vencida, SLA) se
      // notifica solo por push dentro de la app — se quita el envío por WhatsApp (ver alertStaff()).
      const admins = users.filter(u => u.role === 'admin');
      const avisarAdmins = async (title, txt) => { for(const a of admins) await alertStaff(t, a, title, txt); };

      for (const l of leads) {
        if (!l || FINAL_ST.has(l.status)) continue;
        const fCliente = l.phone ? String(l.phone).replace(/\D/g, '') : null;
        const vend = users.find(u => u.username === l.assignedTo);
        const ref = l.created_at || l.lastClientTs || l.lastInteraction || Date.now();
        const minsSinAtencion = businessMinutesBetween(ref, new Date());

        // [PUNTO 6]: Alerta Nuevo Lead — solo push (vendedor asignado + admins)
        if (!l.alertaNuevoSent && l.status === 'Nuevo') {
            l.alertaNuevoSent = true; changed = true;
            const title6 = '🆕 Nuevo Lead';
            const body6 = `${l.name || 'S/N'} — origen: ${l.source || 'Directo'} — interés: ${l.interest || 'No especificado'}`;
            if (vend) await alertStaff(t, vend, title6, body6);
            for (const a of admins) await alertStaff(t, a, title6, body6);
        }

        // [PUNTO 1]: Alerta Tasación — solo push (Solo Admins)
        if (!l.alertaTasSent && (l.source === 'Compramos tu auto' || (l.interest && l.interest.toLowerCase().includes('tasar')))) {
            l.alertaTasSent = true; changed = true;
            await avisarAdmins('🔔 Tasación solicitada', `El usuario [${l.name || 'S/N'}] solicitó tasar su vehículo.`);
        }

        // [PUNTO 2]: Alerta Reserva Vencida (3 días) — solo push (Staff + Admin)
        if ((l.status === 'Reserva' || l.status === 'Reservado') && !l.alertaReserva3d) {
            const dias = (Date.now() - new Date(l.reservadoAt || l.lastInteraction).getTime()) / (1000*60*60*24);
            if (dias >= 3) {
                l.alertaReserva3d = true; changed = true;
                const title2 = '⏰ Reserva vencida (3 días)';
                const body2 = `${l.name || 'S/N'}`;
                if (vend) await alertStaff(t, vend, title2, body2);
                for (const a of admins) await alertStaff(t, a, title2, body2);
            }
        }

        // SLA reactivado (nov-2026): avisos solo por push, nunca por WhatsApp. El rotativo de
        // reasignación (rrNext) ya filtra solo vendedores con rol 'vendedor' y estado Activo.
        if (enHorarioHabil()) {
          // [PUNTO 4]: Alerta SLA Riesgo (20 min sin atención -> Solo Vendedor)
          if (l.status === 'Nuevo' && !l.alertaSla20 && minsSinAtencion >= 20 && minsSinAtencion < 30) {
              l.alertaSla20 = true; changed = true;
              if (vend) await alertStaff(t, vend, '⚠️ SLA en riesgo (20 min sin atender)', `${l.name || 'S/N'}`);
          }

          // [PUNTO 5]: Alerta Reasignación (30 min -> Al NUEVO vendedor)
          // dic-2026: los leads de compra quedan fuera de la reasignacion. rrNext() solo
          // devuelve rol 'vendedor', asi que reasignar un lead de compra se lo quitaba a la
          // tasadora y lo mandaba al rotativo de ventas. Un lead de compra permanece siempre
          // con quien lo tenga asignado; el SLA de reasignacion solo corre para ventas.
          if (l.status === 'Nuevo' && !l.reasignado30 && minsSinAtencion >= 30 && !esLeadCompra(l) && !esLeadConect(l) && !esLeadConsignacion(l)) {
              l.reasignado30 = true; changed = true;
              const nextObj = await rrNext(t, l.assignedTo);
              if (nextObj && nextObj.username !== l.assignedTo) {
                  l.assignedTo = nextObj.username;
                  await alertStaff(t, nextObj, '🔄 Lead reasignado por SLA', `${l.name || 'S/N'} — interés: ${l.interest || 'No especificado'}`);
              }
          }
        }

        // [PUNTO 3]: Alerta Admin Sin atención (30 min sin atenderse -> Solo Admins) — solo push
        if (enHorarioHabil() && l.status === 'Nuevo' && !l.alertaAdminSin30 && minsSinAtencion >= 30) {
            l.alertaAdminSin30 = true; changed = true;
            for (const a of admins) await alertStaff(t, a, '🚨 Lead sin atención (30 min)', `${l.name || 'S/N'}`);
        }

        // [PUNTOS 7 y 8]: Automatización Sala de Espera (Plantillas Meta a Clientes)
        if (fCliente && l.sala_espera === true && !l.replied) {
            // Punto 7: saludo1 al entrar a sala de espera
            if (!l.saludo1_ts) {
                const ok = await sendWATemplate(fCliente, 'saludo1', [l.name || 'Estimado']);
                if (ok) {
                    l.saludo1_ts = Date.now(); changed = true;
                    l.chatHistory.push({ role: 'bot', content: '[META] saludo1 automático enviado', ts: Date.now() });
                }
            }
            // Punto 8: saludo2 a los 20 min de saludo1
            else if (l.saludo1_ts && !l.saludo2_ts && ((Date.now() - l.saludo1_ts)/60000) >= 20) {
                const ok = await sendWATemplate(fCliente, 'saludo2', [l.name || 'Estimado']);
                if (ok) {
                    l.saludo2_ts = Date.now(); changed = true;
                    l.chatHistory.push({ role: 'bot', content: '[META] saludo2 automático enviado', ts: Date.now() });
                }
            }
        }
      }
      if (changed) await tWrite(F.leads, t, leads);
    }
  } catch(e) { console.error('[CRON-MAESTRO-ERR]', e.message); }
}, 20000);
// ─────────────────────────────────────────────────────────────────────────


// ─── OPERACIÓN FORENSE DE RESCATE DE DATA ────────────────────────────────
app.get('/api/rescate', async (req, res) => {
    const fsP = require('fs').promises;
    const path = require('path');
    let reporte = {
        entorno: process.env.RENDER ? 'Nube Render' : 'Local',
        ruta_base_data: DATA,
        existe_data: fsSync.existsSync(DATA),
        archivos_detectados: [],
        backups_detectados: [],
        diagnostico_leads_json: null
    };

    try {
        if (fsSync.existsSync(DATA)) {
            const files = await fsP.readdir(DATA);
            for (const f of files) {
                const full = path.join(DATA, f);
                const st = await fsP.stat(full);
                if (st.isFile()) {
                    reporte.archivos_detectados.push({
                        archivo: f,
                        bytes: st.size,
                        ultima_modificacion: new Date(st.mtimeMs).toISOString()
                    });
                }
            }
        }

        const dirBak = path.join(DATA, 'backups');
        if (fsSync.existsSync(dirBak)) {
            const baks = await fsP.readdir(dirBak);
            for (const b of baks) {
                const st = await fsP.stat(path.join(dirBak, b));
                reporte.backups_detectados.push({
                    backup: b,
                    bytes: st.size,
                    ultima_modificacion: new Date(st.mtimeMs).toISOString()
                });
            }
        }

        const leadsPath = path.join(DATA, 'leads.json');
        if (fsSync.existsSync(leadsPath)) {
            const crudo = await fsP.readFile(leadsPath, 'utf8');
            try {
                const j = JSON.parse(crudo);
                reporte.diagnostico_leads_json = {
                    es_json_valido: true,
                    tenants_internos: Object.keys(j),
                    demo_automotora_leads: Array.isArray(j.demo_automotora) ? j.demo_automotora.length : 'Falta array'
                };
            } catch(e) { reporte.diagnostico_leads_json = 'CORRUPTO (No parsea como JSON)'; }
        } else {
            reporte.diagnostico_leads_json = 'NO EXISTE EL ARCHIVO LEADS.JSON';
        }
    } catch(e) { reporte.error_escaneo = e.message; }

    res.header('Content-Type', 'application/json');
    res.send(JSON.stringify(reporte, null, 2));
});
// ─────────────────────────────────────────────────────────────────────────


// ─── AUTO-CONVERTIDOR UNIVERSAL DE FORMATO DE BÓVEDA ─────────────────────
app.get('/api/curar-bd', async (req, res) => {
    const fsP = require('fs').promises;
    const path = require('path');
    const archivoFisico = path.join(DATA, 'leads.json');

    try {
        if (!fsSync.existsSync(archivoFisico)) {
            return res.status(404).json({ error: 'No se encontró el archivo leads.json en ' + DATA });
        }

        const crudo = await fsP.readFile(archivoFisico, 'utf8');
        let data = JSON.parse(crudo);
        let leadsRecuperados = [];

        // Escenario A: El JSON es un Array plano directo [ {...}, {...} ]
        if (Array.isArray(data)) {
            leadsRecuperados = data;
        } 
        // Escenario B: El JSON es un Object { "llave": [...] }
        else if (data && typeof data === 'object') {
            // Buscamos en todas las llaves internas acumulando cualquier lead vivo
            for (const key of Object.keys(data)) {
                if (Array.isArray(data[key])) {
                    leadsRecuperados = leadsRecuperados.concat(data[key]);
                }
            }
        }

        if (leadsRecuperados.length === 0) {
            return res.json({ error: 'El archivo existe y pesa, pero no se detectaron objetos de leads en su interior.' });
        }

        // Limpiamos duplicados por ID
        let unicos = [];
        let mapa = new Set();
        for (const l of leadsRecuperados) {
            if (l && l.id && !mapa.has(l.id)) {
                mapa.add(l.id);
                unicos.push(l);
            }
        }

        // CURA DEFINITIVA: Empaquetamos todo bajo la llave maestra 'demo_automotora'
        const bóvedaCurada = {
            "demo_automotora": unicos
        };

        const strLimpio = JSON.stringify(bóvedaCurada, null, 2);
        await fsP.writeFile(archivoFisico, strLimpio, 'utf8');
        await fsP.writeFile(path.join(DATA, 'leads_default.json'), strLimpio, 'utf8');

        return res.json({
            exito: true,
            mensaje: '🏆 ¡BASE DE DATOS CURADA Y RE-EMPAQUETADA CON ÉXITO!',
            leads_totales_restaurados: unicos.length,
            formato_implantado: 'demo_automotora'
        });
    } catch(e) {
        return res.status(500).json({ error: 'Error curando la base de datos: ' + e.message });
    }
});
// ─────────────────────────────────────────────────────────────────────────



// ─── VOLCADO NATIVO DE BÓVEDA (EXCLUSIVO GERENCIA / ADMIN) ───────────────

// ─────────────────────────────────────────────────────────────────────────


// ─── VOLCADO NATIVO DE BÓVEDA (SOLO GERENCIA / ADMIN) ────────────────────
app.get('/api/descarga-absoluta-jc', auth('admin'), (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    res.download(F.leads, 'RESPALDO_ABSOLUTO_SISTEMA.json');
});
// ─────────────────────────────────────────────────────────────────────────


// ─── AUTO-BACKUP HORARIO /var/data → /var/data/backups/ ──────────────────────
// Corre cada 1 hora. Guarda los últimos 24 archivos (= 24 horas de historia).
// No toca ningún archivo del disco principal, solo lee y comprime.
const BACKUP_DIR = require('path').join(DATA, 'backups');
if (!fsSync.existsSync(BACKUP_DIR)) fsSync.mkdirSync(BACKUP_DIR, { recursive: true });

async function runHourlyBackup() {
  try {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outFile = require('path').join(BACKUP_DIR, 'backup-' + ts + '.tar.gz');

    await new Promise((resolve, reject) => {
      const { spawn } = require('child_process');
      // Excluir la carpeta backups/ del propio backup para no crear recursión
      const tar = spawn('tar', ['--exclude=./backups', '-czf', outFile, '-C', DATA, '.']);
      tar.stderr.on('data', d => console.error('[BACKUP-AUTO]', d.toString().trim()));
      tar.on('close', code => code === 0 ? resolve() : reject(new Error('tar exit ' + code)));
    });

    const stat = fsSync.statSync(outFile);
    console.log('[BACKUP-AUTO] OK:', require('path').basename(outFile), '-', Math.round(stat.size / 1024) + 'KB');

    // Rotar: eliminar backups más viejos de 24
    const MAX_BACKUPS = 24;
    const files = fsSync.readdirSync(BACKUP_DIR)
      .filter(f => f.startsWith('backup-') && f.endsWith('.tar.gz'))
      .map(f => ({ name: f, mtime: fsSync.statSync(require('path').join(BACKUP_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);

    if (files.length > MAX_BACKUPS) {
      const toDelete = files.slice(MAX_BACKUPS);
      toDelete.forEach(f => {
        fsSync.unlinkSync(require('path').join(BACKUP_DIR, f.name));
        console.log('[BACKUP-AUTO] Rotado (eliminado):', f.name);
      });
    }
  } catch(e) {
    console.error('[BACKUP-AUTO] Error:', e.message);
  }
}

// Primer backup al arrancar (5 min después para no solapar con seed)
setTimeout(runHourlyBackup, 5 * 60 * 1000);
// Luego cada 1 hora
setInterval(runHourlyBackup, 60 * 60 * 1000);
// ─────────────────────────────────────────────────────────────────────────────

app.listen(PORT,()=>{console.log(`🚀 FunnelOS :${PORT} | SLA_GREEN=${SLA_GREEN} SLA_REASSIGN=${SLA_REASSIGN} SLA_YELLOW=${SLA_YELLOW}`);console.log('[TZ-CHECK] Node:',process.version,'| TZ env:',process.env.TZ,'| Santiago ahora:',_santiagoNowString(),'| enHorarioHabil():',enHorarioHabil());seed().catch(console.error);});
