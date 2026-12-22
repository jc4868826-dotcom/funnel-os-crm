# -*- coding: utf-8 -*-
# patch_prospeccion_ingest_dic2026.py — que nadie suba archivos a mano
#
#   El correo de las 07:30 entrega un .xlsx y el importador del CRM lee CSV. En vez de
#   ensenarle a cuatro personas a convertir archivos todas las mananas, la extraccion
#   nocturna escribe directo en el CRM y el equipo solo abre la pestana.
#
#   Cambios:
#     1. La logica de importacion sale del endpoint y queda en prospIngestar(), para que
#        la use tanto la carga manual como la automatica. Antes estaba inline.
#     2. Endpoint nuevo POST /api/prospeccion/ingest, sin sesion: se autentica con la
#        cabecera X-Prospeccion-Key contra process.env.PROSPECCION_KEY.
#        - Si la variable no esta puesta en Render, responde 503 y no escribe nada:
#          asi un despliegue sin configurar no deja el endpoint abierto.
#        - Solo escribe prospectos, solo en los tenants de PROSPECCION_TENANTS.
#          No toca leads, usuarios ni configuracion.
#
#   El boton de "Cargar planilla" sigue existiendo para cargas manuales.
#
#   Requiere tener aplicado antes patch_prospeccion_dic2026.py
#   Uso:  python3 patch_prospeccion_ingest_dic2026.py
import io, os, shutil, time

RUTA = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'server.js')
src = io.open(RUTA, encoding='utf-8').read()
orig = src


def rep(viejo, nuevo, etiqueta):
    global src
    n = src.count(viejo)
    assert n == 1, 'ANCLA "%s": se esperaba 1 coincidencia, hay %d. Abortado sin escribir.' % (etiqueta, n)
    assert nuevo not in src, 'ANCLA "%s": el parche ya estaba aplicado. Abortado.' % etiqueta
    src = src.replace(viejo, nuevo, 1)
    print('  ok  ' + etiqueta)


print('Parche Prospeccion/ingest — ' + RUTA)

# ---------------------------------------------------------------- 1. funcion compartida
VIEJO_CUERPO = """app.post('/api/prospeccion/import',auth('admin','supervisor'),async(req,res)=>{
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
    const tel=solodig(f.telefono||f.Telefono||f['Tel\u00e9fono']);
    if(!tel){sinTel++;return;}
    if(vistos.has(tel)){dup++;return;}
    vistos.add(tel);
    prosp.unshift({
      id:'P'+Date.now()+'_'+Math.random().toString(36).slice(2,7),
      avisoId:f.avisoId||f['ID aviso']||'',
      portal:f.portal||f.Portal||'',
      vehiculo:f.vehiculo||f['Veh\u00edculo']||f.Vehiculo||'',
      precioPublicado:Number(solodig(f.precio||f.Precio))||0,
      anno:Number(f.anno||f['A\u00f1o']||f.Anno)||0,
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
  res.json({ok:true,nuevos:nuevos,duplicados:dup,sinTelefono:sinTel,total:prosp.length});"""

NUEVO_CUERPO = """// Importacion compartida: la usa la carga manual (con sesion) y la nocturna (con llave).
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
    const tel=solodig(f.telefono||f.Telefono||f['Tel\u00e9fono']);
    if(!tel){sinTel++;return;}
    if(vistos.has(tel)){dup++;return;}
    vistos.add(tel);
    prosp.unshift({
      id:'P'+Date.now()+'_'+Math.random().toString(36).slice(2,7),
      avisoId:f.avisoId||f['ID aviso']||'',
      portal:f.portal||f.Portal||'',
      vehiculo:f.vehiculo||f['Veh\u00edculo']||f.Vehiculo||'',
      precioPublicado:Number(solodig(f.precio||f.Precio))||0,
      anno:Number(f.anno||f['A\u00f1o']||f.Anno)||0,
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
  res.json(r);"""

rep(VIEJO_CUERPO, NUEVO_CUERPO, '1/1  prospIngestar() + POST /api/prospeccion/ingest')

# ---------------------------------------------------------------- escritura
assert src != orig, 'No hubo cambios. Abortado.'
bak = RUTA + '.bak_' + time.strftime('%Y%m%d_%H%M%S')
shutil.copy2(RUTA, bak)
io.open(RUTA, 'w', encoding='utf-8').write(src)
print('')
print('Respaldo: ' + os.path.basename(bak))
print('Escrito:  server.js  (+%d bytes)' % (len(src) - len(orig)))
print('')
print('Ahora:  node --check server.js')
print('Y en Render: agrega la variable de entorno PROSPECCION_KEY antes de desplegar.')
