# -*- coding: utf-8 -*-
# patch_prospeccion_dic2026.py — Pestana "Prospeccion": antesala del lead
#
#   Bandeja de contacto en frio alimentada por la extraccion nocturna de Mercado Libre
#   y Chileautos. El registro NO es lead: no entra al pipeline, no dispara SLA y no
#   ensucia la analitica por canal. Recien al convertirlo nace el lead.
#
#   Reglas definidas con JC (21-dic-2026):
#     - Al convertir, el lead queda asignado al ejecutivo que lo trabajo (no al rotativo).
#     - El boton "Crear lead" se habilita con estado=contactado Y al menos un interes.
#     - Solo tenant demo_automotora (RMG). La clinica no lo ve.
#
#   Toca server.js y public/index.html. Uso:  python3 patch_prospeccion_dic2026.py
import io, os, shutil, time

BASE = os.path.dirname(os.path.abspath(__file__))
RUTA_JS = os.path.join(BASE, 'server.js')
RUTA_HTML = os.path.join(BASE, 'public', 'index.html')

js = io.open(RUTA_JS, encoding='utf-8').read();   js_orig = js
ht = io.open(RUTA_HTML, encoding='utf-8').read(); ht_orig = ht


def rep_js(viejo, nuevo, etiqueta):
    global js
    n = js.count(viejo)
    assert n == 1, 'ANCLA JS "%s": se esperaba 1 coincidencia, hay %d. Abortado sin escribir.' % (etiqueta, n)
    assert nuevo not in js, 'ANCLA JS "%s": el parche ya estaba aplicado. Abortado.' % etiqueta
    js = js.replace(viejo, nuevo, 1)
    print('  ok  ' + etiqueta)


def rep_ht(viejo, nuevo, etiqueta):
    global ht
    n = ht.count(viejo)
    assert n == 1, 'ANCLA HTML "%s": se esperaba 1 coincidencia, hay %d. Abortado sin escribir.' % (etiqueta, n)
    assert nuevo not in ht, 'ANCLA HTML "%s": el parche ya estaba aplicado. Abortado.' % etiqueta
    ht = ht.replace(viejo, nuevo, 1)
    print('  ok  ' + etiqueta)


print('Parche Prospeccion — server.js + public/index.html')

# ================================================================ SERVER 1/3: archivo de datos
rep_js(
"rr:path.join(DATA,'rr.json'),spend:path.join(DATA,'spend.json')};",
"rr:path.join(DATA,'rr.json'),spend:path.join(DATA,'spend.json'),prospeccion:path.join(DATA,'prospeccion.json')};",
'1/8  F.prospeccion')

# ================================================================ SERVER 2/3: constantes
rep_js(
"const TENANTS=['demo_automotora','demo_clinica'];",
"const TENANTS=['demo_automotora','demo_clinica'];\n"
"// dic-2026: Prospeccion es la antesala del lead. Por ahora solo RMG.\n"
"const PROSPECCION_TENANTS=['demo_automotora'];\n"
"const prospOn=t=>PROSPECCION_TENANTS.includes(t);\n"
"const INTERESES_PROSP=['vender','consignar','comprar','permuta','buscar','no_interesado'];\n"
"const ESTADOS_PROSP=['sin_contactar','contactado','no_contesta','rellamar','descartado'];\n"
"const solodig=s=>String(s==null?'':s).replace(/\\D/g,'');",
'2/8  constantes de prospeccion')

# ================================================================ SERVER 3/3: endpoints
ENDPOINTS = """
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
  if(req.query.pendientes==='1')out=out.filter(p=>!p.leadId&&p.estado!=='descartado');
  res.json(out);
});

// Carga masiva desde la planilla nocturna. Deduplica por telefono contra prospeccion
// y contra leads: el mismo dueno aparece en los dos portales y en dias distintos.
app.post('/api/prospeccion/import',auth('admin','supervisor'),async(req,res)=>{
  if(!prospGuard(req,res))return;
  const filas=Array.isArray(req.body&&req.body.filas)?req.body.filas:null;
  if(!filas)return res.status(400).json({error:'Falta filas[]'});
  const prosp=await tRead(F.prospeccion,req.tenant);
  const leads=await tRead(F.leads,req.tenant);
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
  await tWrite(F.prospeccion,req.tenant,prosp);
  console.log('[PROSPECCION] import: '+nuevos+' nuevos, '+dup+' duplicados, '+sinTel+' sin telefono');
  res.json({ok:true,nuevos:nuevos,duplicados:dup,sinTelefono:sinTel,total:prosp.length});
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

"""
rep_js(
"app.post('/api/leads/manual', auth('admin','vendedor','supervisor','tasador'),async (req, res) => {",
ENDPOINTS + "app.post('/api/leads/manual', auth('admin','vendedor','supervisor','tasador'),async (req, res) => {",
'3/8  endpoints /api/prospeccion')

# ================================================================ HTML 1/5: boton de menu
rep_ht(
'<button data-view="rmgparts" id="navRmgParts"',
'<button data-view="prospeccion" id="navProspeccion" style="background:#f1f5f9;color:#0f172a;font-weight:700">\U0001F4DE Prospecci\u00f3n</button>'
'<button data-view="rmgparts" id="navRmgParts"',
'4/8  boton de menu')

# ================================================================ HTML 2/5: permisos de menu
rep_ht(
"'conect':['navConect'],",
"'conect':['navConect'],'prospeccion':['navProspeccion'],",
'5/8  permisos del modulo')

# ================================================================ HTML 3/5: seccion de la vista
VISTA = """<section id="view-prospeccion" class="view">
<div class="st" style="color:#0f172a;margin-bottom:4px">\U0001F4DE Prospecci\u00f3n \u2014 antesala del lead</div>
<div style="font-size:11.5px;color:#64748b;margin-bottom:10px">Contactos en fr\u00edo de la extracci\u00f3n nocturna. Todav\u00eda no son leads: no entran al pipeline ni al SLA.</div>
<div id="prospResumen" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px"></div>
<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">
  <select id="prospFEstado" onchange="renderProspeccion()" style="padding:6px 10px;border-radius:8px;border:1px solid #cbd5e1;font-family:inherit;font-size:12px">
    <option value="">Todos los estados</option><option value="sin_contactar">Sin contactar</option><option value="contactado">Contactado</option>
    <option value="no_contesta">No contesta</option><option value="rellamar">Rellamar</option><option value="descartado">Descartado</option>
  </select>
  <select id="prospFPortal" onchange="renderProspeccion()" style="padding:6px 10px;border-radius:8px;border:1px solid #cbd5e1;font-family:inherit;font-size:12px">
    <option value="">Todos los portales</option><option value="Mercado Libre">Mercado Libre</option><option value="Chileautos">Chileautos</option>
  </select>
  <label style="font-size:12px;color:#334155;display:flex;align-items:center;gap:5px"><input type="checkbox" id="prospFMios" onchange="renderProspeccion()"> Solo los m\u00edos</label>
  <input id="prospBuscar" oninput="renderProspeccion()" placeholder="Buscar veh\u00edculo, comuna o tel\u00e9fono" style="padding:6px 10px;border-radius:8px;border:1px solid #cbd5e1;font-family:inherit;font-size:12px;min-width:230px">
  <button onclick="prospAbrirImport()" style="margin-left:auto;background:linear-gradient(135deg,#0B1F3A,#0F7AE5);color:#fff;border:none;border-radius:8px;padding:7px 14px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">\u2191 Cargar planilla</button>
</div>
<div id="prospTabla"></div>
</section>
<div id="prospModal" style="display:none;position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:9000;align-items:center;justify-content:center">
  <div style="background:#fff;border-radius:12px;max-width:620px;width:92%;max-height:88vh;overflow:auto;padding:20px">
    <div id="prospModalBody"></div>
  </div>
</div>
<div id="prospImport" style="display:none;position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:9000;align-items:center;justify-content:center">
  <div style="background:#fff;border-radius:12px;max-width:620px;width:92%;padding:20px">
    <div class="st" style="margin-bottom:6px">Cargar planilla de prospecci\u00f3n</div>
    <div style="font-size:11.5px;color:#64748b;margin-bottom:10px">Pega el CSV exportado desde la planilla, o elige el archivo. Encabezados esperados: Veh\u00edculo, Precio, A\u00f1o, Km, Comuna, Tel\u00e9fono, Portal, Aviso. Los tel\u00e9fonos repetidos contra prospecci\u00f3n o leads se descartan solos.</div>
    <input type="file" id="prospFile" accept=".csv,text/csv" onchange="prospLeerArchivo(event)" style="margin-bottom:8px;font-size:12px">
    <textarea id="prospCsv" rows="9" placeholder="Veh\u00edculo,Precio,A\u00f1o,Km,Comuna,Tel\u00e9fono,Portal,Aviso" style="width:100%;font-family:ui-monospace,monospace;font-size:11.5px;border:1px solid #cbd5e1;border-radius:8px;padding:8px"></textarea>
    <div id="prospImportMsg" style="font-size:12px;margin-top:8px;color:#334155"></div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:12px">
      <button onclick="document.getElementById('prospImport').style.display='none'" style="background:#e2e8f0;border:none;border-radius:8px;padding:8px 14px;font-size:12px;cursor:pointer;font-family:inherit">Cancelar</button>
      <button onclick="prospImportar()" style="background:#0F7AE5;color:#fff;border:none;border-radius:8px;padding:8px 14px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">Importar</button>
    </div>
  </div>
</div>
"""
rep_ht(
'<section id="view-compras" class="view">',
VISTA + '<section id="view-compras" class="view">',
'6/8  seccion de la vista')

# ================================================================ HTML 4/5: router
rep_ht(
"else if(view==='inventario'){await renderInventario();}",
"else if(view==='inventario'){await renderInventario();}else if(view==='prospeccion'){await cargarProspeccion();}",
'7/8  router de la vista')

# ================================================================ HTML 5/5: logica
LOGICA = """<script>
/* ── Prospeccion (dic-2026) ─────────────────────────────────
   Antesala del lead. P es el cache en memoria; todo lo demas pega contra
   /api/prospeccion. El boton de crear lead se habilita solo con estado
   contactado + al menos un interes, que es la regla acordada con JC. */
var PROSP=[];
var PROSP_INTERESES={vender:'Nos vende su auto',consignar:'Consignar',comprar:'Comprar del patio',permuta:'Permuta',buscar:'Busca otro auto (Conect)',no_interesado:'No interesado'};
var PROSP_ESTADOS={sin_contactar:'Sin contactar',contactado:'Contactado',no_contesta:'No contesta',rellamar:'Rellamar',descartado:'Descartado'};
var PROSP_COLOR={sin_contactar:'#64748b',contactado:'#059669',no_contesta:'#d97706',rellamar:'#0F7AE5',descartado:'#94a3b8'};

function prospMiles(n){n=Number(n)||0;return n?'$'+n.toLocaleString('es-CL'):'\u2014';}
function prospListo(p){return p.estado==='contactado'&&Array.isArray(p.interes)&&p.interes.length>0;}

async function cargarProspeccion(){
  try{
    PROSP=await api('GET','/api/prospeccion');
    var r=await api('GET','/api/prospeccion/resumen');
    var box=document.getElementById('prospResumen');
    var chip=function(t,v,c){return '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:6px 12px;font-size:11.5px"><span style="color:#64748b">'+t+'</span> <b style="color:'+c+'">'+v+'</b></div>';};
    box.innerHTML=chip('Total',r.total,'#0f172a')+chip('Sin contactar',r.sin_contactar,'#64748b')+chip('Contactados',r.contactado,'#059669')+chip('Rellamar',r.rellamar,'#0F7AE5')+chip('Convertidos a lead',r.convertidos,'#0B1F3A');
    renderProspeccion();
  }catch(e){document.getElementById('prospTabla').innerHTML='<div style="padding:20px;color:#dc2626">No se pudo cargar: '+e.message+'</div>';}
}

function renderProspeccion(){
  var fe=document.getElementById('prospFEstado').value;
  var fp=document.getElementById('prospFPortal').value;
  var mios=document.getElementById('prospFMios').checked;
  var q=(document.getElementById('prospBuscar').value||'').toLowerCase();
  var yo=(S.user&&S.user.username)||'';
  var rows=PROSP.filter(function(p){
    if(fe&&p.estado!==fe)return false;
    if(fp&&p.portal!==fp)return false;
    if(mios&&p.ejecutivo!==yo)return false;
    if(q){var s=((p.vehiculo||'')+' '+(p.comuna||'')+' '+(p.telefono||'')).toLowerCase();if(s.indexOf(q)===-1)return false;}
    return true;
  });
  if(!rows.length){document.getElementById('prospTabla').innerHTML='<div style="padding:28px;text-align:center;color:#64748b;font-size:12.5px">No hay registros con esos filtros.</div>';return;}
  var h='<table style="width:100%;border-collapse:collapse;font-size:12px"><thead><tr style="background:#f1f5f9;text-align:left">'
   +'<th style="padding:8px">Veh\u00edculo</th><th style="padding:8px">A\u00f1o</th><th style="padding:8px">Km</th><th style="padding:8px">Publicado</th>'
   +'<th style="padding:8px">Comuna</th><th style="padding:8px">Portal</th><th style="padding:8px">Estado</th><th style="padding:8px">Ejecutivo</th><th style="padding:8px"></th></tr></thead><tbody>';
  rows.slice(0,400).forEach(function(p){
    var badge='<span style="background:'+PROSP_COLOR[p.estado]+'22;color:'+PROSP_COLOR[p.estado]+';padding:2px 8px;border-radius:20px;font-size:11px;font-weight:700">'+(PROSP_ESTADOS[p.estado]||p.estado)+'</span>';
    var lead=p.leadId?'<span style="color:#059669;font-weight:700">\u2713 Lead</span>':'';
    h+='<tr style="border-bottom:1px solid #e2e8f0;cursor:pointer" onclick="prospAbrir(\\''+p.id+'\\')">'
      +'<td style="padding:8px"><b>'+(p.vehiculo||'\u2014')+'</b> '+lead+'</td>'
      +'<td style="padding:8px">'+(p.anno||'\u2014')+'</td>'
      +'<td style="padding:8px">'+((p.km||0).toLocaleString('es-CL'))+'</td>'
      +'<td style="padding:8px">'+prospMiles(p.precioPublicado)+'</td>'
      +'<td style="padding:8px">'+(p.comuna||'\u2014')+'</td>'
      +'<td style="padding:8px">'+(p.portal||'\u2014')+'</td>'
      +'<td style="padding:8px">'+badge+'</td>'
      +'<td style="padding:8px">'+(p.ejecutivo||'<span style="color:#94a3b8">libre</span>')+'</td>'
      +'<td style="padding:8px;color:#0F7AE5">abrir \u203a</td></tr>';
  });
  h+='</tbody></table>';
  if(rows.length>400)h+='<div style="padding:10px;color:#64748b;font-size:11.5px">Mostrando 400 de '+rows.length+'. Filtra para ver el resto.</div>';
  document.getElementById('prospTabla').innerHTML=h;
}

function prospAbrir(id){
  var p=PROSP.find(function(x){return x.id===id;});if(!p)return;
  var yo=(S.user&&S.user.username)||'';
  var ints=Object.keys(PROSP_INTERESES).map(function(k){
    var on=(p.interes||[]).indexOf(k)!==-1;
    return '<label style="display:inline-flex;align-items:center;gap:5px;margin:0 10px 6px 0;font-size:12px"><input type="checkbox" data-int="'+k+'" '+(on?'checked':'')+'> '+PROSP_INTERESES[k]+'</label>';
  }).join('');
  var bit=(p.bitacora||[]).slice().reverse().map(function(b){
    return '<div style="border-left:2px solid #e2e8f0;padding:4px 0 4px 10px;margin-bottom:6px"><div style="font-size:11.5px"><b>'+b.resultado+'</b> \u2014 '+b.autor+'</div>'
      +(b.nota?'<div style="font-size:11.5px;color:#475569">'+b.nota+'</div>':'')
      +'<div style="font-size:10.5px;color:#94a3b8">'+new Date(b.ts).toLocaleString('es-CL')+'</div></div>';
  }).join('')||'<div style="font-size:11.5px;color:#94a3b8">Sin llamados registrados.</div>';
  var estados=Object.keys(PROSP_ESTADOS).map(function(k){return '<option value="'+k+'" '+(p.estado===k?'selected':'')+'>'+PROSP_ESTADOS[k]+'</option>';}).join('');
  var listo=prospListo(p);
  document.getElementById('prospModalBody').innerHTML=
    '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px">'
    +'<div><div class="st">'+(p.vehiculo||'Prospecto')+'</div>'
    +'<div style="font-size:11.5px;color:#64748b">'+(p.anno||'')+' \u00b7 '+((p.km||0).toLocaleString('es-CL'))+' km \u00b7 '+(p.comuna||'')+' \u00b7 '+(p.portal||'')+'</div></div>'
    +'<button onclick="document.getElementById(\\'prospModal\\').style.display=\\'none\\'" style="background:none;border:none;font-size:20px;cursor:pointer;color:#94a3b8">\u00d7</button></div>'
    +'<div style="display:flex;gap:16px;flex-wrap:wrap;margin:12px 0;font-size:12.5px">'
    +'<div><span style="color:#64748b">Publicado</span><br><b>'+prospMiles(p.precioPublicado)+'</b></div>'
    +'<div><span style="color:#64748b">Tel\u00e9fono</span><br><b>'+(p.telefono||'\u2014')+'</b> <a href="https://wa.me/'+(p.telefono||'')+'" target="_blank" style="color:#059669;text-decoration:none">WhatsApp</a></div>'
    +(p.linkAviso?'<div><span style="color:#64748b">Aviso</span><br><a href="'+p.linkAviso+'" target="_blank" style="color:#0F7AE5">Ver publicaci\u00f3n</a></div>':'')
    +'<div><span style="color:#64748b">Ejecutivo</span><br><b>'+(p.ejecutivo||'libre')+'</b></div></div>'
    +(p.ejecutivo?'':'<button onclick="prospTomar(\\''+p.id+'\\')" style="background:#0B1F3A;color:#fff;border:none;border-radius:8px;padding:7px 14px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit;margin-bottom:12px">Tomar el caso</button>')
    +'<hr style="border:none;border-top:1px solid #e2e8f0;margin:12px 0">'
    +'<div style="font-size:11px;text-transform:uppercase;color:#64748b;letter-spacing:.4px;margin-bottom:6px">Registrar llamado</div>'
    +'<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">'
    +'<select id="prospBitRes" style="padding:6px 10px;border-radius:8px;border:1px solid #cbd5e1;font-size:12px;font-family:inherit">'
    +'<option>Contest\u00f3</option><option>No contesta</option><option>N\u00famero equivocado</option><option>Pidi\u00f3 rellamar</option><option>Ya vendi\u00f3</option><option>No le interesa</option></select>'
    +'<input id="prospBitNota" placeholder="Nota del llamado" style="flex:1;min-width:200px;padding:6px 10px;border-radius:8px;border:1px solid #cbd5e1;font-size:12px;font-family:inherit">'
    +'<button onclick="prospBitacora(\\''+p.id+'\\')" style="background:#0F7AE5;color:#fff;border:none;border-radius:8px;padding:6px 14px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">Agregar</button></div>'
    +'<div style="max-height:150px;overflow:auto;margin-bottom:12px">'+bit+'</div>'
    +'<div style="font-size:11px;text-transform:uppercase;color:#64748b;letter-spacing:.4px;margin-bottom:6px">Inter\u00e9s</div>'
    +'<div id="prospInts" style="margin-bottom:10px">'+ints+'</div>'
    +'<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;margin-bottom:14px">'
    +'<div><div style="font-size:11px;color:#64748b;margin-bottom:3px">Estado</div><select id="prospEstado" style="padding:6px 10px;border-radius:8px;border:1px solid #cbd5e1;font-size:12px;font-family:inherit">'+estados+'</select></div>'
    +'<div><div style="font-size:11px;color:#64748b;margin-bottom:3px">Precio que pide</div><input id="prospPretendido" value="'+(p.precioPretendido||'')+'" placeholder="0" style="width:130px;padding:6px 10px;border-radius:8px;border:1px solid #cbd5e1;font-size:12px;font-family:inherit"></div>'
    +'<button onclick="prospGuardar(\\''+p.id+'\\')" style="background:#e2e8f0;border:none;border-radius:8px;padding:7px 14px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">Guardar</button></div>'
    +(p.leadId
      ?'<div style="background:#ecfdf5;color:#065f46;padding:10px;border-radius:8px;font-size:12px">Ya convertido en el lead '+p.leadId+'.</div>'
      :'<button id="prospBtnLead" onclick="prospConvertir(\\''+p.id+'\\')" '+(listo?'':'disabled')+' style="width:100%;background:'+(listo?'linear-gradient(135deg,#0B1F3A,#0F7AE5)':'#cbd5e1')+';color:#fff;border:none;border-radius:8px;padding:11px;font-size:13px;font-weight:700;cursor:'+(listo?'pointer':'not-allowed')+';font-family:inherit">Crear lead</button>'
       +(listo?'':'<div style="font-size:11.5px;color:#94a3b8;margin-top:6px;text-align:center">Se habilita con el estado en Contactado y al menos un inter\u00e9s marcado.</div>'));
  document.getElementById('prospModal').style.display='flex';
}

async function prospTomar(id){
  try{await api('POST','/api/prospeccion/'+id+'/tomar');await cargarProspeccion();prospAbrir(id);}
  catch(e){alert(e.message);}
}
async function prospBitacora(id){
  var res=document.getElementById('prospBitRes').value;
  var nota=document.getElementById('prospBitNota').value;
  try{await api('POST','/api/prospeccion/'+id+'/bitacora',{resultado:res,nota:nota});await cargarProspeccion();prospAbrir(id);}
  catch(e){alert(e.message);}
}
async function prospGuardar(id){
  var ints=[];document.querySelectorAll('#prospInts input[data-int]').forEach(function(c){if(c.checked)ints.push(c.dataset.int);});
  var body={estado:document.getElementById('prospEstado').value,interes:ints,precioPretendido:document.getElementById('prospPretendido').value};
  try{await api('PATCH','/api/prospeccion/'+id,body);await cargarProspeccion();prospAbrir(id);}
  catch(e){alert(e.message);}
}
async function prospConvertir(id){
  if(!confirm('Crear el lead y asignarlo al ejecutivo que lo trabajo?'))return;
  try{var r=await api('POST','/api/prospeccion/'+id+'/convertir');
    document.getElementById('prospModal').style.display='none';
    await cargarProspeccion();
    alert('Lead '+r.leadId+' creado.');}
  catch(e){alert(e.message);}
}

function prospAbrirImport(){document.getElementById('prospImportMsg').innerHTML='';document.getElementById('prospImport').style.display='flex';}
function prospLeerArchivo(ev){
  var f=ev.target.files&&ev.target.files[0];if(!f)return;
  var r=new FileReader();r.onload=function(){document.getElementById('prospCsv').value=r.result;};r.readAsText(f);
}
function prospParseCsv(txt){
  var lineas=txt.replace(/\\r/g,'').split('\\n').filter(function(l){return l.trim();});
  if(lineas.length<2)return [];
  var corta=function(l){var o=[],c='',q=false;for(var i=0;i<l.length;i++){var ch=l[i];
    if(ch==='"'){q=!q;continue;}
    if(ch===','&&!q){o.push(c);c='';continue;}
    c+=ch;}o.push(c);return o.map(function(s){return s.trim();});};
  var cab=corta(lineas[0]).map(function(h){return h.toLowerCase();});
  var idx=function(){for(var i=0;i<arguments.length;i++){var k=cab.indexOf(arguments[i]);if(k!==-1)return k;}return -1;};
  var cV=idx('veh\u00edculo','vehiculo'),cP=idx('precio'),cA=idx('a\u00f1o','ano','anno'),cK=idx('km','kil\u00f3metros'),
      cC=idx('comuna'),cT=idx('tel\u00e9fono','telefono'),cPo=idx('portal'),cL=idx('aviso','link');
  var out=[];
  for(var i=1;i<lineas.length;i++){
    var f=corta(lineas[i]);
    out.push({vehiculo:cV>-1?f[cV]:'',precio:cP>-1?f[cP]:'',anno:cA>-1?f[cA]:'',km:cK>-1?f[cK]:'',
      comuna:cC>-1?f[cC]:'',telefono:cT>-1?f[cT]:'',portal:cPo>-1?f[cPo]:'',linkAviso:cL>-1?f[cL]:''});
  }
  return out;
}
async function prospImportar(){
  var txt=document.getElementById('prospCsv').value||'';
  var filas=prospParseCsv(txt);
  var msg=document.getElementById('prospImportMsg');
  if(!filas.length){msg.innerHTML='<span style="color:#dc2626">No se reconocieron filas. Revisa los encabezados.</span>';return;}
  msg.innerHTML='Importando '+filas.length+' filas\u2026';
  try{
    var r=await api('POST','/api/prospeccion/import',{filas:filas});
    msg.innerHTML='<span style="color:#059669">Listo: '+r.nuevos+' nuevos, '+r.duplicados+' duplicados descartados, '+r.sinTelefono+' sin tel\u00e9fono.</span>';
    document.getElementById('prospCsv').value='';
    await cargarProspeccion();
  }catch(e){msg.innerHTML='<span style="color:#dc2626">'+e.message+'</span>';}
}
</script>
"""
rep_ht('</body>', LOGICA + '</body>', '8/8  logica de prospeccion')

# ================================================================ escritura
assert js != js_orig, 'server.js: no hubo cambios. Abortado.'
assert ht != ht_orig, 'index.html: no hubo cambios. Abortado.'
ts = time.strftime('%Y%m%d_%H%M%S')
bak_js = RUTA_JS + '.bak_' + ts
bak_ht = RUTA_HTML + '.bak_' + ts
shutil.copy2(RUTA_JS, bak_js)
shutil.copy2(RUTA_HTML, bak_ht)
io.open(RUTA_JS, 'w', encoding='utf-8').write(js)
io.open(RUTA_HTML, 'w', encoding='utf-8').write(ht)

# read() devuelve {} y loguea [READ-ERROR] dos veces por cada lectura de un archivo que no
# existe. Se crea vacio para que el primer GET no ensucie los logs de Render.
RUTA_DATA = os.path.join(BASE, 'data', 'prospeccion.json')
if not os.path.exists(RUTA_DATA):
    io.open(RUTA_DATA, 'w', encoding='utf-8').write('{\n  "demo_automotora": []\n}\n')
    print('  ok  data/prospeccion.json creado')
else:
    print('  --  data/prospeccion.json ya existia, no se toca')

print('')
print('Respaldos: ' + os.path.basename(bak_js) + '  |  ' + os.path.basename(bak_ht))
print('server.js   +%d bytes' % (len(js) - len(js_orig)))
print('index.html  +%d bytes' % (len(ht) - len(ht_orig)))
print('')
print('Ahora:  node --check server.js')
