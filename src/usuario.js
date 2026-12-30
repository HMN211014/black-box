/* Cuentas de usuario (correo + contraseña), tiempo de acceso y códigos canjeables para Black BOX.
   Los datos viven en D1 (binding DB). El progreso va a R2 (binding DATOS) y, si no está conectado, a D1.
   Las películas publicadas desde el panel viven en D1 (tablas publicados y meta). El KV (binding USUARIOS) solo se lee una vez para copiarlas.
   Ruta:  /api/usuario/registro | entrar | google | salir | yo | datos | canjear | pedir | pedidos | extras | compartir | push | pushquitar | admin */

import { avisarUsuario, asegurarPush, avisarAdmins, asegurarPushAdmin } from './push.js';

const enc = new TextEncoder();
const SESION_DIAS = 180;
const PRUEBA_DIAS = 0;
const DIA = 86400000;
const PLANES_OK = ['gratis', 'basico', 'plus', 'pedidos', 'distribuidor', 'admin'];
const PLANES_CON_PEDIDOS = ['plus', 'pedidos', 'distribuidor', 'admin'];
/* Plan Plus: solicitudes por mes (se reinician el día 1, hora de Ciudad de México = UTC-6). Distribuidores y «por pedido» no usan este cupo. */
const CUPO_PLUS = { movie: 5, tv: 2 };
function cupoPlus(acc, mios) {
  if (acc.plan !== 'plus') return null;
  const ahora = new Date(Date.now() - 6 * 36e5), inicio = Date.UTC(ahora.getUTCFullYear(), ahora.getUTCMonth(), 1, 6), sig = Date.UTC(ahora.getUTCFullYear(), ahora.getUTCMonth() + 1, 1, 6);
  const usados = t => mios.filter(x => x.tipo === t && x.estado !== 'rechazado' && Number(x.creado) >= inicio).length;
  return { peliculas: { usados: Math.min(usados('movie'), CUPO_PLUS.movie), max: CUPO_PLUS.movie }, series: { usados: Math.min(usados('tv'), CUPO_PLUS.tv), max: CUPO_PLUS.tv }, renueva: sig };
}
const PLANES_SIN_VENCE = ['gratis', 'distribuidor', 'admin'];          // planes cuyo tiempo nunca se acaba (no usan días)
const SIN_FIN = 4102444800000;                                // 1 de enero de 2100: fecha "infinita" que se guarda en vence
const ANUNCIOS_MAX = 10;
function telegramValido(valor) {
  try {
    const u = new URL(String(valor || '').trim());
    if (u.protocol !== 'https:' || !['t.me', 'telegram.me'].includes(u.hostname.toLowerCase()) || u.username || u.password || u.port || u.pathname === '/') return '';
    return u.href;
  } catch (e) { return ''; }
}
const LETRAS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

const json = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
});
/* Huella de una cuenta en la tabla de presencia: SHA-256 de (clave de admin + correo). En la tabla nunca se guarda el correo;
   el admin enlaza la actividad con cuentas conocidas (las que canjearon códigos) calculando la misma huella. */
const huellaCuenta = async (env, correo) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(env.ADMIN_CLAVE || '') + '\0' + correo))).slice(0, 16), x => x.toString(16).padStart(2, '0')).join('');
let presenciaTablas = null, presenciaLimpieza = 0;
function asegurarPresencia(db) {
  if (!presenciaTablas) presenciaTablas = db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS presencia (dispositivo TEXT NOT NULL, plataforma TEXT NOT NULL, usuario_hash TEXT, actividad INTEGER NOT NULL, PRIMARY KEY (dispositivo, plataforma)) WITHOUT ROWID'),
    db.prepare('CREATE INDEX IF NOT EXISTS presencia_actividad ON presencia (actividad)'),
    db.prepare('CREATE INDEX IF NOT EXISTS presencia_usuario ON presencia (usuario_hash, actividad)')
  ]).catch(e => { presenciaTablas = null; throw e; });
  return presenciaTablas;
}
let comentariosTabla = null;
function asegurarComentarios(db) {
  if (!comentariosTabla) comentariosTabla = db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS comentarios (id INTEGER PRIMARY KEY AUTOINCREMENT, correo TEXT, mensaje TEXT NOT NULL, creado INTEGER NOT NULL, atendido INTEGER NOT NULL DEFAULT 0, dispositivo_hash TEXT NOT NULL, respuesta TEXT, respondido INTEGER)'),
    db.prepare('CREATE INDEX IF NOT EXISTS comentarios_creado ON comentarios (creado DESC)'),
    db.prepare('CREATE INDEX IF NOT EXISTS comentarios_dispositivo ON comentarios (dispositivo_hash, creado)')
  ]).then(async () => {
    for (const sql of ['ALTER TABLE comentarios ADD COLUMN respuesta TEXT', 'ALTER TABLE comentarios ADD COLUMN respondido INTEGER']) {
      try { await db.prepare(sql).run(); } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    }
  }).catch(e => { comentariosTabla = null; throw e; });
  return comentariosTabla;
}
const b64 = buf => { let s = ''; new Uint8Array(buf).forEach(c => (s += String.fromCharCode(c))); return btoa(s); };
const deb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const b64url = buf => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const limpiarCorreo = x => String(x || '').trim().toLowerCase();
const normalizarNombreR2 = x => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const esVideoR2 = x => /\.(mp4|mkv|m3u8|webm|m4v|mov|avi|ts|mpd)$/i.test(String(x || ''));
const R2_INDEX_KV = 'blackbox:r2-media-index:v2';        // v2: cada archivo guarda su fecha de subida
const R2_MAX_HOY = 200;
const R2_AUDIO_MAX = 4, R2_MOOV_MAX = 8 * 1024 * 1024;
const BANNER_MAX = 12;

/* Banner principal elegido desde el panel: lista ordenada de { tmdb, tipo, titulo, poster }. Vacía = el banner sigue siendo al azar. */
function limpiarBanner(lista) {
  const out = [], vistos = new Set();
  (Array.isArray(lista) ? lista : []).forEach(x => {
    if (!x || out.length >= BANNER_MAX) return;
    const tmdb = Math.floor(Number(x.tmdb)) || 0, tipo = x.tipo === 'serie' ? 'serie' : 'pelicula', k = tipo + ':' + tmdb;
    if (tmdb <= 0 || vistos.has(k)) return;
    vistos.add(k);
    const poster = /^\/[A-Za-z0-9._-]{1,120}$/.test(String(x.poster || '')) ? String(x.poster) : '';
    out.push({ tmdb, tipo, titulo: String(x.titulo || '').trim().slice(0, 200), poster });
  });
  return out;
}

/* Anuncios del plan Gratis, elegidos desde el panel: { activo, items: [{ id, titulo, texto, imagen, enlace, boton }] }.
   Solo se muestran a las cuentas con plan Gratis. Si "activo" está apagado o no hay anuncios, el plan Gratis se ve sin publicidad. */
function limpiarAnuncios(v) {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  const url = x => { const s = String(x || '').trim(); return /^https:\/\/\S{4,1500}$/.test(s) ? s : ''; };
  const items = [], ids = new Set();
  (Array.isArray(o.items) ? o.items : []).forEach((x, i) => {
    if (!x || typeof x !== 'object' || items.length >= ANUNCIOS_MAX) return;
    const titulo = String(x.titulo || '').trim().slice(0, 80), texto = String(x.texto || '').trim().slice(0, 160);
    const imagen = url(x.imagen), enlace = url(x.enlace), boton = String(x.boton || '').trim().slice(0, 24);
    if (!titulo && !imagen) return;
    let id = String(x.id || '').replace(/[^\w-]/g, '').slice(0, 16) || 'a' + (i + 1);
    while (ids.has(id)) id += 'x';
    ids.add(id);
    items.push({ id, titulo, texto, imagen, enlace, boton, activo: x.activo !== false });
  });
  return { activo: o.activo === true, items, google: limpiarGoogle(o.google) };
}

/* Anuncios de Google (preparados, se activan desde el panel): AdSense en la web y AdMob dentro de la app.
   Los identificadores son públicos (van dentro de la página/app); aquí solo se validan para que no se guarde basura.
   "pruebas" (activado por defecto) usa anuncios de prueba: así nunca se hacen clics reales en tus propios anuncios. */
const GOOGLE_PRUEBA = { banner: 'ca-app-pub-3940256099942544/6300978111', intersticial: 'ca-app-pub-3940256099942544/1033173712' };
function limpiarGoogle(v) {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  const f = (x, re) => { const t = String(x || '').trim(); return re.test(t) ? t : ''; };
  return {
    activo: o.activo === true,
    pruebas: o.pruebas !== false,
    adsenseCliente: f(o.adsenseCliente, /^ca-pub-\d{10,20}$/),            // AdSense (web): ca-pub-1234567890123456
    adsenseSlot: f(o.adsenseSlot, /^\d{6,20}$/),                           // AdSense (web): número del bloque de anuncios
    admobBanner: f(o.admobBanner, /^ca-app-pub-\d{16}\/\d{6,12}$/),        // AdMob (app): ca-app-pub-1234567890123456/1234567890
    admobIntersticial: f(o.admobIntersticial, /^ca-app-pub-\d{16}\/\d{6,12}$/),
  };
}
/* Contenido de /ads.txt y /app-ads.txt: Google lo exige para pagar y para evitar anuncios falsos. Sale solo de los identificadores guardados. */
function adsTxtDe(g) {
  const pubs = new Set();
  if (g.adsenseCliente) pubs.add(g.adsenseCliente.replace(/^ca-/, ''));
  [g.admobBanner, g.admobIntersticial].forEach(u => { const m = /^ca-app-(pub-\d{16})\//.exec(u || ''); if (m) pubs.add(m[1]); });
  pubs.delete('pub-3940256099942544');                                    // el editor de los anuncios de prueba de Google no cuenta
  return [...pubs].map(p => 'google.com, ' + p + ', DIRECT, f08c47fec0942fa0').join('\n') + (pubs.size ? '\n' : '');
}

async function buscarArchivosR2(env, request, consulta, actualizar, desde, ultimos = 0, todos = false, offset = 0) {
  if (!env.DATOS) throw new Error('El binding DATOS de R2 no está conectado a este Worker.');
  const ahora = Date.now();
  let indice = null;
  if (!actualizar && env.USUARIOS) {
    try {
      const guardado = await env.USUARIOS.get(R2_INDEX_KV);
      const dato = guardado ? JSON.parse(guardado) : null;
      if (dato && Array.isArray(dato.items) && ahora - dato.actualizado < 300000) indice = dato;
    } catch (e) {}
  }
  if (!indice) {
    const items = []; let cursor = null, paginas = 0, parcial = false;
    do {
      const pagina = await env.DATOS.list(cursor ? { cursor, limit: 1000 } : { limit: 1000 });
      for (const objeto of pagina.objects || []) {
        if (esVideoR2(objeto.key)) items.push({ key: objeto.key, size: Number(objeto.size) || 0, subido: objeto.uploaded ? new Date(objeto.uploaded).getTime() || 0 : 0 });
      }
      paginas++;
      cursor = pagina.truncated ? pagina.cursor : null;
      if (cursor && paginas >= 20) parcial = true;
    } while (cursor && paginas < 20);
    indice = { items, actualizado: ahora, parcial };
    if (env.USUARIOS) {
      try { await env.USUARIOS.put(R2_INDEX_KV, JSON.stringify(indice), { expirationTtl: 300 }); } catch (e) {}
    }
  }

  let base = String(env.R2_PUBLIC_BASE || '').trim();
  if (base && !base.endsWith('/')) base += '/';
  if (!base) {
    const assets = await env.ASSETS.fetch(new Request(new URL('/index.html', request.url)));
    const html = await assets.text();
    const encontrado = html.match(/https:\/\/pub-[a-z0-9-]+\.r2\.dev\//i);
    if (encontrado) base = encontrado[0];
  }
  if (!base) throw new Error('No pude identificar el dominio público de R2 para construir los enlaces.');

  const q = normalizarNombreR2(consulta);
  const aItem = x => ({ nombre: x.key.split('/').pop(), key: x.key, size: x.size, subido: x.subido || 0, url: base + x.key.split('/').map(encodeURIComponent).join('/') });
  if (ultimos > 0) {    // los N archivos más recientes del bucket, sin importar el día en que se subieron (también los de dentro de carpetas)
    const items = indice.items.filter(x => (x.subido || 0) > 0).sort((a, b) => b.subido - a.subido).slice(0, Math.min(ultimos, R2_MAX_HOY)).map(aItem);
    return { items, ultimos: true, actualizado: indice.actualizado, parcial: !!indice.parcial };
  }
  if (desde > 0) {      // archivos agregados desde esa hora (el panel manda el inicio del día), también los de dentro de carpetas
    const items = indice.items.filter(x => (x.subido || 0) >= desde).sort((a, b) => (b.subido || 0) - (a.subido || 0)).slice(0, R2_MAX_HOY).map(aItem);
    return { items, hoy: true, actualizado: indice.actualizado, parcial: !!indice.parcial };
  }
  if (todos) {
    const total = indice.items.length, inicio = Math.max(0, Math.floor(Number(offset)) || 0);
    const items = indice.items.slice(inicio, inicio + R2_AUDIO_MAX).map(aItem);
    return { items, total, siguiente: inicio + items.length, actualizado: indice.actualizado, parcial: !!indice.parcial };
  }
  if (q.length < 2) throw new Error('Escribe al menos dos caracteres para buscar en R2.');
  const items = indice.items.filter(x => normalizarNombreR2(x.key).includes(q))
    .sort((a, b) => normalizarNombreR2(a.key).indexOf(q) - normalizarNombreR2(b.key).indexOf(q) || a.key.length - b.key.length)
    .slice(0, 50)
    .map(aItem);
  return { items, hoy: false, actualizado: indice.actualizado, parcial: !!indice.parcial };
}

/* Inspecciona el contenedor MP4 sin descargar el video completo. AAC (mp4a) es el perfil esperado por el reproductor web/app. */
async function analizarAudioR2(env, key, size) {
  const ext = /\.([^.]+)$/.exec(key), formato = (ext && ext[1] || '').toLowerCase();
  if (!['mp4', 'm4v', 'mov'].includes(formato)) return { estado: 'sin_datos', codec: 'No inspeccionado', detalle: 'No se pudo identificar el audio; se omite como compatible.' };
  const rango = async (offset, length) => {
    const r = await env.DATOS.get(key, { range: { offset, length } });
    return r ? new Uint8Array(await r.arrayBuffer()) : null;
  };
  const u32 = (a, p) => a && p >= 0 && p + 4 <= a.length ? new DataView(a.buffer, a.byteOffset, a.byteLength).getUint32(p) : 0;
  const cajas = (a, inicio, fin) => {
    const out = []; let p = inicio;
    while (p + 8 <= fin) {
      let n = u32(a, p); const tipo = String.fromCharCode(a[p+4],a[p+5],a[p+6],a[p+7]); let cab = 8;
      if (n === 1) { if (p + 16 > fin) break; const hi=u32(a,p+8), lo=u32(a,p+12); n=hi*4294967296+lo; cab=16; }
      else if (n === 0) n = fin - p;
      if (!Number.isSafeInteger(n) || n < cab || p + n > fin) break;
      out.push({ tipo, inicio: p + cab, fin: p + n, caja: p, tam: n }); p += n;
    }
    return out;
  };
  let moov = null, pos = 0, intentos = 0;
  // Cada llamada a R2 cuenta como subrequest del Worker. Limita la inspección para dejar margen a list/KV/assets.
  while (pos + 8 <= size && intentos++ < 5) {
    const h = await rango(pos, 16); if (!h || h.length < 8) break;
    let n = u32(h,0), cab=8; const tipo=String.fromCharCode(h[4],h[5],h[6],h[7]);
    if (n===1) { if(h.length<16) break; n=u32(h,8)*4294967296+u32(h,12); cab=16; }
    else if(n===0) n=size-pos;
    if (!Number.isSafeInteger(n) || n < cab || pos+n > size) break;
    if (tipo==='moov') { if(n>R2_MOOV_MAX) return {estado:'sin_datos',codec:'Sin datos',detalle:'No se pudo leer el índice de audio; se omite como compatible.'}; moov=await rango(pos,n); break; }
    pos += n;
  }
  if (!moov) return { estado: 'sin_datos', codec: 'Sin datos', detalle: 'No se pudo leer el índice de audio; se omite como compatible.' };
  const raices=cajas(moov,0,moov.length), m=raices.find(x=>x.tipo==='moov');
  if(!m) return {estado:'sin_datos',codec:'Sin datos',detalle:'No se pudo identificar el audio; se omite como compatible.'};
  const pistas=[];
  for(const tr of cajas(moov,m.inicio,m.fin).filter(x=>x.tipo==='trak')) {
    const md=cajas(moov,tr.inicio,tr.fin).find(x=>x.tipo==='mdia'); if(!md) continue;
    const mc=cajas(moov,md.inicio,md.fin), hd=mc.find(x=>x.tipo==='hdlr'), mi=mc.find(x=>x.tipo==='minf');
    if(!hd || hd.fin-hd.inicio<12 || String.fromCharCode(...moov.slice(hd.inicio+8,hd.inicio+12))!=='soun' || !mi) continue;
    const st=cajas(moov,mi.inicio,mi.fin).find(x=>x.tipo==='stbl'); if(!st) continue;
    const sd=cajas(moov,st.inicio,st.fin).find(x=>x.tipo==='stsd'); if(!sd) continue;
    const entradas=cajas(moov,sd.inicio+8,sd.fin);
    entradas.forEach(x=>pistas.push(x.tipo));
  }
  if(!pistas.length) return {estado:'sin_datos',codec:'Sin datos',detalle:'No se pudo identificar el audio; se omite como compatible.'};
  const unicos=[...new Set(pistas)], probable=unicos.every(x=>x==='mp4a');
  const nombres={mp4a:'AAC (mp4a)', 'ac-3':'Dolby Digital (AC-3)','ec-3':'Dolby Digital Plus (E-AC-3)',Opus:'Opus',alac:'Apple Lossless (ALAC)',fLaC:'FLAC',enca:'Audio cifrado (enca)',samr:'AMR',sawb:'AMR-WB'};
  const codec=unicos.map(x=>nombres[x]||x).join(', ');
  if(probable) return {estado:'probable',codec,detalle:'AAC probable; compatible con el reproductor web.'};
  const webCompatibles=new Set(['Opus','fLaC','mp3 ','mp3']);
  if(unicos.every(x=>webCompatibles.has(x))) return {estado:'compatible',codec,detalle:'Codec compatible con reproducción web.'};
  return {estado:'riesgo',codec,detalle:'Codec detectado que puede no ser compatible con reproducción web.'};
}

async function buscarAudioR2(env, request, consulta, todos = false, offset = 0, actualizar = true) {
  // El primer lote reconstruye el índice de R2; los siguientes usan ese índice mientras se recorre el bucket.
  const j=await buscarArchivosR2(env,request,consulta,actualizar,0,0, todos, offset), items=j.items||[];
  const cola=items.slice(0,R2_AUDIO_MAX), revisados=new Array(cola.length); let cursor=0;
  const trabajador=async()=>{ while(cursor<cola.length){const i=cursor++,x=cola[i]; let audio; try{audio=await analizarAudioR2(env,x.key,x.size);}catch(e){audio={estado:'sin_datos',codec:'Sin datos',detalle:'No se pudo leer el audio; se omite como compatible.'};} revisados[i]={...x,audio};} };
  await Promise.all(Array.from({length:Math.min(5,cola.length)},trabajador));
  return { ...j, items: revisados, analizados: revisados.length };
}

async function descargarArchivo(env, request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Método no permitido.' }, 405, { Allow: 'GET, HEAD' });
  const solicitada = new URL(request.url).searchParams.get('url') || '';
  let destino; try { destino = new URL(solicitada); } catch (e) { return json({ error: 'Enlace no válido.' }, 400); }
  if (destino.protocol !== 'https:') return json({ error: 'Solo se permiten enlaces HTTPS.' }, 400);

  if (destino.hostname === 'drive.google.com') {
    const id = (destino.pathname.match(/\/d\/([\w-]+)/) || [])[1] || destino.searchParams.get('id') || '';
    if (!/^[\w-]{10,200}$/.test(id)) return json({ error: 'No pude identificar el archivo de Google Drive.' }, 400);
    const href = 'https://drive.google.com/uc?export=download&id=' + encodeURIComponent(id);
    if (request.method === 'HEAD') {
      try {
        const r = await fetch(href, { method: 'HEAD', redirect: 'follow' });
        const tipo = r.headers.get('Content-Type') || '', disposicion = r.headers.get('Content-Disposition') || '';
        const esArchivo = /attachment/i.test(disposicion) || /^video\//i.test(tipo) || /application\/octet-stream/i.test(tipo);
        const size = esArchivo ? Number(r.headers.get('Content-Length')) || 0 : 0;
        const headers = new Headers({ 'X-Download-Size-Known': size ? '1' : '0', 'Cache-Control': 'no-store' });
        if (size) headers.set('Content-Length', String(size));
        return new Response(null, { status: 200, headers });
      } catch (e) { return new Response(null, { status: 200, headers: { 'X-Download-Size-Known': '0', 'Cache-Control': 'no-store' } }); }
    }
    return Response.redirect(href, 302);
  }

  if (!env.DATOS) return json({ error: 'La descarga desde R2 no está disponible.' }, 503);
  let base = String(env.R2_PUBLIC_BASE || '').trim();
  if (base && !base.endsWith('/')) base += '/';
  if (!base) {
    try {
      const assets = await env.ASSETS.fetch(new Request(new URL('/index.html', request.url)));
      const html = await assets.text(), encontrado = html.match(/https:\/\/pub-[a-z0-9-]+\.r2\.dev\//i);
      if (encontrado) base = encontrado[0];
    } catch (e) {}
  }
  if (!base) return json({ error: 'No pude identificar el dominio público de R2.' }, 503);
  const raiz = new URL(base);
  if (destino.origin !== raiz.origin || !destino.pathname.startsWith(raiz.pathname)) return json({ error: 'El enlace no pertenece al bucket de videos.' }, 403);
  let key = '';
  try { key = destino.pathname.slice(raiz.pathname.length).split('/').map(decodeURIComponent).join('/'); } catch (e) { return json({ error: 'La ruta del archivo no es válida.' }, 400); }
  if (!key || key.split('/').some(x => !x || x === '.' || x === '..') || !esVideoR2(key)) return json({ error: 'El enlace no es un archivo de video permitido.' }, 400);

  if (request.method === 'HEAD') {
    const objeto = await env.DATOS.head(key);
    if (!objeto) return json({ error: 'No encontré el archivo en el bucket.' }, 404);
    return new Response(null, { headers: { 'Content-Length': String(objeto.size), 'X-Download-Size-Known': '1', 'Cache-Control': 'no-store' } });
  }

  const objeto = await env.DATOS.get(key, { range: request.headers });
  if (!objeto) return json({ error: 'No encontré el archivo en el bucket.' }, 404);
  const headers = new Headers(); objeto.writeHttpMetadata(headers);
  const nombre = key.split('/').pop().replace(/[\r\n"\\]/g, '_'), ascii = nombre.replace(/[^\x20-\x7e]/g, '_');
  headers.set('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(nombre)}`);
  headers.set('Accept-Ranges', 'bytes'); headers.set('Cache-Control', 'no-store'); headers.set('ETag', objeto.httpEtag);
  const parcial = request.headers.has('Range') && !!objeto.range;
  const largo = parcial && objeto.range.length != null ? objeto.range.length : objeto.size;
  headers.set('Content-Length', String(largo));
  if (parcial) { headers.set('Content-Range', `bytes ${objeto.range.offset}-${objeto.range.offset + objeto.range.length - 1}/${objeto.size}`); }
  return new Response(objeto.body, { status: parcial ? 206 : 200, headers });
}

const APP_R2_KEY = 'app-distribucion/black-box.apk', APP_MAX_BYTES = 95 * 1024 * 1024;
async function manejarApp(env, request) {
  if (!env.DATOS) return json({ error: 'El bucket R2 de descargas no está conectado.' }, 503);
  if (request.method === 'GET') {
    const objeto = await env.DATOS.head(APP_R2_KEY);
    if (!objeto) return json({ disponible: false });
    return json({ disponible: true, nombre: objeto.customMetadata && objeto.customMetadata.nombre || 'black-box.apk', size: objeto.size, actualizado: objeto.uploaded ? objeto.uploaded.getTime() : 0 });
  }
  if (request.method !== 'POST' && request.method !== 'DELETE') return json({ error: 'Método no permitido.' }, 405, { Allow: 'GET, POST, DELETE' });
  if (!env.ADMIN_CLAVE) return json({ error: 'Falta configurar ADMIN_CLAVE en Cloudflare.' }, 503);
  if (!(await mismaClave(String(request.headers.get('X-Admin-Key') || ''), String(env.ADMIN_CLAVE)))) return json({ error: 'Clave de administrador incorrecta.' }, 401);
  if (request.method === 'DELETE') { await env.DATOS.delete(APP_R2_KEY); return json({ ok: true }); }
  const size = Number(request.headers.get('X-App-Size')) || 0;
  if (!request.body || !Number.isInteger(size) || size < 1 || size > APP_MAX_BYTES) return json({ error: 'El archivo debe pesar entre 1 byte y 95 MB.' }, 413);
  let original = String(request.headers.get('X-App-Filename') || 'black-box.apk');
  try { original = decodeURIComponent(original); } catch (e) {}
  const nombre = original.split(/[\\/]/).pop().replace(/[^A-Za-z0-9(). _-]/g, '_').slice(0, 100);
  if (!/\.apk$/i.test(nombre)) return json({ error: 'Solo se pueden publicar archivos APK de Android.' }, 400);
  const largo = Number(request.headers.get('Content-Length')) || 0;
  if (largo && largo !== size) return json({ error: 'El tamaño enviado no coincide con el archivo.' }, 400);
  const actualizado = Date.now();
  await env.DATOS.put(APP_R2_KEY, request.body, {
    httpMetadata: { contentType: 'application/vnd.android.package-archive', contentDisposition: `attachment; filename="${nombre}"` },
    customMetadata: { nombre, actualizado: String(actualizado), size: String(size) }
  });
  return json({ ok: true, nombre, size, actualizado });
}
async function descargarApp(env, request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Método no permitido.' }, 405, { Allow: 'GET, HEAD' });
  if (!env.DATOS) return json({ error: 'El bucket R2 de descargas no está conectado.' }, 503);
  const objeto = request.method === 'HEAD' ? await env.DATOS.head(APP_R2_KEY) : await env.DATOS.get(APP_R2_KEY, { range: request.headers });
  if (!objeto) return json({ error: 'La descarga de la app todavía no está disponible.' }, 404);
  const nombre = objeto.customMetadata && objeto.customMetadata.nombre || 'black-box.apk';
  const headers = new Headers();
  if (request.method === 'GET') objeto.writeHttpMetadata(headers);
  headers.set('Content-Type', 'application/vnd.android.package-archive');
  headers.set('Content-Disposition', `attachment; filename="${nombre}"; filename*=UTF-8''${encodeURIComponent(nombre)}`);
  headers.set('Accept-Ranges', 'bytes'); headers.set('Cache-Control', 'no-store');
  if (objeto.httpEtag) headers.set('ETag', objeto.httpEtag);
  const parcial = request.method === 'GET' && request.headers.has('Range') && !!objeto.range;
  const largo = parcial && objeto.range.length != null ? objeto.range.length : objeto.size;
  headers.set('Content-Length', String(largo));
  if (parcial) headers.set('Content-Range', `bytes ${objeto.range.offset}-${objeto.range.offset + objeto.range.length - 1}/${objeto.size}`);
  return new Response(request.method === 'HEAD' ? null : objeto.body, { status: parcial ? 206 : 200, headers });
}

async function guardarIntroDbTitulo(db, tmdb, tipo, titulo, activo) {
  const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'introdb'").first();
  let items = []; try { if (r && r.valor) { const v = JSON.parse(r.valor); if (Array.isArray(v)) items = v; } } catch (e) {}
  const k = Number(tmdb), esSerie = tipo === 'serie';
  const existente = items.find(x => Number(x.tmdb) === k && (x.tipo === 'serie') === esSerie);
  items = items.filter(x => !(Number(x.tmdb) === k && (x.tipo === 'serie') === esSerie));
  if (activo) items.push({ tmdb: k, tipo: esSerie ? 'serie' : 'pelicula', titulo: String(titulo || '').trim().slice(0, 200), ...(existente && existente.avisoSegundos != null ? { avisoSegundos: existente.avisoSegundos } : {}) });
  await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
  await db.prepare("INSERT INTO meta (clave, valor) VALUES ('introdb', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(items)).run();
}

async function hashClave(clave, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(clave), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256));
}
function iguales(a, b) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
async function mismaClave(a, b) {
  const ha = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(a)));
  const hb = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(b)));
  return iguales(ha, hb);
}
const cookieSesion = (token, dias) =>
  `bb_sesion=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.round(dias * 86400)}`;

/* ---- Acceso (días de plan y vales de películas) ---- */
async function accesoDe(db, correo) {
  const a = await db.prepare('SELECT vence, plan, vales, canje FROM usuarios WHERE correo = ?1').bind(correo).first();
  const plan = (a && a.plan) || null;
  const sinVence = PLANES_SIN_VENCE.includes(plan);               // gratis y distribuidor: siempre activos, sin fecha de fin
  const vence = sinVence ? SIN_FIN : (a ? a.vence : 0);
  // vales = películas por canjear (plan "Películas por pedido"); canje = la cuenta usa vales en vez de días
  return { vence, plan, activo: sinVence || vence > Date.now(), sinVence, vales: a ? a.vales | 0 : 0, canje: !!(a && a.canje) };
}
/* Cuenta de administrador (plan «admin», se obtiene canjeando un código especial). Toda acción reservada a administradores debe comprobarse en el servidor con esto, nunca solo en la página. */
async function esCuentaAdmin(db, correo) { if (!correo) return false; const a = await accesoDe(db, correo); return a.plan === 'admin' && a.activo; }
async function sumarDias(db, correo, dias, plan) {
  const antes = await accesoDe(db, correo);
  const rango = { pedidos: 0, gratis: 1, basico: 2, plus: 3, distribuidor: 4, admin: 5 };
  const nuevo = PLANES_OK.includes(plan) ? plan : 'basico';
  const nuevoPlan = antes.activo && (rango[antes.plan] ?? 0) > rango[nuevo] ? antes.plan : nuevo;
  if (PLANES_SIN_VENCE.includes(nuevoPlan)) {                     // plan sin vencimiento: no se suman días, el tiempo nunca se acaba
    await db.prepare('UPDATE usuarios SET vence = ?1, plan = ?2 WHERE correo = ?3').bind(SIN_FIN, nuevoPlan, correo).run();
    return accesoDe(db, correo);
  }
  if (!(dias > 0)) return antes;                                  // código/concesión sin días (plan sin vencimiento menor al que ya tiene): no cambia nada
  // si venía de un plan sin vencimiento, los días cuentan desde hoy (no desde el año 2100)
  const base = antes.sinVence ? Date.now() : Math.max(Date.now(), antes.vence);
  await db.prepare('UPDATE usuarios SET vence = ?1, plan = ?2 WHERE correo = ?3').bind(base + dias * DIA, nuevoPlan, correo).run();
  return accesoDe(db, correo);
}
async function ajustarVales(db, correo, delta) {      // delta positivo = suma vales, negativo = descuenta (nunca baja de 0)
  await db.prepare('UPDATE usuarios SET vales = MAX(0, vales + ?1), canje = 1 WHERE correo = ?2').bind(delta, correo).run();
  return accesoDe(db, correo);
}

/* ---- Intentos fallidos (contraseña, códigos y clave de admin) ---- */
async function intentosDe(db, clave) {
  const r = await db.prepare('SELECT n FROM intentos WHERE clave = ?1 AND expira > ?2').bind(clave, Date.now()).first();
  return r ? r.n : 0;
}
async function sumarIntento(db, clave, segundos) {
  const ahora = Date.now();
  await db.prepare('INSERT INTO intentos (clave, n, expira) VALUES (?1, 1, ?2) ON CONFLICT(clave) DO UPDATE SET n = CASE WHEN expira > ?3 THEN n + 1 ELSE 1 END, expira = ?2')
    .bind(clave, ahora + segundos * 1000, ahora).run();
}
const borrarIntentos = (db, clave) => db.prepare('DELETE FROM intentos WHERE clave = ?1').bind(clave).run();

/* ---- Reproducción simultánea ----
   Se puede tener la sesión abierta en todos los equipos que se quiera; lo que se limita es cuántos videos se reproducen AL MISMO TIEMPO:
   1 en el plan básico, 3 en Plus y distribuidor. Cada reproductor abierto manda un latido; si no llega en PANTALLA_VIVA ms, su lugar se libera. */
const PANTALLA_VIVA = 75000;
let pantallasListo = null;
function asegurarPantallas(db) {
  if (!pantallasListo) pantallasListo = db.prepare('CREATE TABLE IF NOT EXISTS pantallas_activas (correo TEXT NOT NULL, id TEXT NOT NULL, latido INTEGER NOT NULL, PRIMARY KEY (correo, id)) WITHOUT ROWID').run().catch(e => { pantallasListo = null; throw e; });
  return pantallasListo;
}
const limitePantallas = acceso => ['plus', 'distribuidor', 'admin'].includes(acceso.plan) ? 3 : 1;
async function pantallaPermitida(db, correo, id, acceso) {
  await asegurarPantallas(db);
  const ahora = Date.now(), vivas = ahora - PANTALLA_VIVA;
  const ya = await db.prepare('SELECT 1 AS x FROM pantallas_activas WHERE correo = ?1 AND id = ?2 AND latido > ?3').bind(correo, id, vivas).first();
  if (!ya) {
    const otras = await db.prepare('SELECT COUNT(*) AS n FROM pantallas_activas WHERE correo = ?1 AND id != ?2 AND latido > ?3').bind(correo, id, vivas).first();
    if (Number(otras && otras.n) >= limitePantallas(acceso)) return false;
  }
  await db.prepare('INSERT INTO pantallas_activas (correo, id, latido) VALUES (?1, ?2, ?3) ON CONFLICT(correo, id) DO UPDATE SET latido = ?3').bind(correo, id, ahora).run();
  if (Math.random() < 0.02) await db.prepare('DELETE FROM pantallas_activas WHERE latido < ?1').bind(ahora - 3600000).run();
  return true;
}

/* ---- Sesiones ---- */
/* Sesiones cerradas porque la cuenta se abrió en otro dispositivo: así la página puede explicar el motivo. La tabla se crea sola. */
let reemplazadasListo = null;
function asegurarReemplazadas(db) {
  if (!reemplazadasListo) reemplazadasListo = db.prepare('CREATE TABLE IF NOT EXISTS sesiones_reemplazadas (token TEXT PRIMARY KEY, fecha INTEGER NOT NULL) WITHOUT ROWID').run().catch(e => { reemplazadasListo = null; throw e; });
  return reemplazadasListo;
}
async function crearSesion(db, correo) {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const ahora = Date.now();
  const acceso = await accesoDe(db, correo);
  const limite = 25;                                       // las sesiones no se limitan por dispositivo (el límite es la reproducción simultánea); el tope solo evita acumular basura
  await asegurarReemplazadas(db);
  await db.batch([
    db.prepare('INSERT INTO sesiones (token, correo, creado, expira) VALUES (?1, ?2, ?3, ?4)').bind(token, correo, ahora, ahora + SESION_DIAS * DIA),
    // antes de borrarlas se anota cuáles salen por el límite (no las que ya estaban vencidas)
    db.prepare('INSERT OR IGNORE INTO sesiones_reemplazadas (token, fecha) SELECT token, ?2 FROM sesiones WHERE correo = ?1 AND expira > ?2 AND token NOT IN (SELECT token FROM sesiones WHERE correo = ?1 AND expira > ?2 ORDER BY creado DESC LIMIT ?3)').bind(correo, ahora, limite),
    // deja solo las sesiones más recientes (según el plan) y borra las vencidas de esta cuenta
    db.prepare('DELETE FROM sesiones WHERE correo = ?1 AND token NOT IN (SELECT token FROM sesiones WHERE correo = ?1 AND expira > ?2 ORDER BY creado DESC LIMIT ?3)').bind(correo, ahora, limite),
  ]);
  if (Math.random() < 0.02) {                              // limpieza ocasional de lo vencido en todo el sistema
    await db.batch([
      db.prepare('DELETE FROM sesiones WHERE expira < ?1').bind(ahora),
      db.prepare('DELETE FROM intentos WHERE expira < ?1').bind(ahora),
      db.prepare('DELETE FROM sesiones_reemplazadas WHERE fecha < ?1').bind(ahora - SESION_DIAS * DIA),
    ]);
  }
  return token;
}
/* El dispositivo guarda dos copias de la sesión: la cookie y la que manda en Authorization. Cualquiera puede quedar vieja
   (la app o el navegador no alcanzó a guardar la cookie nueva), así que se prueban las dos antes de darla por cerrada. */
function tokensDe(request) {
  const c = (request.headers.get('Cookie') || '').match(/(?:^|;\s*)bb_sesion=([\w-]+)/);
  const b = (request.headers.get('Authorization') || '').match(/^Bearer\s+([\w-]+)$/);
  return [...new Set([c && c[1], b && b[1]].filter(Boolean))];
}
/* Historial de lo que ve cada cuenta (solo lo consulta el admin, botón «Detalles»). Una fila por cuenta y título; la tabla se crea sola. */
let historialListo = null;
function asegurarHistorial(db) {
  if (!historialListo) historialListo = db.prepare('CREATE TABLE IF NOT EXISTS historial_usuario (correo TEXT NOT NULL, tipo TEXT NOT NULL, tmdb INTEGER NOT NULL, titulo TEXT NOT NULL, veces INTEGER NOT NULL DEFAULT 1, primera INTEGER NOT NULL, ultima INTEGER NOT NULL, PRIMARY KEY (correo, tipo, tmdb)) WITHOUT ROWID').run().catch(e => { historialListo = null; throw e; });
  return historialListo;
}
/* Cuentas bloqueadas desde el panel (lista de códigos). La tabla se crea sola la primera vez; ejecutar algo en D1 no hace falta. */
let bloqueosListo = null;
function asegurarBloqueos(db) {
  if (!bloqueosListo) bloqueosListo = db.prepare('CREATE TABLE IF NOT EXISTS usuarios_bloqueados (correo TEXT PRIMARY KEY, fecha INTEGER NOT NULL) WITHOUT ROWID').run().catch(e => { bloqueosListo = null; throw e; });
  return bloqueosListo;
}
async function sesionDe(request, db) {                        // { correo, token } de la primera copia que siga vigente
  const tokens = tokensDe(request);
  if (!tokens.length) return null;
  await asegurarBloqueos(db);       // una cuenta bloqueada deja de tener sesión válida en todo (cuenta, progreso, pedidos, códigos…)
  for (const token of tokens) {
    const r = await db.prepare('SELECT s.correo FROM sesiones s WHERE s.token = ?1 AND s.expira > ?2 AND NOT EXISTS (SELECT 1 FROM usuarios_bloqueados b WHERE b.correo = s.correo)').bind(token, Date.now()).first();
    if (r) return { correo: r.correo, token };
  }
  return null;
}
async function correoDeSesion(request, db) {
  const s = await sesionDe(request, db);
  return s ? s.correo : null;
}

/* ---- Google: iniciar sesión o crear cuenta con una cuenta de Google ----
   El navegador manda el "ID token" firmado por Google. Aquí se comprueba la firma con las claves públicas de Google,
   que el token sea para ESTA app (variable GOOGLE_CLIENT_ID), que no haya vencido y que el correo esté verificado.
   Nunca se confía en el correo que diga el navegador: solo en lo que trae el token firmado. */
const deb64url = s => { s = String(s).replace(/-/g, '+').replace(/_/g, '/'); return deb64(s + '='.repeat((4 - s.length % 4) % 4)); };
let clavesGoogle = [], clavesGoogleHasta = 0, clavesGoogleForzada = 0;
async function leerClavesGoogle(forzar) {
  if (!forzar && clavesGoogle.length && Date.now() < clavesGoogleHasta) return clavesGoogle;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs', { cf: { cacheTtl: 3600, cacheEverything: true } });
  if (!r.ok) throw new Error('No se pudieron leer las claves de Google.');
  const j = await r.json();
  clavesGoogle = Array.isArray(j.keys) ? j.keys : []; clavesGoogleHasta = Date.now() + 3600e3;
  return clavesGoogle;
}
async function verificarGoogle(env, credencial) {
  const clienteId = String(env.GOOGLE_CLIENT_ID || '').trim();
  if (!clienteId) return { error: 'El acceso con Google todavía no está configurado.', status: 503 };
  const malo = { error: 'No se pudo verificar tu cuenta de Google. Inténtalo de nuevo.', status: 401 };
  credencial = String(credencial || '');
  const partes = credencial.split('.');
  if (partes.length !== 3 || credencial.length > 4096) return malo;
  let cab, datos;
  try { cab = JSON.parse(new TextDecoder().decode(deb64url(partes[0]))); datos = JSON.parse(new TextDecoder().decode(deb64url(partes[1]))); } catch (e) { return malo; }
  if (!cab || cab.alg !== 'RS256' || typeof cab.kid !== 'string' || !datos || typeof datos !== 'object') return malo;
  let claves = await leerClavesGoogle(false), k = claves.find(x => x.kid === cab.kid);
  if (!k && Date.now() - clavesGoogleForzada > 60000) {            // Google cambia sus claves de vez en cuando; se vuelve a leer, máximo una vez por minuto
    clavesGoogleForzada = Date.now(); claves = await leerClavesGoogle(true); k = claves.find(x => x.kid === cab.kid);
  }
  if (!k) return malo;
  let firmaOk = false;
  try {
    const clave = await crypto.subtle.importKey('jwk', k, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    firmaOk = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', clave, deb64url(partes[2]), enc.encode(partes[0] + '.' + partes[1]));
  } catch (e) { return malo; }
  if (!firmaOk) return malo;
  if (datos.iss !== 'accounts.google.com' && datos.iss !== 'https://accounts.google.com') return malo;
  if (datos.aud !== clienteId) return malo;                          // un token pedido para otra app no sirve aquí
  const ahora = Date.now() / 1000;
  if (!(Number(datos.exp) > ahora)) return { error: 'La verificación de Google venció. Inténtalo de nuevo.', status: 401 };
  if (datos.nbf && Number(datos.nbf) > ahora + 60) return malo;
  const sub = String(datos.sub || ''), correo = limpiarCorreo(datos.email);
  if (!/^\d{5,40}$/.test(sub)) return malo;
  if (!(datos.email_verified === true || datos.email_verified === 'true')) return { error: 'Tu correo de Google no está verificado.', status: 403 };
  if (correo.length > 254 || !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(correo)) return malo;
  return { sub, correo };
}
/* Qué cuentas se crearon / vincularon con Google. La tabla se crea sola la primera vez; no hace falta ejecutar nada en D1. */
let googleListo = null;
function asegurarGoogle(db) {
  if (!googleListo) googleListo = db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS cuentas_google (sub TEXT PRIMARY KEY, correo TEXT NOT NULL, creado INTEGER NOT NULL) WITHOUT ROWID'),
    db.prepare('CREATE INDEX IF NOT EXISTS cuentas_google_correo ON cuentas_google (correo)'),
  ]).catch(e => { googleListo = null; throw e; });
  return googleListo;
}

/* ---- Códigos ---- */
function nuevoCodigo() {
  const r = crypto.getRandomValues(new Uint8Array(8));
  const t = Array.from(r, n => LETRAS[n % LETRAS.length]).join('');
  return 'BB-' + t.slice(0, 4) + '-' + t.slice(4);
}
function normalizarCodigo(x) {
  const raw = String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (raw.length !== 10 || !raw.startsWith('BB')) return null;
  return 'BB-' + raw.slice(2, 6) + '-' + raw.slice(6);
}

/* ---- Lista de la cuenta ---- */
async function listaDe(db, correo) {
  const r = await db.prepare('SELECT titulo AS t, tmdb AS id FROM lista WHERE correo = ?1 ORDER BY fecha ASC').bind(correo).all();
  return r.results.map(x => ({ t: x.t, id: x.id || null }));
}
async function estadoDe(db, correo) {
  return { acceso: await accesoDe(db, correo), lista: await listaDe(db, correo) };
}
async function asignarLista(db, correo, titulo, tmdb, pedidoId, avisar) {
  if (!titulo) return { error: 'Escribe el título tal como está en el catálogo.', status: 400 };
  if (!correo || !(await db.prepare('SELECT 1 AS x FROM usuarios WHERE correo = ?1').bind(correo).first())) return { error: 'Ese correo no tiene cuenta.', status: 404 };
  const ya = await db.prepare('SELECT 1 AS x FROM lista WHERE correo = ?1 AND titulo = ?2').bind(correo, titulo).first();
  if (!ya) {
    const n = await db.prepare('SELECT COUNT(*) AS n FROM lista WHERE correo = ?1').bind(correo).first();
    if (n.n >= 500) return { error: 'La lista de esa cuenta ya es muy larga.', status: 400 };
    await db.prepare('INSERT OR IGNORE INTO lista (correo, titulo, tmdb, fecha) VALUES (?1, ?2, ?3, ?4)').bind(correo, titulo, tmdb || null, Date.now()).run();
  }
  if (pedidoId) {
    const antes = await db.prepare('SELECT estado, titulo, poster FROM pedidos WHERE id = ?1 AND correo = ?2').bind(String(pedidoId), correo).first();
    await db.prepare("UPDATE pedidos SET estado = 'listo', listo = ?1 WHERE id = ?2 AND correo = ?3").bind(Date.now(), String(pedidoId), correo).run();
    if (avisar && antes && antes.estado === 'pendiente') avisar(correo, antes.titulo || titulo, antes.poster); // push: solicitud aprobada (solo al resolverla)
  }
  return { ok: true, lista: await listaDe(db, correo) };
}

/* ---- Pedidos ---- */
const filaPedido = r => ({
  id: r.id, correo: r.correo, tmdb: r.tmdb, tipo: r.tipo, titulo: r.titulo, anio: r.anio, poster: r.poster,
  estado: r.estado, creado: r.creado, ...(r.listo ? { listo: r.listo } : {}), ...(r.vale ? { vale: true } : {}),
  ...(esPedidoCatalogo(r.correo) ? { anonimo: true, distribuidor: true } : r.plan_usuario === 'distribuidor' ? { distribuidor: true } : {}),
});
const esPedidoCatalogo = correo => /^catalogo\+[A-Za-z0-9_-]{32,80}@blackbox\.invalid$/.test(String(correo || ''));
async function pedidosDe(db, correo) {
  const q = correo
    ? db.prepare('SELECT p.*, u.plan AS plan_usuario FROM pedidos p LEFT JOIN usuarios u ON u.correo = p.correo WHERE p.correo = ?1 ORDER BY p.creado DESC LIMIT 3000').bind(correo)
    : db.prepare('SELECT p.*, u.plan AS plan_usuario FROM pedidos p LEFT JOIN usuarios u ON u.correo = p.correo ORDER BY p.creado DESC LIMIT 3000');
  return (await q.all()).results.map(filaPedido);
}

/* ---- Progreso y capítulos vistos: R2 si está conectado (sin tope diario de escrituras); si no, D1 ---- */
const claveDatos = correo => 'd/' + encodeURIComponent(correo) + '.json';
async function leerDatos(env, correo) {
  try {
    if (env.DATOS) {
      const o = await env.DATOS.get(claveDatos(correo));
      return o ? JSON.parse(await o.text()) : null;
    }
    const r = await env.DB.prepare('SELECT json FROM datos WHERE correo = ?1').bind(correo).first();
    return r ? JSON.parse(r.json) : null;
  } catch (e) { return null; }
}
async function guardarDatos(env, correo, texto) {
  if (env.DATOS) { await env.DATOS.put(claveDatos(correo), texto, { httpMetadata: { contentType: 'application/json' } }); return; }
  await env.DB.prepare('INSERT INTO datos (correo, json) VALUES (?1, ?2) ON CONFLICT(correo) DO UPDATE SET json = ?2').bind(correo, texto).run();
}
function limitarProgresoCuenta(prog) {
  if (!prog || typeof prog !== 'object' || Array.isArray(prog)) return {};
  const grupos = new Map();
  for (const k of Object.keys(prog)) {
    const m = /^(.*)\|(\d+)x(\d+)$/.exec(k), grupo = m ? 's:' + m[1] : 'p:' + k, f = Number(prog[k] && prog[k].f) || 0;
    if (!grupos.has(grupo)) grupos.set(grupo, { f, keys: [] });
    const g = grupos.get(grupo); g.f = Math.max(g.f, f); g.keys.push(k);
  }
  const conservar = new Set([...grupos.entries()].sort((a, b) => b[1].f - a[1].f).slice(0, 8).map(x => x[0]));
  grupos.forEach((g, k) => { if (!conservar.has(k)) g.keys.forEach(x => { delete prog[x]; }); });
  return prog;
}

/* ---- Catálogo publicado desde el panel: vive en D1 (tablas "publicados" y "meta").
   Antes estaba en KV (x:catalogo) y se agotaban las escrituras diarias: lo que haya en KV se copia solo, una vez, y después ya no se toca. ---- */
const tipoDe = i => i.tipo === 'serie' || i.episodios || /\{(t|e|tt|ee)\}/.test(String(i.link || '')) ? 'serie' : 'pelicula';   // solo para lo que venía de KV sin "tipo"
const epsDe = t => { try { const o = JSON.parse(t || '{}'); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; } };
/* Ajustes del banner principal. Rango [mín, máx] para números; listas para opciones. Lo que no esté aquí se descarta. */
/* Etiquetas CAM e IMAX para toda la biblioteca, venga del panel o de index.html. */
const CAM_MAX = 1500;
const normTitulo = t => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const camClave = (tipo, tmdb, titulo) => (tipo === 'serie' ? 'serie' : 'pelicula') + ':' + (Number(tmdb) > 0 ? Math.floor(Number(tmdb)) : 't-' + normTitulo(titulo));
function limpiarCam(lista) {
  const out = [], vistos = new Set();
  (Array.isArray(lista) ? lista : []).forEach(x => {
    if (!x || out.length >= CAM_MAX) return;
    const tmdb = Math.max(0, Math.floor(Number(x.tmdb)) || 0), tipo = x.tipo === 'serie' ? 'serie' : 'pelicula', titulo = String(x.titulo || '').trim().slice(0, 200);
    if (!tmdb && !titulo) return;
    const k = camClave(tipo, tmdb, titulo); if (vistos.has(k)) return; vistos.add(k);
    const q = Math.max(0, Math.floor(Number(x.q)) || 0);
    const ini = Math.min(21600, Math.max(0, Math.floor(Number(x.ini)) || 0));      // segundos en que empieza la película (copias CAM con relleno al inicio)
    out.push({ tmdb, tipo, titulo, cam: x.cam ? 1 : 0, imax: x.imax ? 1 : 0, q: x.cam ? 0 : q, ...(ini ? { ini } : {}) });
  });
  return out;
}
async function leerCam(db) {
  try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'cam_marcas'").first(); if (r && r.valor) return limpiarCam(JSON.parse(r.valor)); } catch (e) {}
  return [];
}
const camActiva = (lista, tipo, tmdb, titulo) => { const m = lista.find(x => camClave(x.tipo, x.tmdb, x.titulo) === camClave(tipo, tmdb, titulo)); return !!(m && m.cam); };
/* cambios: [{ tmdb, tipo, titulo, cam?, imax?, antes? }]. Al quitar CAM a un título que la tenía, se anota la fecha (sube en Recientes). */
async function aplicarCam(db, cambios) {
  const lista = await leerCam(db), ahora = Date.now();
  for (const c of cambios) {
    const tmdb = Math.max(0, Math.floor(Number(c.tmdb)) || 0), tipo = c.tipo === 'serie' ? 'serie' : 'pelicula', titulo = String(c.titulo || '').trim().slice(0, 200);
    if (!tmdb && !titulo) continue;
    const k = camClave(tipo, tmdb, titulo), i = lista.findIndex(x => camClave(x.tipo, x.tmdb, x.titulo) === k), m = i >= 0 ? lista[i] : null;
    const tenia = m ? !!m.cam : c.antes === true;
    const item = m || { tmdb, tipo, titulo, cam: tenia ? 1 : 0, imax: 0, q: 0 };
    if (typeof c.cam === 'boolean') {
      if (c.cam) { item.cam = 1; item.q = 0; }
      else if (tenia) { item.cam = 0; item.q = ahora; }
      else if (m && m.cam) { item.cam = 0; item.q = ahora; }
    }
    if (typeof c.imax === 'boolean') item.imax = c.imax ? 1 : 0;
    const conIni = c.ini !== undefined && c.ini !== null && Number.isFinite(Number(c.ini));
    if (conIni) item.ini = Math.min(21600, Math.max(0, Math.floor(Number(c.ini))));
    if (titulo) item.titulo = titulo;
    if (!m && (typeof c.cam === 'boolean' || typeof c.imax === 'boolean' || conIni)) lista.push(item);
  }
  const v = limpiarCam(lista);
  await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
  await db.prepare("INSERT INTO meta (clave, valor) VALUES ('cam_marcas', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(v)).run();
  return v;
}
async function leerAzarAnio(db) {
  try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'banner_azar_anio'").first(); return !!(r && r.valor === '1'); } catch (e) { return false; }
}
/* Títulos que el administrador no quiere que salgan cuando el banner se elige al azar: [{ tmdb, tipo, titulo }] */
const BAN_EXC_MAX = 600;
function limpiarBannerExcluidos(lista) {
  const out = [], vistos = new Set();
  (Array.isArray(lista) ? lista : []).forEach(x => {
    if (!x || out.length >= BAN_EXC_MAX) return;
    const tmdb = Math.max(0, Math.floor(Number(x.tmdb)) || 0), tipo = x.tipo === 'serie' ? 'serie' : 'pelicula', titulo = String(x.titulo || '').trim().slice(0, 200);
    if (!tmdb && !titulo) return;
    const k = tipo + ':' + (tmdb || titulo.toLowerCase());
    if (vistos.has(k)) return;
    vistos.add(k); out.push({ tmdb, tipo, titulo });
  });
  return out;
}
const BAN_NUM = {
  barra: [0, 200], alto: [40, 100], posX: [0, 100], posY: [0, 100],
  blurArriba: [0, 40], brilloArriba: [30, 130], mezclaArriba: [40, 400],
  blurAbajo: [0, 40], brilloAbajo: [30, 130], reflejo: [0, 40],
  oscuroArriba: [0, 150], oscuroAbajo: [0, 150], oscuroLados: [0, 150],
  textoAbajo: [0, 400], textoLado: [0, 200], textoAncho: [0, 1000], titulo: [50, 200], logoAlto: [0, 400],
  botonesArriba: [0, 100], botonesSep: [0, 60], puntosAbajo: [0, 300]
};
const BAN_OPC = { textoAlin: ['izq', 'centro', 'der'], puntosLado: ['izq', 'centro', 'der'] };
function limpiarBannerAjustes(o) {
  const out = {};
  for (const ver of ['h', 'v']) {
    const src = o && typeof o === 'object' && o[ver] && typeof o[ver] === 'object' ? o[ver] : {}, dst = {};
    for (const k in BAN_NUM) { const n = Number(src[k]); if (src[k] !== undefined && src[k] !== null && src[k] !== '' && isFinite(n)) dst[k] = Math.max(BAN_NUM[k][0], Math.min(BAN_NUM[k][1], Math.round(n))); }
    for (const k in BAN_OPC) if (BAN_OPC[k].includes(src[k])) dst[k] = src[k];
    out[ver] = dst;
  }
  return out;
}
function limpiarTvHome(o) {
  const src = o && typeof o === 'object' ? o : {}, filas = src.filas && typeof src.filas === 'object' ? src.filas : {};
  const gap = Number(src.gap), banner = Number(src.banner), topX = Number(src.topX), topY = Number(src.topY), barWidth = Number(src.barraAncho);
  const fl = src.flotante && typeof src.flotante === 'object' ? src.flotante : {}, sz = src.tamanos && typeof src.tamanos === 'object' ? src.tamanos : {};
  const heroSrc = src.heroElementos && typeof src.heroElementos === 'object' ? src.heroElementos : {}, heroKeys = ['title', 'meta', 'description', 'actions', 'logo'];
  const cleanHero = raw => Object.fromEntries(heroKeys.map(k => { const item = raw && raw[k] && typeof raw[k] === 'object' ? raw[k] : {}, num = (v, fallback, min, max, step) => Number.isFinite(Number(v)) ? Math.max(min, Math.min(max, Math.round(Number(v) / step) * step)) : fallback; return [k, { x: num(item.x, 0, -250, 250, 5), y: num(item.y, 0, -250, 250, 5), size: num(item.size, 100, 60, 160, 5) }]; }));
  const heroElementos = cleanHero(heroSrc), profiles = src.bannerPorPlataforma && typeof src.bannerPorPlataforma === 'object' ? src.bannerPorPlataforma : {}, cleanBanner = (value, fallback) => { const n = Number(value); return Number.isFinite(n) ? Math.max(560, Math.min(900, Math.round(n / 10) * 10)) : fallback; }, cleanFade = raw => { const v = raw && typeof raw === 'object' ? raw : {}, num = (x, fallback, min, max) => Number.isFinite(Number(x)) ? Math.max(min, Math.min(max, Math.round(Number(x)))) : fallback; const legacy = Number(v.intensidad) === 72 && Number(v.inicio) === 13 && Number(v.altura) === 65; return { enabled: v.enabled !== false, intensidad: num(v.intensidad, 72, 0, 100), inicio: legacy ? 0 : num(v.inicio, 0, 0, 70), altura: legacy ? 28 : num(v.altura, 28, 10, 80) }; }, cleanFondo = raw => { const v = raw && typeof raw === 'object' ? raw : {}, num = (x, fallback, min, max) => Number.isFinite(Number(x)) ? Math.max(min, Math.min(max, Math.round(Number(x)))) : fallback; return { enabled: v.enabled === true, desenfoque: num(v.desenfoque, 60, 0, 120), brillo: num(v.brillo, 35, 10, 100), saturacion: num(v.saturacion, 130, 50, 250), opacidad: num(v.opacidad, 100, 0, 100), zoom: num(v.zoom, 120, 100, 160), oscuridad: num(v.oscuridad, 60, 0, 100) }; }, cleanCostura = raw => { const v = raw && typeof raw === 'object' ? raw : {}, num = (x, fallback, min, max) => Number.isFinite(Number(x)) ? Math.max(min, Math.min(max, Math.round(Number(x)))) : fallback; return { enabled: v.enabled === true, posicion: num(v.posicion, 0, 0, 40), altura: num(v.altura, 30, 5, 60), desenfoque: num(v.desenfoque, 24, 0, 60), brillo: num(v.brillo, 80, 30, 100), tinte: num(v.tinte, 35, 0, 100), opacidad: num(v.opacidad, 100, 0, 100) }; }, cleanAmbiente = raw => { const v = raw && typeof raw === 'object' ? raw : {}, num = (x, fallback, min, max) => Number.isFinite(Number(x)) ? Math.max(min, Math.min(max, Math.round(Number(x)))) : fallback; return { enabled: v.enabled === true, altura: num(v.altura, 35, 5, 80), intensidad: num(v.intensidad, 70, 0, 100), desenfoque: num(v.desenfoque, 70, 10, 200), brillo: num(v.brillo, 70, 20, 100), saturacion: num(v.saturacion, 160, 50, 300), tinte: num(v.tinte, 35, 0, 100), reflejo: v.reflejo !== false, radio: num(v.radio, 0, 0, 80), profundidad: num(v.profundidad, 0, 0, 100), tarjetas: num(v.tarjetas, 0, 0, 100), tj_cont: v.tj_cont !== false, tj_pop: v.tj_pop !== false, tj_rec: v.tj_rec !== false, tj_gen: v.tj_gen !== false, tj_tem: v.tj_tem !== false, tj_todas: v.tj_todas !== false }; }, bannerPorPlataforma = Object.fromEntries(['tv', 'web', 'app'].map(key => { const profile = (profiles[key] && typeof profiles[key] === 'object' ? profiles[key] : null) || (key === 'app' && profiles.web && typeof profiles.web === 'object' ? profiles.web : {}); return [key, { banner: cleanBanner(profile.banner, cleanBanner(src.banner, 650)), pantallaCompletaInicial: profile.pantallaCompletaInicial !== false, fundidoInferior: cleanFade(profile.fundidoInferior), fondoPoster: cleanFondo(profile.fondoPoster), costura: cleanCostura(profile.costura), ambiente: cleanAmbiente(profile.ambiente), imagenCompleta: profile.imagenCompleta !== false, encuadreX: Number.isFinite(Number(profile.encuadreX)) ? Math.max(0, Math.min(100, Math.round(Number(profile.encuadreX)))) : 50, encuadreY: Number.isFinite(Number(profile.encuadreY)) ? Math.max(0, Math.min(100, Math.round(Number(profile.encuadreY)))) : 28, heroElementos: cleanHero(profile.heroElementos && typeof profile.heroElementos === 'object' ? profile.heroElementos : heroSrc) }]; }));
  const overlap = Number(fl.overlap), size = k => { const n = Number(sz[k]); return Number.isFinite(n) ? Math.max(75, Math.min(150, Math.round(n / 5) * 5)) : 100; };
  const ordenDefault = ['hero', 'continuar', 'popular', 'collections', 'recent', 'genreTiles', 'platforms', 'genres', 'thematic', 'all'];
  const orden = Array.isArray(src.orden) ? src.orden.filter((k, i, a) => (ordenDefault.includes(k) || /^theme:[a-z0-9][a-z0-9-]{0,39}$/.test(k)) && a.indexOf(k) === i).slice(0, 70) : [];
  ordenDefault.forEach(k => { if (!orden.includes(k)) orden.push(k); });
  const orientacion = v => v === 'horizontal' ? 'horizontal' : 'vertical';
  const generosPorGenero = Object.fromEntries(Object.entries(filas.generosPorGenero && typeof filas.generosPorGenero === 'object' ? filas.generosPorGenero : {}).filter(([k]) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(k)).map(([k, v]) => [k, orientacion(v)]));
  return { gap: Number.isFinite(gap) ? Math.max(8, Math.min(80, Math.round(gap))) : 30, banner: Number.isFinite(banner) ? Math.max(560, Math.min(900, Math.round(banner / 10) * 10)) : 650, topX: Number.isFinite(topX) ? Math.max(30, Math.min(70, Math.round(topX))) : 50, topY: Number.isFinite(topY) ? Math.max(0, Math.min(120, Math.round(topY))) : 24, barraExpandida: src.barraExpandida === true, barraAncho: Number.isFinite(barWidth) ? Math.max(45, Math.min(95, Math.round(barWidth))) : 70, heroElementos, bannerPorPlataforma, flotante: { enabled: fl.enabled !== false, overlap: Number.isFinite(overlap) ? Math.max(0, Math.min(180, Math.round(overlap / 5) * 5)) : 80 }, tamanos: { continuar: size('continuar'), populares: size('populares'), recientes: size('recientes'), generos: size('generos'), tematicas: size('tematicas') }, ocultas: (Array.isArray(src && src.ocultas) ? src.ocultas : []).filter((k, i, a) => k !== 'hero' && orden.includes(k) && a.indexOf(k) === i), orden, filas: {
    continuar: orientacion(filas.continuar), populares: orientacion(filas.populares), recientes: orientacion(filas.recientes), generos: orientacion(filas.generos), generosPorGenero
  } };
}
const totalPublicados = async db => (await db.prepare('SELECT COUNT(*) AS n FROM publicados').first()).n;
let catListo = null;      // promesa: tablas creadas y copia desde KV hecha (una vez por instancia del Worker)
function prepararCatalogo(db, kv) {
  if (!catListo) catListo = (async () => {
    await db.batch([
      db.prepare("CREATE TABLE IF NOT EXISTS publicados (tmdb INTEGER PRIMARY KEY, titulo TEXT NOT NULL, tipo TEXT NOT NULL DEFAULT 'pelicula', link TEXT NOT NULL DEFAULT '', episodios TEXT NOT NULL DEFAULT '{}', version TEXT NOT NULL DEFAULT 'latino', proximamente INTEGER NOT NULL DEFAULT 0, creado INTEGER NOT NULL, actualizado INTEGER NOT NULL DEFAULT 0)"),
      db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID'),
      db.prepare('CREATE TABLE IF NOT EXISTS colecciones (id TEXT PRIMARY KEY, datos TEXT NOT NULL, creado INTEGER NOT NULL)'),
      db.prepare('CREATE TABLE IF NOT EXISTS secciones (id TEXT PRIMARY KEY, datos TEXT NOT NULL, creado INTEGER NOT NULL)')
    ]);
    try { await db.prepare("ALTER TABLE publicados ADD COLUMN version TEXT NOT NULL DEFAULT 'latino'").run(); } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    try { await db.prepare('ALTER TABLE publicados ADD COLUMN proximamente INTEGER NOT NULL DEFAULT 0').run(); } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    try { await db.prepare('ALTER TABLE publicados ADD COLUMN actualizado INTEGER NOT NULL DEFAULT 0').run(); } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    await db.prepare('UPDATE publicados SET actualizado = creado WHERE actualizado = 0').run();
    /* "novedades": cuándo entró cada capítulo, {"1x3": fecha}; "*" = la serie completa con plantilla (etiquetas de Recientes) */
    try { await db.prepare("ALTER TABLE publicados ADD COLUMN novedades TEXT NOT NULL DEFAULT '{}'").run(); } catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
    const hecho = await db.prepare("SELECT valor FROM meta WHERE clave = 'catalogo_desde_kv'").first();
    if (hecho) return;
    let items = [], leido = true;
    if (kv) { try { const x = await kv.get('x:catalogo', 'json'); if (x && Array.isArray(x.items)) items = x.items; } catch (e) { leido = false; console.error('[catalogo] no se pudo leer KV:', e && e.message); } }
    if (!leido) { catListo = null; return; }                  // se vuelve a intentar en la próxima petición, sin marcar como hecho
    const filas = items.filter(i => i && i.titulo && Math.floor(Number(i.tmdb)) > 0).map(i => ({
      tmdb: Math.floor(Number(i.tmdb)), titulo: String(i.titulo).slice(0, 200), tipo: tipoDe(i), link: String(i.link || ''),
      episodios: JSON.stringify(i.episodios && typeof i.episodios === 'object' ? i.episodios : {}), creado: Number(i.creado) || Date.now()
    }));
    for (let n = 0; n < filas.length; n += 50)
      await db.prepare(`INSERT OR IGNORE INTO publicados (tmdb, titulo, tipo, link, episodios, creado)
        SELECT json_extract(value, '$.tmdb'), json_extract(value, '$.titulo'), json_extract(value, '$.tipo'), json_extract(value, '$.link'), json_extract(value, '$.episodios'), json_extract(value, '$.creado')
        FROM json_each(?1)`).bind(JSON.stringify(filas.slice(n, n + 50))).run();
    await db.prepare("INSERT OR IGNORE INTO meta (clave, valor) VALUES ('catalogo_desde_kv', ?1)").bind(String(filas.length)).run();
  })().catch(e => { catListo = null; throw e; });
  return catListo;
}

/* ---- Colecciones creadas desde el panel (cuadros del inicio, como las de colecciones.js). Se guardan en D1 tal como las escribe el panel
   y se expanden al formato de colecciones.js al entregarlas. Todo lo que llega se valida: el panel nunca inserta texto sin revisar en la página. ---- */
const FUENTES_COL = { impact: "Impact,'Arial Narrow Bold','Helvetica Neue',sans-serif", avenir: "'Avenir Next','Helvetica Neue',Arial,sans-serif", helvetica: "'Helvetica Neue',Arial,sans-serif", georgia: "Georgia,'Times New Roman',serif", courier: "'Courier New',Courier,monospace" };
const TEMAS_COL = ['puntos', 'rayos', 'estrellas', 'liso'], PATRONES_COL = ['', 'aranas', 'murcielagos'], ESP_COL = ['normal', '.03em', '.08em', '.16em'];
const hexCol = (v, d) => /^#[0-9a-fA-F]{6}$/.test(String(v || '')) ? String(v).toLowerCase() : d;
const urlCol = v => { v = String(v == null ? '' : v).trim(); return v === '' ? '' : (v.length <= 2000 && /^(https?:\/\/|\/)\S+$/.test(v)) ? v : null; };      // null = no válida
const numCol = (v, min, max) => { if (v == null || v === '') return null; v = Number(v); return Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v * 10) / 10)) : null; };      // null = sin valor; un decimal
const textosCol = v => (Array.isArray(v) ? v : []).map(x => String(x == null ? '' : x).trim().slice(0, 200)).filter(Boolean).slice(0, 200);
const criteriosCol = v => textosCol(v).slice(0, 80).map(x => /^\d{1,9}$/.test(x) ? Number(x) : x);                  // "125574" → número de TMDB; lo demás, nombre
function limpiarCol(c) {
  c = c && typeof c === 'object' ? c : {};
  const id = String(c.id || '').trim().toLowerCase(), nombre = String(c.nombre || '').trim().slice(0, 60);
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) return { error: 'El id solo puede llevar letras sin acento, números y guiones (máximo 40).' };
  if (!nombre) return { error: 'Escribe el nombre de la colección.' };
  const an = c.anuncio && typeof c.anuncio === 'object' ? c.anuncio : {};
  const fondo = urlCol(c.fondo), logo = urlCol(c.logo), aImg = urlCol(an.imagen), aEnl = urlCol(an.enlace);
  if (fondo === null || logo === null || aImg === null) return { error: 'Las direcciones de imagen deben empezar con http:// o https://' };
  if (aEnl === null) return { error: 'El enlace del anuncio debe empezar con http:// o https://' };
  const o = {
    id, nombre, a: hexCol(c.a, '#0b3d91'), b: hexCol(c.b, '#020b1f'), tx: hexCol(c.tx, '#ffffff'),
    tema: TEMAS_COL.includes(c.tema) ? c.tema : 'liso',
    fuente: FUENTES_COL[c.fuente] ? c.fuente : 'helvetica',
    peso: ['400', '700', '900'].includes(String(c.peso)) ? String(c.peso) : '700',
    esp: (c.esp === 'normal' || /^\d{0,2}\.?\d{1,3}em$/.test(String(c.esp))) ? String(c.esp) : 'normal',
    mayus: !!c.mayus,
    patron: PATRONES_COL.includes(c.patron) ? c.patron : '', patronColor: hexCol(c.patronColor, '#ffffff'),
    anuncio: { titulo: String(an.titulo || '').trim().slice(0, 100), texto: String(an.texto || '').trim().slice(0, 300), imagen: aImg, enlace: aEnl, boton: String(an.boton || '').trim().slice(0, 40) }
  };
  /* Texto del cuadro (opcional): tamaño en % (50–250, 100 = normal) y posición del centro del nombre en % del cuadro (solo se guarda el par X+Y). */
  const textoSize = numCol(c.textoSize, 50, 250);
  if (textoSize != null && Math.round(textoSize) !== 100) o.textoSize = Math.round(textoSize);
  const textoX = numCol(c.textoX, 0, 100), textoY = numCol(c.textoY, 0, 100);
  if (textoX != null && textoY != null) { o.textoX = textoX; o.textoY = textoY; }
  if (c.panel === true) {
    const panelFondo = urlCol(c.panelFondo), panelLogo = urlCol(c.panelTituloLogo);
    if (panelFondo === null) return { error: 'La imagen de fondo del subpanel debe empezar con http:// o https://' };
    if (panelLogo === null) return { error: 'La imagen PNG del título debe empezar con http:// o https://' };
    o.panel = true;
    if (panelFondo) o.panelFondo = panelFondo;
    if (c.panelVertical === true) o.panelVertical = true;
    const panelTitulo = String(c.panelTitulo || '').trim().slice(0, 80);
    if (panelTitulo) o.panelTitulo = panelTitulo;
    o.panelTituloSize = Math.max(20, Math.min(90, Math.round(Number(c.panelTituloSize) || 42)));
    o.panelImagenZoom = Math.max(100, Math.min(300, Math.round(Number(c.panelImagenZoom) || 100)));
    o.panelImagenY = numCol(c.panelImagenY == null ? 50 : c.panelImagenY, 0, 100) ?? 50;
    o.panelImagenAltura = Math.max(30, Math.min(70, Math.round(Number(c.panelImagenAltura) || 43)));
    /* Encuadre horizontal de la imagen: si no viene, el sitio conserva el encuadre de antes (solo vertical). */
    const imgX = numCol(c.panelImagenX, 0, 100); if (imgX !== null) o.panelImagenX = imgX;
    /* Título como imagen PNG (sustituye al texto) y posición libre del título: X/Y van juntos o no se guardan. */
    if (panelLogo) { o.panelTituloLogo = panelLogo; o.panelTituloLogoSize = numCol(c.panelTituloLogoSize, 10, 90) ?? 40; }
    const titX = numCol(c.panelTituloX, 0, 100), titY = numCol(c.panelTituloY, 0, 100);
    if (titX !== null && titY !== null) { o.panelTituloX = titX; o.panelTituloY = titY; }
    const subcolecciones = [...new Set((Array.isArray(c.subcolecciones) ? c.subcolecciones : []).map(x => String(x || '').trim().toLowerCase()).filter(x => /^[a-z0-9][a-z0-9-]{0,39}$/.test(x) && x !== id))].slice(0, 60);
    o.subcolecciones = subcolecciones;
    o.panelColumnas = Math.max(1, Math.min(6, Math.round(Number(c.panelColumnas) || 3)));
  }
  if (c.mostrarInicio === false) o.mostrarInicio = false;
  if (fondo) { o.fondo = fondo; if (c.sinNombre) o.sinNombre = true; }
  if (logo) o.logo = logo;
  for (const k of ['tmdbEmpresas', 'tmdbPalabras', 'tmdbSagas', 'tmdbDirectores', 'tmdbReparto']) { const l = criteriosCol(c[k]); if (l.length) o[k] = l; }
  const cont = textosCol(c.tmdbEmpresasContiene).slice(0, 80); if (cont.length) o.tmdbEmpresasContiene = cont;       // solo texto: se busca dentro del nombre
  if (c.auto === false) o.auto = false;
  if (c.incluirSeries === true) o.incluirSeries = true;
  const exc = textosCol(c.excluir); if (exc.length) o.excluir = exc;
  /* Próximamente: películas de TMDB que todavía no están en la biblioteca. Se muestran en la colección como tarjeta sin enlace y, cuando se publican, entran solas. */
  const prox = (Array.isArray(c.proximamente) ? c.proximamente : []).slice(0, 100).map(x => {
    x = x && typeof x === 'object' ? x : {};
    const tmdb = Math.floor(Number(x.tmdb)), titulo = String(x.titulo || '').trim().slice(0, 200);
    if (!(tmdb > 0) || !titulo) return null;
    return { tmdb, titulo, tipo: x.tipo === 'serie' ? 'serie' : 'pelicula', anio: /^\d{4}$/.test(String(x.anio || '')) ? String(x.anio) : '',
      poster: /^\/[\w-]{1,60}\.(jpg|jpeg|png|webp)$/i.test(String(x.poster || '')) ? String(x.poster) : '' };      // solo la ruta de TMDB (/abc.jpg), nunca una dirección libre
  }).filter((x, i, a) => x && a.findIndex(y => y && y.tmdb === x.tmdb && (y.tipo === 'serie') === (x.tipo === 'serie')) === i);
  if (prox.length) o.proximamente = prox;
  const pel = textosCol(c.peliculas); if (pel.length) o.peliculas = pel;
  const ser = textosCol(c.series); if (ser.length) o.series = ser;
  /* Subcategorías (por ejemplo "Trilogía original" dentro de Star Wars): cada una con sus propias reglas. Lo que entra en una también pertenece a la colección. */
  const subs = (Array.isArray(c.subcategorias) ? c.subcategorias : []).slice(0, 30).map(s => {
    s = s && typeof s === 'object' ? s : {};
    const nom = String(s.nombre || '').trim().slice(0, 60); if (!nom) return null;
    const r = { nombre: nom };
    const sp = textosCol(s.peliculas).slice(0, 80); if (sp.length) r.peliculas = sp;
    for (const k of ['tmdbSagas', 'tmdbDirectores', 'tmdbReparto', 'tmdbEmpresas']) { const l = criteriosCol(s[k]).slice(0, 40); if (l.length) r[k] = l; }
    return r;
  }).filter(Boolean);
  if (subs.length) o.subcategorias = subs;
  return { col: o };
}
const datosCol = t => { try { const o = JSON.parse(t); return o && typeof o === 'object' && o.id ? o : null; } catch (e) { return null; } };
const colParaPagina = d => ({ ...d, fuente: FUENTES_COL[d.fuente] || FUENTES_COL.helvetica, peliculas: d.peliculas || [] });

/* ---- Secciones temáticas (como "Huluween"): una franja con carrusel de pósters (en el inicio o dentro de una colección)
   y una página propia (#/s/<id>) con banner de fotos y filas de películas. Se guardan en D1 y se validan igual que las colecciones. ---- */
const ANCLAS_INICIO = ['top', 'hero', 'cols', 'gens', 'cont', 'pop', 'gfil', 'grid', 'plat'];
const ANCLAS_COL = ['top', 'hero', 'pop', 'cro', 'subs', 'grid'];
const ANCLAS_SEC = new Set([...ANCLAS_INICIO, ...ANCLAS_COL]);
const rutaTmdb = v => /^\/[\w-]{1,60}\.(jpg|jpeg|png|webp)$/i.test(String(v || '')) ? String(v) : '';
function limpiarSec(s) {
  s = s && typeof s === 'object' ? s : {};
  const id = String(s.id || '').trim().toLowerCase(), nombre = String(s.nombre || '').trim().slice(0, 60);
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) return { error: 'El enlace corto solo puede llevar letras sin acento, números y guiones (máximo 40).' };
  if (!nombre) return { error: 'Escribe el nombre de la sección.' };
  const logo = urlCol(s.logo), fondo = urlCol(s.fondo);
  const banners = (Array.isArray(s.banners) ? s.banners : []).slice(0, 8).map(urlCol);
  if (logo === null || fondo === null || banners.includes(null)) return { error: 'Las direcciones de imagen deben empezar con http:// o https://' };
  const ubicacion = /^col:[a-z0-9][a-z0-9-]{0,39}$/.test(String(s.ubicacion || '')) ? String(s.ubicacion) : 'inicio';
  const anclas = ubicacion === 'inicio' ? ANCLAS_INICIO : ANCLAS_COL;
  const filas = (Array.isArray(s.filas) ? s.filas : []).slice(0, 12).map(f => {
    f = f && typeof f === 'object' ? f : {};
    const items = (Array.isArray(f.items) ? f.items : []).slice(0, 60).map(x => {
      x = x && typeof x === 'object' ? x : {};
      const tmdb = Math.floor(Number(x.tmdb)), titulo = String(x.titulo || '').trim().slice(0, 200);
      if (!(tmdb > 0) || !titulo) return null;
      return { tmdb, titulo, tipo: x.tipo === 'serie' ? 'serie' : 'pelicula', anio: /^\d{4}$/.test(String(x.anio || '')) ? String(x.anio) : '', poster: rutaTmdb(x.poster), fondo: rutaTmdb(x.fondo), ...(x.novedad ? { novedad: true } : {}) };
    }).filter((x, i, a) => x && a.findIndex(y => y && y.tmdb === x.tmdb) === i);
    const col = String(f.coleccion || '').trim().toLowerCase();
    return { titulo: String(f.titulo || '').trim().slice(0, 100), estilo: f.estilo === 'vertical' ? 'vertical' : 'horizontal', coleccion: /^[a-z0-9][a-z0-9-]{0,39}$/.test(col) ? col : '', items };
  });
  return { sec: {
    id, nombre, logo, fondo, banners: banners.filter(Boolean),
    etiqueta: String(s.etiqueta || '').trim().slice(0, 40), texto: String(s.texto || '').trim().slice(0, 200), boton: String(s.boton || '').trim().slice(0, 30),
    a: hexCol(s.a, '#0b3d91'), b: hexCol(s.b, '#020b1f'), tx: hexCol(s.tx, '#ffffff'),
    ubicacion, despues: anclas.includes(s.despues) ? s.despues : 'hero', orden: Math.max(0, Math.min(999, Math.floor(Number(s.orden)) || 0)),
    franja: s.franja !== false, filas
  } };
}
const datosSec = t => { try { const o = JSON.parse(t); return o && typeof o === 'object' && o.id ? o : null; } catch (e) { return null; } };

async function prepararEnlacesCompartidos(db) {
  await db.prepare('CREATE TABLE IF NOT EXISTS enlaces_compartidos (token TEXT PRIMARY KEY, tipo TEXT NOT NULL, destino TEXT NOT NULL, titulo TEXT NOT NULL, creado INTEGER NOT NULL, revocado INTEGER NOT NULL DEFAULT 0, nombre TEXT NOT NULL DEFAULT \'\') WITHOUT ROWID').run();
  try { await db.prepare("ALTER TABLE enlaces_compartidos ADD COLUMN nombre TEXT NOT NULL DEFAULT ''").run(); }
  catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
  await db.prepare('CREATE TABLE IF NOT EXISTS aperturas_compartidas (token TEXT NOT NULL, dispositivo TEXT NOT NULL, plataforma TEXT NOT NULL, navegador TEXT NOT NULL, ciudad TEXT NOT NULL DEFAULT \'\', region TEXT NOT NULL DEFAULT \'\', pais TEXT NOT NULL DEFAULT \'\', primera INTEGER NOT NULL, ultima INTEGER NOT NULL, aperturas INTEGER NOT NULL DEFAULT 1, descargas INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (token, dispositivo)) WITHOUT ROWID').run();
  for (const campo of ['ciudad', 'region', 'pais']) {
    try { await db.prepare(`ALTER TABLE aperturas_compartidas ADD COLUMN ${campo} TEXT NOT NULL DEFAULT ''`).run(); }
    catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
  }
  try { await db.prepare('ALTER TABLE aperturas_compartidas ADD COLUMN descargas INTEGER NOT NULL DEFAULT 0').run(); }
  catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
  for (const [tabla, col] of [['enlaces_compartidos', 'limite INTEGER NOT NULL DEFAULT 0'], ['aperturas_compartidas', 'prueba_inicio INTEGER NOT NULL DEFAULT 0'], ['enlaces_compartidos', "creador TEXT NOT NULL DEFAULT ''"]]) {   // enlaces de prueba corta (segundos)
    try { await db.prepare(`ALTER TABLE ${tabla} ADD COLUMN ${col}`).run(); }
    catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
  }
  await db.prepare('CREATE INDEX IF NOT EXISTS aperturas_compartidas_token ON aperturas_compartidas (token)').run();
  await db.prepare('CREATE TABLE IF NOT EXISTS solicitudes_compartidas (token TEXT NOT NULL, tmdb INTEGER NOT NULL, dispositivo TEXT NOT NULL, ip_hash TEXT NOT NULL DEFAULT \'\', pedido TEXT NOT NULL UNIQUE, creado INTEGER NOT NULL, PRIMARY KEY (token, tmdb)) WITHOUT ROWID').run();
  await db.prepare('CREATE INDEX IF NOT EXISTS solicitudes_compartidas_dispositivo ON solicitudes_compartidas (token, dispositivo, creado)').run();
}
let enlacesListos = false;
async function manejarEnlaceCompartido(db, cuerpo, cf = {}, headers, env, waitUntil, request) {
  const token = String(cuerpo.token || '').trim();
  if (!/^[A-Za-z0-9_-]{32,80}$/.test(token)) return json({ error: 'El enlace no es válido o ya no está disponible.' }, 404);
  if (!enlacesListos) { await prepararEnlacesCompartidos(db); enlacesListos = true; }
  const enlace = await db.prepare('SELECT token, tipo, destino, titulo, revocado, limite FROM enlaces_compartidos WHERE token = ?1').bind(token).first();
  if (!enlace || enlace.revocado) return json({ error: 'El enlace fue eliminado o ya no está disponible.' }, 410);
  if (cuerpo.op === 'validar') return json({ ok: true, tipo: enlace.tipo, destino: enlace.destino, titulo: enlace.titulo });
  if (cuerpo.op === 'solicitar') {
    if (enlace.tipo !== 'catalogo') return json({ error: 'Las solicitudes solo están habilitadas en el enlace del catálogo.' }, 403);
    if (String(cuerpo.ruta || '') !== '#/catalogo') return json({ error: 'La solicitud debe enviarse desde el catálogo compartido.' }, 403);
    const dispositivo = String(cuerpo.dispositivo || '').trim().toLowerCase();
    if (!/^[a-f0-9]{32,64}$/.test(dispositivo)) return json({ error: 'No pude identificar este dispositivo.' }, 400);
    const apertura = await db.prepare('SELECT 1 AS ok FROM aperturas_compartidas WHERE token = ?1 AND dispositivo = ?2').bind(token, dispositivo).first();
    if (!apertura) return json({ error: 'Abre el catálogo desde su enlace antes de solicitar.' }, 403);
    const tmdb = Math.floor(Number(cuerpo.tmdb)), titulo = String(cuerpo.titulo || '').trim().slice(0, 100);
    const anio = /^\d{4}$/.test(String(cuerpo.anio || '')) ? String(cuerpo.anio) : '';
    const poster = /^\/[\w.-]{1,60}$/.test(String(cuerpo.poster || '')) ? String(cuerpo.poster) : '';
    if (!(tmdb > 0) || !titulo) return json({ error: 'Solicitud no válida.' }, 400);
    await prepararEnlacesCompartidos(db);
    const anterior = await db.prepare('SELECT pedido FROM solicitudes_compartidas WHERE token = ?1 AND tmdb = ?2').bind(token, tmdb).first();
    if (anterior) return json({ error: 'Esta película ya fue solicitada desde este enlace.' }, 409);
    const ahora = Date.now(), dia = ahora - 86400000;
    const limiteDispositivo = await db.prepare('SELECT COUNT(*) AS n FROM solicitudes_compartidas WHERE token = ?1 AND dispositivo = ?2 AND creado > ?3').bind(token, dispositivo, dia).first();
    if (Number(limiteDispositivo && limiteDispositivo.n) >= 5) return json({ error: 'Este dispositivo alcanzó el límite de 5 solicitudes por día.' }, 429);
    const limiteEnlace = await db.prepare('SELECT COUNT(*) AS n FROM solicitudes_compartidas WHERE token = ?1 AND creado > ?2').bind(token, dia).first();
    if (Number(limiteEnlace && limiteEnlace.n) >= 100) return json({ error: 'El catálogo alcanzó el límite diario de solicitudes.' }, 429);
    const ip = String(headers && headers.get('CF-Connecting-IP') || ''), ipHash = ip ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(env.ADMIN_CLAVE || '') + '\0' + token + '\0' + ip))).slice(0, 16), b => b.toString(16).padStart(2, '0')).join('') : '';
    if (ipHash) {
      const limiteIp = await db.prepare('SELECT COUNT(*) AS n FROM solicitudes_compartidas WHERE token = ?1 AND ip_hash = ?2 AND creado > ?3').bind(token, ipHash, dia).first();
      if (Number(limiteIp && limiteIp.n) >= 15) return json({ error: 'Esta conexión alcanzó el límite diario de solicitudes.' }, 429);
    }
    const correo = 'catalogo+' + token + '@blackbox.invalid', pedido = 'cat_' + token.slice(0, 24) + '_' + tmdb;
    try {
      await db.batch([
        db.prepare('INSERT INTO solicitudes_compartidas (token, tmdb, dispositivo, ip_hash, pedido, creado) VALUES (?1, ?2, ?3, ?4, ?5, ?6)').bind(token, tmdb, dispositivo, ipHash, pedido, ahora),
        db.prepare("INSERT INTO pedidos (id, correo, tmdb, tipo, titulo, anio, poster, estado, creado, vale) VALUES (?1, ?2, ?3, 'movie', ?4, ?5, ?6, 'pendiente', ?7, 0)").bind(pedido, correo, tmdb, titulo, anio, poster, ahora),
      ]);
    } catch (e) {
      const duplicada = await db.prepare('SELECT pedido FROM solicitudes_compartidas WHERE token = ?1 AND tmdb = ?2').bind(token, tmdb).first();
      if (duplicada) return json({ error: 'Esta película ya fue solicitada desde este enlace.' }, 409);
      throw e;
    }
    let pendientes = 0; try { pendientes = Number((await db.prepare("SELECT COUNT(*) AS n FROM pedidos WHERE estado = 'pendiente'").first()).n || 0); } catch (e) {}
    const aviso = avisarAdmins(env, { titulo: 'Solicitud del catálogo compartido', texto: '«' + titulo + '»' + (anio ? ' (' + anio + ')' : '') + ' · sin cuenta' + (pendientes > 1 ? ' · ' + pendientes + ' pendientes' : ''), datos: { tipo: 'pedido_nuevo', id: pedido } });
    if (waitUntil) waitUntil(aviso);
    return json({ ok: true, pedido: { id: pedido, titulo, estado: 'pendiente' } });
  }
  /* Enlace de una película individual + cuenta abierta: la película se añade a Pedidos (la lista de la cuenta) y funciona
     aunque la cuenta no tenga suscripción. No gasta cupo del plan Plus ni vales. Una vez por enlace y cuenta. */
  if (cuerpo.op === 'reclamar') {
    if (enlace.tipo !== 'pelicula' || enlace.limite > 0) return json({ error: 'Este enlace no es de una película individual.' }, 403);
    const correo = request ? await correoDeSesion(request, db) : null;
    if (!correo) return json({ error: 'Inicia sesión para añadirla a tu cuenta.' }, 401);
    await db.prepare('CREATE TABLE IF NOT EXISTS reclamos_compartidos (token TEXT NOT NULL, correo TEXT NOT NULL, creado INTEGER NOT NULL, PRIMARY KEY (token, correo))').run();
    const previo = await db.prepare('SELECT 1 AS x FROM reclamos_compartidos WHERE token = ?1 AND correo = ?2').bind(token, correo).first();
    const tmdb = Math.floor(Number(cuerpo.tmdb)) || null;
    const antes = (await listaDe(db, correo)).some(x => x.t === enlace.titulo || (tmdb && x.id && Number(x.id) === tmdb));
    const r = await asignarLista(db, correo, enlace.titulo, tmdb, null);
    if (r.error) return json({ error: r.error }, r.status || 400);
    if (!previo) await db.prepare('INSERT OR IGNORE INTO reclamos_compartidos (token, correo, creado) VALUES (?1, ?2, ?3)').bind(token, correo, Date.now()).run();
    return json({ ok: true, agregada: !antes && !previo, yaEstaba: antes || !!previo, destino: enlace.destino, titulo: enlace.titulo, lista: r.lista });
  }
  if (cuerpo.op === 'descarga') {
    if (enlace.limite > 0) return json({ error: 'Las descargas no están incluidas en la prueba.' }, 403);
    const dispositivo = String(cuerpo.dispositivo || '').trim().toLowerCase();
    if (!/^[a-f0-9]{32,64}$/.test(dispositivo)) return json({ error: 'No pude identificar este dispositivo.' }, 400);
    await prepararEnlacesCompartidos(db);
    const r = await db.prepare('UPDATE aperturas_compartidas SET descargas = descargas + 1, ultima = ?1 WHERE token = ?2 AND dispositivo = ?3').bind(Date.now(), token, dispositivo).run();
    if (!r.meta || !r.meta.changes) return json({ error: 'No se encontró la apertura de este dispositivo para el enlace.' }, 403);
    return json({ ok: true });
  }
  /* Un día de acceso completo para quien abre un enlace compartido (compra). Se cuenta desde la primera apertura en ese dispositivo
     y el enlace revocado lo termina. Es solo para ver: no incluye el plan «Películas por pedido». */
  const conPrueba = ['pelicula', 'serie', 'coleccion', 'catalogo'].includes(enlace.tipo) && !(enlace.limite > 0);
  /* Prueba corta de una película (p. ej. 5 min): el reloj arranca al primer «Ver ahora» en ese dispositivo y no se reinicia. */
  if (cuerpo.op === 'limite') {
    const dispositivo = String(cuerpo.dispositivo || '').trim().toLowerCase();
    if (!(enlace.limite > 0) || !/^[a-f0-9]{32,64}$/.test(dispositivo)) return json({ error: 'Este enlace no es de prueba.' }, 400);
    const ap = await db.prepare('SELECT prueba_inicio FROM aperturas_compartidas WHERE token = ?1 AND dispositivo = ?2').bind(token, dispositivo).first();
    if (!ap) return json({ error: 'Abre el enlace antes de ver la película.' }, 403);
    let inicio = Number(ap.prueba_inicio) || 0;
    if (!inicio && cuerpo.accion === 'iniciar') { inicio = Date.now(); await db.prepare('UPDATE aperturas_compartidas SET prueba_inicio = ?1 WHERE token = ?2 AND dispositivo = ?3 AND prueba_inicio = 0').bind(inicio, token, dispositivo).run(); const n = await db.prepare('SELECT prueba_inicio FROM aperturas_compartidas WHERE token = ?1 AND dispositivo = ?2').bind(token, dispositivo).first(); inicio = Number(n.prueba_inicio) || inicio; }
    return json({ ok: true, total: enlace.limite * 1000, iniciado: !!inicio, restante: inicio ? Math.max(0, inicio + enlace.limite * 1000 - Date.now()) : enlace.limite * 1000 });
  }
  if (cuerpo.op === 'prueba') {
    const dispositivo = String(cuerpo.dispositivo || '').trim().toLowerCase();
    if (!conPrueba || !/^[a-f0-9]{32,64}$/.test(dispositivo)) return json({ ok: true, restante: 0 });
    await prepararEnlacesCompartidos(db);
    const ap = await db.prepare('SELECT primera FROM aperturas_compartidas WHERE token = ?1 AND dispositivo = ?2').bind(token, dispositivo).first();
    return json({ ok: true, restante: ap ? Math.max(0, Number(ap.primera) + DIA - Date.now()) : 0 });
  }
  if (cuerpo.op !== 'abrir') return json({ error: 'Operación no válida.' }, 400);
  const ruta = enlace.tipo === 'catalogo' ? '#/catalogo' : enlace.tipo === 'coleccion' ? '#/c/' + enlace.destino : '#/p/' + enlace.destino;
  if (String(cuerpo.ruta || '') !== ruta) return json({ error: 'El enlace no corresponde a este contenido.' }, 403);
  const dispositivo = String(cuerpo.dispositivo || '').trim(), plataforma = String(cuerpo.plataforma || 'Otro').trim().slice(0, 40), navegador = String(cuerpo.navegador || 'Navegador').trim().slice(0, 40);
  if (!/^[a-f0-9]{32,64}$/.test(dispositivo)) return json({ error: 'No pude identificar este dispositivo.' }, 400);
  const ciudad = String(cf.city || '').trim().slice(0, 80), region = String(cf.region || cf.regionCode || '').trim().slice(0, 80), pais = String(cf.country || '').trim().slice(0, 2).toUpperCase();
  const ahora = Date.now();
  await db.prepare(`INSERT INTO aperturas_compartidas (token, dispositivo, plataforma, navegador, ciudad, region, pais, primera, ultima, aperturas)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, 1)
    ON CONFLICT(token, dispositivo) DO UPDATE SET plataforma = ?3, navegador = ?4, ciudad = ?5, region = ?6, pais = ?7, ultima = ?8, aperturas = aperturas + 1`)
    .bind(token, dispositivo, plataforma, navegador, ciudad, region, pais, ahora).run();
  let restante = 0;
  if (conPrueba) { const ap = await db.prepare('SELECT primera FROM aperturas_compartidas WHERE token = ?1 AND dispositivo = ?2').bind(token, dispositivo).first(); restante = ap ? Math.max(0, Number(ap.primera) + DIA - ahora) : 0; }
  let limite;
  if (enlace.limite > 0) { const ap = await db.prepare('SELECT prueba_inicio FROM aperturas_compartidas WHERE token = ?1 AND dispositivo = ?2').bind(token, dispositivo).first(); const ini = Number(ap && ap.prueba_inicio) || 0; limite = { total: enlace.limite * 1000, iniciado: !!ini, restante: ini ? Math.max(0, ini + enlace.limite * 1000 - ahora) : enlace.limite * 1000 }; }
  return json({ ok: true, tipo: enlace.tipo, destino: enlace.destino, titulo: enlace.titulo, ...(conPrueba ? { prueba: { restante } } : {}), ...(limite ? { limite } : {}) });
}

async function manejar({ request, env, params, waitUntil }) {
  const db = env.DB;
  const posterDePedido = poster => /^\/[\w.-]{1,60}$/.test(String(poster || '')) ? 'https://image.tmdb.org/t/p/w500' + poster : '';
  const avisarAprobado = (correo, titulo, poster) => {
    const imagen = posterDePedido(poster);
    const p = avisarUsuario(env, correo, { titulo: 'Pedido aprobado', texto: 'Tu solicitud de «' + titulo + '» fue aprobada y ya está disponible en tu cuenta.', datos: { tipo: 'pedido_aprobado', titulo, ...(imagen ? { poster: imagen } : {}) } });
    if (waitUntil) waitUntil(p);
  };
  const kv = env.USUARIOS;          // KV viejo: solo se LEE una vez para copiar a D1 las películas que ya estaban publicadas

  const accion = params.accion;
  const esPost = request.method === 'POST';

  const origen = request.headers.get('Origin');
  if (esPost && origen) {
    let ok = false; try { ok = new URL(origen).host === new URL(request.url).host; } catch (e) {}
    if (!ok) return json({ error: 'Solicitud no permitida.' }, 403);
  }

  if (accion === 'app') return manejarApp(env, request);
  if (accion === 'app-download') return descargarApp(env, request);

  let cuerpo = {};
  if (esPost) { try { cuerpo = await request.json(); } catch (e) { return json({ error: 'Solicitud no válida.' }, 400); } }

  if (accion === 'descargar') return descargarArchivo(env, request);
  if (accion === 'compartido' && esPost) return manejarEnlaceCompartido(db, cuerpo, request.cf || {}, request.headers, env, waitUntil, request);

  if (accion === 'presencia' && esPost) {
    const dispositivo = String(cuerpo.dispositivo || '').toLowerCase(), plataforma = cuerpo.plataforma === 'app' ? 'app' : cuerpo.plataforma === 'web' ? 'web' : '';
    if (!/^[a-f0-9]{32,64}$/.test(dispositivo) || !plataforma) return json({ error: 'Identificador de actividad no válido.' }, 400);
    await asegurarPresencia(db);
    const correo = await correoDeSesion(request, db);
    const usuarioHash = correo ? await huellaCuenta(env, correo) : null;
    const ahora = Date.now();
    await db.prepare(`INSERT INTO presencia (dispositivo, plataforma, usuario_hash, actividad) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(dispositivo, plataforma) DO UPDATE SET usuario_hash = ?3, actividad = ?4`).bind(dispositivo, plataforma, usuarioHash, ahora).run();
    if (ahora - presenciaLimpieza > 6 * 60 * 60 * 1000) {
      presenciaLimpieza = ahora;
      await db.prepare('DELETE FROM presencia WHERE actividad < ?1').bind(ahora - 7 * 86400000).run();
    }
    return json({ ok: true });
  }

  if (accion === 'comentario' && esPost) {
    const mensaje = String(cuerpo.mensaje || '').trim().slice(0, 1000);
    const dispositivo = String(cuerpo.dispositivo || '').toLowerCase();
    if (mensaje.length < 2) return json({ error: 'Escribe un comentario antes de enviarlo.' }, 400);
    if (!/^[a-f0-9]{32,64}$/.test(dispositivo)) return json({ error: 'No se pudo identificar este dispositivo.' }, 400);
    let config = {};
    try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'mensaje_emergente'").first(); if (r && r.valor) config = JSON.parse(r.valor) || {}; } catch (e) {}
    if (!config.activo || config.comentarios === false) return json({ error: 'Los comentarios no están disponibles en este momento.' }, 403);
    await asegurarComentarios(db);
    const secreto = String(env.ADMIN_CLAVE || 'blackbox-comentarios');
    const dispositivoHash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(secreto + '\0' + dispositivo))).slice(0, 16), x => x.toString(16).padStart(2, '0')).join('');
    const ahora = Date.now();
    const recientes = await db.prepare('SELECT COUNT(*) AS n FROM comentarios WHERE dispositivo_hash = ?1 AND creado > ?2').bind(dispositivoHash, ahora - 60 * 60 * 1000).first();
    if (Number(recientes && recientes.n || 0) >= 5) return json({ error: 'Ya enviaste varios comentarios recientemente. Inténtalo más tarde.' }, 429);
    const correo = await correoDeSesion(request, db);
    await db.prepare('INSERT INTO comentarios (correo, mensaje, creado, dispositivo_hash) VALUES (?1, ?2, ?3, ?4)').bind(correo, mensaje, ahora, dispositivoHash).run();
    return json({ ok: true });
  }
  if (accion === 'comentario_respuestas' && esPost) {
    const dispositivo = String(cuerpo.dispositivo || '').toLowerCase();
    if (!/^[a-f0-9]{32,64}$/.test(dispositivo)) return json({ error: 'No se pudo identificar este dispositivo.' }, 400);
    await asegurarComentarios(db);
    const secreto = String(env.ADMIN_CLAVE || 'blackbox-comentarios');
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(secreto + '\0' + dispositivo))).slice(0, 16), x => x.toString(16).padStart(2, '0')).join('');
    const r = await db.prepare('SELECT id, mensaje, creado, respuesta, respondido FROM comentarios WHERE dispositivo_hash = ?1 AND respuesta IS NOT NULL ORDER BY creado ASC').bind(hash).all();
    return json({ items: r.results || [] });
  }

  /* Reproducciones de la biblioteca: conteo agregado sin asociarlo a cuentas o IPs. */
  if (accion === 'reproducciones') {
    await db.prepare('CREATE TABLE IF NOT EXISTS reproducciones (tmdb INTEGER NOT NULL, tipo TEXT NOT NULL, titulo TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0, actualizado INTEGER NOT NULL, PRIMARY KEY (tipo, tmdb)) WITHOUT ROWID').run();
    await db.prepare('CREATE TABLE IF NOT EXISTS reproducciones_eventos (evento TEXT PRIMARY KEY, fecha INTEGER NOT NULL) WITHOUT ROWID').run();
    await db.prepare('CREATE TABLE IF NOT EXISTS reproducciones_plataformas (tmdb INTEGER NOT NULL, tipo TEXT NOT NULL, plataforma TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tipo, tmdb, plataforma)) WITHOUT ROWID').run();
    await db.prepare('CREATE TABLE IF NOT EXISTS reproducciones_dispositivos (tmdb INTEGER NOT NULL, tipo TEXT NOT NULL, plataforma TEXT NOT NULL, dispositivo_hash TEXT NOT NULL, PRIMARY KEY (tipo, tmdb, plataforma, dispositivo_hash)) WITHOUT ROWID').run();
    if (request.method === 'GET') {
      const tipo = new URL(request.url).searchParams.get('tipo');
      const q = tipo === 'serie' || tipo === 'pelicula'
        ? await db.prepare('SELECT tmdb, tipo, titulo, total FROM reproducciones WHERE tipo = ?1 AND total > 0 ORDER BY total DESC, actualizado DESC LIMIT 100').bind(tipo).all()
        : await db.prepare('SELECT tmdb, tipo, titulo, total FROM reproducciones WHERE total > 0 ORDER BY total DESC, actualizado DESC LIMIT 200').all();
      return json({ items: q.results || [] });
    }
    if (request.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);
    const tmdb = Math.floor(Number(cuerpo.tmdb)), tipo = cuerpo.tipo === 'serie' ? 'serie' : 'pelicula';
    const titulo = String(cuerpo.titulo || '').trim().slice(0, 200);
    const evento = String(cuerpo.evento || '');
    if (!(tmdb > 0) || !titulo || !/^[A-Za-z0-9_-]{20,80}$/.test(evento)) return json({ error: 'Reproducción no válida.' }, 400);
    const plataforma = cuerpo.plataforma === 'app' ? 'app' : cuerpo.plataforma === 'web' ? 'web' : 'otro';
    const dispositivo = String(cuerpo.dispositivo || '').toLowerCase();
    const dispositivoHash = /^[a-f0-9]{32,64}$/.test(dispositivo)
      ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(env.ADMIN_CLAVE || 'blackbox-reproducciones') + '\0' + dispositivo))).slice(0, 16), x => x.toString(16).padStart(2, '0')).join('')
      : null;
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const huellaIp = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(ip)));
    const claveLimite = 'repro:' + Array.from(huellaIp.slice(0, 12), x => x.toString(16).padStart(2, '0')).join('');
    if (await intentosDe(db, claveLimite) >= 120) return json({ error: 'Se alcanzó el límite temporal de reproducciones.' }, 429);
    await sumarIntento(db, claveLimite, 600);
    const ahora = Date.now();
    const res = await db.batch([
      db.prepare('INSERT OR IGNORE INTO reproducciones_eventos (evento, fecha) VALUES (?1, ?2)').bind(evento, ahora),
      db.prepare(`INSERT INTO reproducciones (tmdb, tipo, titulo, total, actualizado)
        SELECT ?1, ?2, ?3, 1, ?4 WHERE changes() = 1
        ON CONFLICT(tipo, tmdb) DO UPDATE SET titulo = ?3, total = total + 1, actualizado = ?4`).bind(tmdb, tipo, titulo, ahora)
    ]);
    const contado = !!(res[0] && res[0].meta && res[0].meta.changes);
    if (contado) {
      try {                                                                 // si hay sesión, se anota también en el historial de esa cuenta
        const correoVe = await correoDeSesion(request, db);
        if (correoVe) { await asegurarHistorial(db); await db.prepare(`INSERT INTO historial_usuario (correo, tipo, tmdb, titulo, veces, primera, ultima) VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5)
          ON CONFLICT(correo, tipo, tmdb) DO UPDATE SET titulo = ?4, veces = veces + 1, ultima = ?5`).bind(correoVe, tipo, tmdb, titulo, ahora).run(); }
      } catch (e) { console.warn('[historial]', e && e.message); }
      await db.prepare(`INSERT INTO reproducciones_plataformas (tmdb, tipo, plataforma, total) VALUES (?1, ?2, ?3, 1)
        ON CONFLICT(tipo, tmdb, plataforma) DO UPDATE SET total = total + 1`).bind(tmdb, tipo, plataforma).run();
      if (dispositivoHash) await db.prepare('INSERT OR IGNORE INTO reproducciones_dispositivos (tmdb, tipo, plataforma, dispositivo_hash) VALUES (?1, ?2, ?3, ?4)')
        .bind(tmdb, tipo, plataforma, dispositivoHash).run();
    }
    return json({ ok: true, contado });
  }

  /* ---- Crear cuenta ---- */
  if (accion === 'registro' && esPost) {
    const correo = limpiarCorreo(cuerpo.correo);
    const clave = String(cuerpo.clave || '');
    if (correo.length > 254 || !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(correo)) return json({ error: 'Escribe un correo válido.' }, 400);
    if (clave.length < 8) return json({ error: 'La contraseña debe tener al menos 8 caracteres.' }, 400);
    if (clave.length > 200) return json({ error: 'La contraseña es demasiado larga.' }, 400);
    if (await db.prepare('SELECT 1 AS x FROM usuarios WHERE correo = ?1').bind(correo).first()) return json({ error: 'Ese correo ya tiene una cuenta. Inicia sesión.' }, 409);

    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await hashClave(clave, salt);
    try {
      await db.prepare('INSERT INTO usuarios (correo, salt, hash, creado) VALUES (?1, ?2, ?3, ?4)').bind(correo, b64(salt), b64(hash), Date.now()).run();
    } catch (e) {
      if (/unique|constraint/i.test(String(e && e.message))) return json({ error: 'Ese correo ya tiene una cuenta. Inicia sesión.' }, 409);
      throw e;
    }
    if (PRUEBA_DIAS > 0) await sumarDias(db, correo, PRUEBA_DIAS, 'basico');
    const token = await crearSesion(db, correo);
    return json({ correo, token, ...(await estadoDe(db, correo)) }, 200, { 'Set-Cookie': cookieSesion(token, SESION_DIAS) });
  }

  /* ---- Continuar con Google (entra si ya tiene cuenta con Google; si no, la crea) ---- */
  if (accion === 'google' && esPost) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const huella = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(ip))).slice(0, 12), x => x.toString(16).padStart(2, '0')).join('');
    const kGoogle = 'g:' + huella;
    if (await intentosDe(db, kGoogle) >= 60) return json({ error: 'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.' }, 429);
    await sumarIntento(db, kGoogle, 600);

    let g;
    try { g = await verificarGoogle(env, cuerpo.credencial); }
    catch (e) { return json({ error: 'No se pudo conectar con Google. Inténtalo de nuevo en un momento.' }, 502); }
    if (g.error) return json({ error: g.error }, g.status || 401);

    await asegurarGoogle(db); await asegurarBloqueos(db);
    let correo = null, nuevo = false;
    const previa = await db.prepare('SELECT correo FROM cuentas_google WHERE sub = ?1').bind(g.sub).first();
    if (previa) {
      if (await db.prepare('SELECT 1 AS x FROM usuarios WHERE correo = ?1').bind(previa.correo).first()) correo = previa.correo;
      else await db.prepare('DELETE FROM cuentas_google WHERE sub = ?1').bind(g.sub).run();      // la cuenta ya no existe (la eliminaron): se puede crear de nuevo
    }
    if (!correo) {
      /* Un correo que ya tiene cuenta con contraseña NO se une aquí: el registro normal no verifica el correo, así que alguien pudo
         crearla antes con un correo ajeno y quedarse con la contraseña. Esa persona debe entrar con su contraseña. */
      if (await db.prepare('SELECT 1 AS x FROM usuarios WHERE correo = ?1').bind(g.correo).first()) return json({ error: 'Ese correo ya tiene una cuenta con contraseña. Inicia sesión con tu correo y contraseña.' }, 409);
      const salt = crypto.getRandomValues(new Uint8Array(16)), sinClave = crypto.getRandomValues(new Uint8Array(32));   // sin contraseña: nadie puede entrar a esta cuenta con una
      try {
        await db.batch([
          db.prepare('INSERT INTO usuarios (correo, salt, hash, creado) VALUES (?1, ?2, ?3, ?4)').bind(g.correo, b64(salt), b64(sinClave), Date.now()),
          db.prepare('INSERT INTO cuentas_google (sub, correo, creado) VALUES (?1, ?2, ?3)').bind(g.sub, g.correo, Date.now()),
        ]);
      } catch (e) {
        if (!/unique|constraint/i.test(String(e && e.message))) throw e;
        const otra = await db.prepare('SELECT correo FROM cuentas_google WHERE sub = ?1').bind(g.sub).first();     // dos solicitudes a la vez: gana la primera
        if (!otra) return json({ error: 'Ese correo ya tiene una cuenta con contraseña. Inicia sesión con tu correo y contraseña.' }, 409);
      }
      correo = g.correo; nuevo = true;
      if (PRUEBA_DIAS > 0) await sumarDias(db, correo, PRUEBA_DIAS, 'basico');
    }
    if (await db.prepare('SELECT 1 AS x FROM usuarios_bloqueados WHERE correo = ?1').bind(correo).first()) return json({ error: 'Esta cuenta está bloqueada. Comunícate con el administrador.' }, 403);
    const token = await crearSesion(db, correo);
    return json({ correo, nuevo, token, ...(await estadoDe(db, correo)) }, 200, { 'Set-Cookie': cookieSesion(token, SESION_DIAS) });
  }

  /* ---- Iniciar sesión ---- */
  if (accion === 'entrar' && esPost) {
    const correo = limpiarCorreo(cuerpo.correo);
    const clave = String(cuerpo.clave || '');
    if (!correo || !clave || clave.length > 200) return json({ error: 'Correo o contraseña incorrectos.' }, 401);

    const kFallos = 'f:' + correo;
    const fallos = await intentosDe(db, kFallos);
    if (fallos >= 8) return json({ error: 'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.' }, 429);

    const u = await db.prepare('SELECT salt, hash FROM usuarios WHERE correo = ?1').bind(correo).first();
    let ok = false;
    if (u) ok = iguales(await hashClave(clave, deb64(u.salt)), deb64(u.hash));
    else await hashClave(clave, new Uint8Array(16));
    if (!ok) {
      if (u) {                                       // una cuenta creada con Google no tiene contraseña: se le dice cómo entrar en vez de "incorrectos"
        await asegurarGoogle(db);
        if (await db.prepare('SELECT 1 AS x FROM cuentas_google WHERE correo = ?1').bind(correo).first()) return json({ error: 'Esta cuenta se creó con Google. Usa «Continuar con Google» para entrar.' }, 401);
      }
      await sumarIntento(db, kFallos, 900);
      return json({ error: 'Correo o contraseña incorrectos.' }, 401);
    }
    if (fallos) await borrarIntentos(db, kFallos);
    await asegurarBloqueos(db);
    if (await db.prepare('SELECT 1 AS x FROM usuarios_bloqueados WHERE correo = ?1').bind(correo).first()) return json({ error: 'Esta cuenta está bloqueada. Comunícate con el administrador.' }, 403);
    const token = await crearSesion(db, correo);
    return json({ correo, token, ...(await estadoDe(db, correo)) }, 200, { 'Set-Cookie': cookieSesion(token, SESION_DIAS) });
  }

  /* ---- Notificaciones push: guardar / quitar el teléfono de esta cuenta ---- */
  if (accion === 'push' && esPost) {
    const correo = await correoDeSesion(request, db);
    if (!correo) return json({ error: 'Inicia sesión primero.' }, 401);
    const token = String(cuerpo.token || '').trim();
    if (token.length < 20 || token.length > 4096) return json({ error: 'Token no válido.' }, 400);
    await asegurarPush(db);
    const sonido = ['suave', 'sistema', 'silencio'].includes(String(cuerpo.sonido || '')) ? String(cuerpo.sonido) : 'suave';
    await db.prepare('INSERT INTO dispositivos (token, correo, plataforma, creado) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(token) DO UPDATE SET correo = ?2, plataforma = ?3, creado = ?4')
      .bind(token, correo, String(cuerpo.plataforma || '').slice(0, 20), Date.now()).run();
    await db.prepare('INSERT INTO dispositivos_preferencias (token, sonido) VALUES (?1, ?2) ON CONFLICT(token) DO UPDATE SET sonido = ?2').bind(token, sonido).run();
    await db.prepare('DELETE FROM dispositivos WHERE correo = ?1 AND token NOT IN (SELECT token FROM dispositivos WHERE correo = ?1 ORDER BY creado DESC LIMIT 10)').bind(correo).run();   // máximo 10 teléfonos por cuenta
    return json({ ok: true });
  }
  if (accion === 'pushquitar' && esPost) {
    await asegurarPush(db);
    await db.prepare('DELETE FROM dispositivos WHERE token = ?1').bind(String(cuerpo.token || '')).run();
    await db.prepare('DELETE FROM dispositivos_preferencias WHERE token = ?1').bind(String(cuerpo.token || '')).run();
    return json({ ok: true });
  }
  if (accion === 'pushprueba' && esPost) {
    const correo = await correoDeSesion(request, db);
    if (!correo) return json({ error: 'Inicia sesión en Black BOX para enviar una prueba.' }, 401);
    if (!env.FCM_SERVICE_ACCOUNT) return json({ error: 'El servicio de notificaciones todavía no está configurado.' }, 503);
    await asegurarPush(db);
    const dispositivos = await db.prepare('SELECT COUNT(*) AS total FROM dispositivos WHERE correo = ?1').bind(correo).first();
    if (!dispositivos || !dispositivos.total) return json({ error: 'No hay dispositivos de Black BOX registrados en esta cuenta. Activa las notificaciones primero.' }, 409);
    const clavePrueba = 'push-test:' + correo;
    if (await intentosDe(db, clavePrueba)) return json({ error: 'Espera un minuto antes de volver a enviar otra prueba.' }, 429);
    await sumarIntento(db, clavePrueba, 60);
    const resultado = await avisarUsuario(env, correo, { titulo: 'Notificación de prueba', texto: 'Las notificaciones de Black BOX funcionan en este dispositivo.', datos: { tipo: 'prueba' } });
    if (resultado.error === 'sin_configuracion') return json({ error: 'No se pudo conectar con el servicio de notificaciones.' }, 503);
    if (!resultado.enviados) return json({ error: 'No se pudo enviar la notificación de prueba.' }, 502);
    return json({ ok: true, enviados: resultado.enviados, fallidos: resultado.fallidos });
  }

  /* ---- Cerrar sesión ---- */
  if (accion === 'latido' && esPost) {
    const id = String(cuerpo.id || '').toLowerCase();
    if (!/^[a-f0-9]{16,64}$/.test(id)) return json({ error: 'Identificador no válido.' }, 400);
    const correo = await correoDeSesion(request, db);
    if (!correo) return json({ ok: true });                       // sin cuenta no hay límite que aplicar
    if (cuerpo.op === 'fin') { await asegurarPantallas(db); await db.prepare('DELETE FROM pantallas_activas WHERE correo = ?1 AND id = ?2').bind(correo, id).run(); return json({ ok: true }); }
    const acceso = await accesoDe(db, correo);
    if (!(await pantallaPermitida(db, correo, id, acceso))) {
      const n = limitePantallas(acceso);
      return json({ error: 'limite_pantallas', limite: n, mensaje: n === 1 ? 'Tu cuenta ya está reproduciendo un video en otro dispositivo. Tu plan permite 1 reproducción a la vez.' : 'Tu cuenta ya está reproduciendo ' + n + ' videos al mismo tiempo en otros dispositivos. Tu plan permite ' + n + ' a la vez.' }, 409);
    }
    return json({ ok: true });
  }

  if (accion === 'salir' && esPost) {
    for (const t of tokensDe(request)) await db.prepare('DELETE FROM sesiones WHERE token = ?1').bind(t).run();
    return json({ ok: true }, 200, { 'Set-Cookie': cookieSesion('', 0) });
  }

  /* ---- Estado ---- */
  if (accion === 'yo' && request.method === 'GET') {
    const sesion = await sesionDe(request, db), correo = sesion && sesion.correo;
    const google = String(env.GOOGLE_CLIENT_ID || '').trim();       // el ID de cliente es público: el navegador lo necesita para mostrar el botón de Google
    if (!correo) {
      await asegurarReemplazadas(db);
      for (const t of tokensDe(request))
        if (await db.prepare('SELECT 1 AS x FROM sesiones_reemplazadas WHERE token = ?1').bind(t).first())      // se avisa una vez: de paso se quita la cookie
          return json({ servicio: true, correo: '', codigoCanjeado: false, google, motivo: 'otro_dispositivo' }, 200, { 'Set-Cookie': cookieSesion('', 0) });
      return json({ servicio: true, correo: '', codigoCanjeado: false, google });
    }
    const codigoCanjeado = !!(await db.prepare('SELECT 1 AS x FROM codigos WHERE usado_por = ?1 LIMIT 1').bind(correo).first());
    // la sesión se renueva sola mientras se use: otros SESION_DIAS desde hoy (como mucho una escritura al día por sesión)
    const t = sesion.token, ahora = Date.now();
    await db.prepare('UPDATE sesiones SET expira = ?1 WHERE token = ?2 AND expira < ?3').bind(ahora + SESION_DIAS * DIA, t, ahora + (SESION_DIAS - 1) * DIA).run();
    // se devuelven las dos copias iguales: la cookie por cabecera y el token para el respaldo del dispositivo
    return json({ servicio: true, correo, token: t, codigoCanjeado, google, ...(await estadoDe(db, correo)) }, 200, { 'Set-Cookie': cookieSesion(t, SESION_DIAS) });
  }

  /* ---- Datos de la cuenta (progreso y capítulos vistos) ---- */
  if (accion === 'datos') {
    const correo = await correoDeSesion(request, db);
    if (!correo) return json({ error: 'Sin sesión.' }, 401);

    if (request.method === 'GET') {
      const d = await leerDatos(env, correo);
      return json({ datos: d ? d.datos : { prog: {}, vis: {} } });
    }
    if (esPost) {
      const d = cuerpo.datos;
      if (!d || typeof d !== 'object' || Array.isArray(d)) return json({ error: 'Datos no válidos.' }, 400);
      const obj = x => x && typeof x === 'object' && !Array.isArray(x);
      const limpio = {
        prog: limitarProgresoCuenta(obj(d.prog) ? d.prog : {}),
        vis: obj(d.vis) ? d.vis : {},
      };
      const previo = await leerDatos(env, correo);
      /* Perfiles (los manda la app): lista con nombre/avatar, perfiles borrados y el progreso de cada uno. La web no los manda: se conservan. */
      if (obj(d.perf) && Array.isArray(d.perf.lista) && obj(d.pp)) {
        const txt = (v, n) => String(v == null ? '' : v).slice(0, n);
        const lista = d.perf.lista.slice(0, 8).filter(x => obj(x) && x.id).map(x => ({ id: txt(x.id, 16), nombre: txt(x.nombre, 24) || 'Perfil', av: txt(x.av, 8), c: Number(x.c) | 0, f: Number(x.f) || 0 }));
        const pp = {}; lista.forEach(x => { const v = d.pp[x.id]; pp[x.id] = obj(v) ? { prog: limitarProgresoCuenta(obj(v.prog) ? v.prog : {}), vis: obj(v.vis) ? v.vis : {} } : { prog: {}, vis: {} }; });
        limpio.perf = { lista, activo: txt(d.perf.activo, 16), del: (Array.isArray(d.perf.del) ? d.perf.del : []).slice(0, 40).map(x => txt(x, 16)) };
        limpio.pp = pp;
      } else if (previo && previo.datos && previo.datos.perf) { limpio.perf = previo.datos.perf; limpio.pp = previo.datos.pp; }
      const texto = JSON.stringify({ datos: limpio, act: Date.now() });
      if (texto.length > 400000) return json({ error: 'Hay demasiados datos para guardar.' }, 413);
      if (previo && JSON.stringify(previo.datos) === JSON.stringify(limpio)) return json({ ok: true, sinCambios: true });   // si no cambió nada, no se guarda
      await guardarDatos(env, correo, texto);
      return json({ ok: true });
    }
  }

  /* ---- Canjear un código ---- */
  /* Enlaces compartidos desde la página principal: solo cuentas de administrador. «listar» desglosa los enlaces ya generados de una película;
     «crear» genera uno nuevo (queda registrado en Administración con el correo de quien lo creó). */
  if (accion === 'enlaces_admin' && esPost) {
    const correo = await correoDeSesion(request, db);
    if (!correo || !(await esCuentaAdmin(db, correo))) return json({ error: 'Solo las cuentas de administrador pueden compartir enlaces.' }, 403);
    await prepararEnlacesCompartidos(db);
    if (cuerpo.op === 'nombre' || cuerpo.op === 'dispositivos') {
      const token = String(cuerpo.token || '').trim();
      if (!/^[A-Za-z0-9_-]{32,80}$/.test(token)) return json({ error: 'El enlace no es válido.' }, 400);
      const e = await db.prepare("SELECT token, limite FROM enlaces_compartidos WHERE token = ?1 AND tipo = 'pelicula'").bind(token).first();
      if (!e) return json({ error: 'No encontré ese enlace.' }, 404);
      if (cuerpo.op === 'nombre') {
        const nombre = String(cuerpo.nombre || '').trim().slice(0, 100);
        await db.prepare('UPDATE enlaces_compartidos SET nombre = ?1 WHERE token = ?2').bind(nombre, token).run();
        return json({ ok: true, nombre });
      }
      const d = await db.prepare('SELECT substr(dispositivo, 1, 6) AS id_dispositivo, plataforma, navegador, ciudad, region, pais, primera, ultima, aperturas, descargas, prueba_inicio FROM aperturas_compartidas WHERE token = ?1 ORDER BY ultima DESC LIMIT 200').bind(token).all();
      return json({ dispositivos: d.results.map(x => ({ ...x, prueba_inicio: Number(x.prueba_inicio) || 0 })) });
    }
    const destino = String(cuerpo.destino || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,119}$/.test(destino)) return json({ error: 'La película no es válida.' }, 400);
    if (cuerpo.op === 'crear') {
      const titulo = String(cuerpo.titulo || '').trim().slice(0, 160); if (!titulo) return json({ error: 'Falta el título.' }, 400);
      const token = b64url(crypto.getRandomValues(new Uint8Array(24))), creado = Date.now();
      await db.prepare('INSERT INTO enlaces_compartidos (token, tipo, destino, titulo, creado, revocado, nombre, limite, creador) VALUES (?1, \'pelicula\', ?2, ?3, ?4, 0, ?3, 0, ?5)').bind(token, destino, titulo, creado, correo).run();
      return json({ ok: true, item: { token, nombre: titulo, creado, limite: 0, creador: correo, dispositivos: 0 } });
    }
    const r = await db.prepare(`SELECT e.token, e.nombre, e.creado, e.limite, e.creador, COUNT(a.dispositivo) AS dispositivos FROM enlaces_compartidos e
      LEFT JOIN aperturas_compartidas a ON a.token = e.token WHERE e.tipo = 'pelicula' AND e.destino = ?1 AND e.revocado = 0 GROUP BY e.token ORDER BY e.creado DESC LIMIT 100`).bind(destino).all();
    return json({ items: r.results.map(x => ({ token: x.token, nombre: x.nombre, creado: x.creado, limite: x.limite | 0, creador: x.creador || '', dispositivos: x.dispositivos | 0 })) });
  }

  if (accion === 'canjear' && esPost) {
    const correo = await correoDeSesion(request, db);
    if (!correo) return json({ error: 'Inicia sesión para canjear un código.' }, 401);

    const kFallos = 'rf:' + correo;
    const fallos = await intentosDe(db, kFallos);
    if (fallos >= 8) return json({ error: 'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.' }, 429);

    const codigo = normalizarCodigo(cuerpo.codigo);
    const c = codigo ? await db.prepare('SELECT plan, dias, peliculas, usado_por FROM codigos WHERE codigo = ?1').bind(codigo).first() : null;
    // el UPDATE solo funciona si el código sigue sin usar: dos canjes a la vez no pueden gastarlo dos veces
    const canjeFecha = Date.now();
    const tomado = c && !c.usado_por
      ? await db.prepare('UPDATE codigos SET usado_por = ?1, usado_fecha = ?2 WHERE codigo = ?3 AND usado_por IS NULL').bind(correo, canjeFecha, codigo).run()
      : null;
    if (!tomado || !tomado.meta || tomado.meta.changes !== 1) {
      await sumarIntento(db, kFallos, 900);
      return json({ error: 'Código no válido o ya usado.' }, 400);
    }
    const cf = request.cf || {};
    const paisBruto = String(cf.country || request.headers.get('CF-IPCountry') || '').trim().toUpperCase();
    const pais = /^[A-Z]{2}$/.test(paisBruto) ? paisBruto : null;
    const ciudad = String(cf.city || '').trim().slice(0, 80) || null;
    try {
      await db.prepare('CREATE TABLE IF NOT EXISTS codigos_canje_info (codigo TEXT PRIMARY KEY, pais TEXT, ciudad TEXT, canjeado INTEGER NOT NULL) WITHOUT ROWID').run();
      await db.prepare('INSERT INTO codigos_canje_info (codigo, pais, ciudad, canjeado) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(codigo) DO UPDATE SET pais = ?2, ciudad = ?3, canjeado = ?4')
        .bind(codigo, pais, ciudad, canjeFecha).run();
    } catch (e) { console.error('[canje] No se pudo guardar la ubicación aproximada.', e && e.message); }
    const esVale = c.plan === 'pedidos' && Number(c.peliculas) > 0;      // los códigos de plan "pedidos" por días siguen funcionando
    const acceso = esVale ? await ajustarVales(db, correo, Math.floor(c.peliculas)) : await sumarDias(db, correo, c.dias, c.plan);
    if (fallos) await borrarIntentos(db, kFallos);
    return json({ acceso, lista: await listaDe(db, correo), canjeado: { dias: c.dias ?? undefined, plan: c.plan, peliculas: c.peliculas ?? undefined } });
  }

  /* ---- Pedidos del cliente ---- */
  if (accion === 'pedidos' && request.method === 'GET') {
    const correo = await correoDeSesion(request, db);
    if (!correo) return json({ error: 'Sin sesión.' }, 401);
    const mios = (await pedidosDe(db, correo)).slice(0, 100);
    const acc = await accesoDe(db, correo), cupo = cupoPlus(acc, await pedidosDe(db, correo));
    return json({ pedidos: mios, lista: await listaDe(db, correo), ...(cupo ? { cupo } : {}) });
  }
  if (accion === 'pedir' && esPost) {
    const correo = await correoDeSesion(request, db);
    if (!correo) return json({ error: 'Inicia sesión para hacer un pedido.' }, 401);
    const acc = await accesoDe(db, correo);
    const porVales = acc.canje && !acc.activo;                 // plan "Películas por pedido": cada película cuesta 1 vale
    if (porVales) {
      if (acc.vales < 1) return json({ error: 'Ya canjeaste todas tus películas. Canjea otro código para pedir otra.' }, 403);
    } else if (!acc.activo || !PLANES_CON_PEDIDOS.includes(acc.plan)) return json({ error: 'Tu plan no incluye pedidos.' }, 403);

    const tmdb = Math.floor(Number(cuerpo.tmdb));
    const tipo = cuerpo.tipo === 'tv' ? 'tv' : 'movie';
    const titulo = String(cuerpo.titulo || '').trim().slice(0, 100);
    const anio = /^\d{4}$/.test(String(cuerpo.anio || '')) ? String(cuerpo.anio) : '';
    const poster = /^\/[\w.-]{1,60}$/.test(String(cuerpo.poster || '')) ? String(cuerpo.poster) : '';
    if (!(tmdb > 0) || !titulo) return json({ error: 'Pedido no válido.' }, 400);
    if (porVales && tipo === 'tv') return json({ error: 'Con este plan solo puedes pedir películas.' }, 400);

    /* La película ya está en la biblioteca: se agrega directo a la lista de la cuenta (cuesta 1 vale si es por vales) */
    const biblioteca = String(cuerpo.biblioteca || '').trim().slice(0, 200);
    if (biblioteca) {
      const yaEnLista = (await listaDe(db, correo)).some(x => x.t === biblioteca || (x.id && Number(x.id) === tmdb));
      const r = await asignarLista(db, correo, biblioteca, tmdb, null);
      if (r.error) return json({ error: r.error }, r.status);
      const vales = porVales && !yaEnLista ? (await ajustarVales(db, correo, -1)).vales : acc.vales;
      return json({ lista: r.lista, ...(porVales ? { vales } : {}) });
    }

    const mios = await pedidosDe(db, correo);
    if (mios.some(x => x.tmdb === tmdb && x.tipo === tipo && x.estado !== 'rechazado')) return json({ error: 'Ya hiciste este pedido.' }, 409);
    const cupo = !porVales ? cupoPlus(acc, mios) : null;
    if (cupo) {
      const c = tipo === 'tv' ? cupo.series : cupo.peliculas;
      if (c.usados >= c.max) return json({ error: tipo === 'tv' ? 'Ya usaste tus ' + c.max + ' solicitudes de series de este mes. Se renuevan el día 1.' : 'Ya usaste tus ' + c.max + ' solicitudes de películas de este mes. Se renuevan el día 1.', cupo }, 429);
    }
    if (mios.filter(x => x.estado === 'pendiente').length >= 10) return json({ error: 'Tienes 10 pedidos pendientes. Espera a que se cumplan algunos.' }, 429);

    const id = Date.now().toString(36) + b64url(crypto.getRandomValues(new Uint8Array(4)));
    const creado = Date.now();
    const ped = { id, correo, tmdb, tipo, titulo, anio, poster, estado: 'pendiente', creado, ...(porVales ? { vale: true } : {}) };
    const pasos = [db.prepare("INSERT INTO pedidos (id, correo, tmdb, tipo, titulo, anio, poster, estado, creado, vale) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pendiente', ?8, ?9)")
      .bind(id, correo, tmdb, tipo, titulo, anio, poster, creado, porVales ? 1 : 0)];
    if (porVales) pasos.push(db.prepare('UPDATE usuarios SET vales = MAX(0, vales - 1) WHERE correo = ?1').bind(correo));
    await db.batch(pasos);                                     // el pedido y el vale se guardan juntos o no se guarda ninguno
    {                                                          // aviso al administrador (app Black BOX Admin): «Nuevo pedido»
      let pend = 0; try { pend = (await db.prepare("SELECT COUNT(*) AS n FROM pedidos WHERE estado = 'pendiente'").first()).n || 0; } catch (e) {}
      const pa = avisarAdmins(env, { titulo: 'Nuevo pedido', texto: '«' + titulo + '»' + (anio ? ' (' + anio + ')' : '') + ' · ' + correo + (pend > 1 ? ' · ' + pend + ' pendientes' : ''), datos: { tipo: 'pedido_nuevo', id } });
      if (waitUntil) waitUntil(pa);
    }
    const vales = porVales ? (await accesoDe(db, correo)).vales : undefined;
    return json({ pedido: ped, ...(porVales ? { vales } : {}), ...(cupo ? { cupo: cupoPlus(acc, [ped, ...mios]) } : {}) });
  }

  /* ---- ads.txt y app-ads.txt (los pide Google para los anuncios) ---- */
  if (accion === 'adstxt' && request.method === 'GET') {
    let g = limpiarGoogle({});
    try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'anuncios'").first(); if (r && r.valor) g = limpiarAnuncios(JSON.parse(r.valor)).google; } catch (e) {}
    const t = adsTxtDe(g);
    return new Response(t || '# Sin anuncios de Google configurados.\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300' } });
  }

  /* ---- Películas publicadas desde el panel (D1) ---- */
  if (accion === 'extras' && request.method === 'GET') {
    let items = [];
    try {
      if (db) {
        await prepararCatalogo(db, kv);
        const r = await db.prepare('SELECT titulo, tmdb, link, tipo, episodios, version, proximamente, creado, actualizado, novedades FROM publicados ORDER BY creado, tmdb').all();
        items = r.results.map(i => { const eps = epsDe(i.episodios), px = !!i.proximamente; return { titulo: i.titulo, tmdb: i.tmdb, link: px ? '' : i.link, version: i.version === 'subtitulada' ? 'subtitulada' : 'latino', creado: i.creado, actualizado: i.actualizado, ...(px ? { proximamente: true } : {}), ...(i.tipo === 'serie' ? { tipo: 'serie', nov: epsDe(i.novedades) } : {}), ...(!px && Object.keys(eps).length ? { episodios: eps } : {}) }; });
      }
    } catch (e) { console.error('[extras]', e && e.message); }
    let cols = [], ordenCols = [];
    try { if (db) {
      const r = await db.prepare('SELECT datos FROM colecciones ORDER BY creado, id').all();
      cols = r.results.map(x => datosCol(x.datos)).filter(Boolean).map(colParaPagina);
      const o = await db.prepare("SELECT valor FROM meta WHERE clave = 'colecciones_orden'").first();
      if (o && o.valor) { try { const v = JSON.parse(o.valor); if (Array.isArray(v)) ordenCols = v.filter(x => /^[a-z0-9][a-z0-9-]{0,39}$/.test(String(x))).slice(0, 100); } catch (e) {} }
      if (ordenCols.length) { const p = new Map(ordenCols.map((id, i) => [id, i])); cols.sort((a, b) => (p.get(a.id) ?? Infinity) - (p.get(b.id) ?? Infinity)); }
    } } catch (e) { console.error('[extras colecciones]', e && e.message); }
    let secs = [];
    try { if (db) { const r = await db.prepare('SELECT datos FROM secciones ORDER BY creado, id').all(); secs = r.results.map(x => datosSec(x.datos)).filter(Boolean); } } catch (e) { console.error('[extras secciones]', e && e.message); }
    let acc = {};
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'acceso'").first(); if (r && r.valor) acc = JSON.parse(r.valor) || {}; } } catch (e) {}
    let efe = {};
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'efectos'").first(); if (r && r.valor) efe = JSON.parse(r.valor) || {}; } } catch (e) {}
    let inter = {};
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'interacciones'").first(); if (r && r.valor) inter = JSON.parse(r.valor) || {}; } } catch (e) {}
    let introdb = [];
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'introdb'").first(); if (r && r.valor) introdb = JSON.parse(r.valor) || []; } } catch (e) {}
    let introdbAviso = { segundos: 5 };
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'introdb_aviso'").first(); if (r && r.valor) { const v = JSON.parse(r.valor); const n = Number(v && v.segundos); if (Number.isInteger(n)) introdbAviso.segundos = Math.max(-300, Math.min(600, n)); } } } catch (e) {}
    let tem = [];
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'tematicas'").first(); if (r && r.valor) { const v = JSON.parse(r.valor); if (Array.isArray(v)) tem = v; } } } catch (e) {}
    let sug = {};
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'sugerencia'").first(); if (r && r.valor) sug = JSON.parse(r.valor) || {}; } } catch (e) {}
    let mensajeEmergente = {};
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'mensaje_emergente'").first(); if (r && r.valor) mensajeEmergente = JSON.parse(r.valor) || {}; } } catch (e) {}
    let camEx = [];
    try { if (db) camEx = await leerCam(db); } catch (e) {}
    let banEx = [];
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'banner_excluidos'").first(); if (r && r.valor) banEx = limpiarBannerExcluidos(JSON.parse(r.valor)); } } catch (e) {}
    let banAnio = false;
    try { if (db) banAnio = await leerAzarAnio(db); } catch (e) {}
    let banAj = { h: {}, v: {} };
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'banner_ajustes'").first(); if (r && r.valor) banAj = limpiarBannerAjustes(JSON.parse(r.valor)); } } catch (e) {}
    let tvHome = limpiarTvHome({});
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'android_tv_home'").first(); if (r && r.valor) tvHome = limpiarTvHome(JSON.parse(r.valor)); } } catch (e) {}
    let ban = [];
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'banner'").first(); if (r && r.valor) ban = limpiarBanner(JSON.parse(r.valor)); } } catch (e) {}
    let anun = limpiarAnuncios({});
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'anuncios'").first(); if (r && r.valor) anun = limpiarAnuncios(JSON.parse(r.valor)); } } catch (e) {}
    anun = { activo: anun.activo, items: anun.items.filter(x => x.activo), google: anun.google };
    const js ='window.ANUNCIOS_EXTRA=' + JSON.stringify(anun).replace(/</g, '\\u003c') + ';window.PELICULAS_EXTRA=' + JSON.stringify(items).replace(/</g, '\\u003c') + ';window.COLECCIONES_EXTRA=' + JSON.stringify(cols).replace(/</g, '\\u003c') + ';window.COLECCIONES_ORDEN=' + JSON.stringify(ordenCols) + ';window.SECCIONES_EXTRA=' + JSON.stringify(secs).replace(/</g, '\\u003c') + ';window.TEMATICAS_EXTRA=' + JSON.stringify(tem).replace(/</g, '\\u003c') + ';window.ACCESO_EXTRA=' + JSON.stringify(acc).replace(/</g, '\\u003c') + ';window.EFECTOS_EXTRA=' + JSON.stringify(efe).replace(/</g, '\\u003c') + ';window.INTERACCIONES_EXTRA=' + JSON.stringify(inter).replace(/</g, '\\u003c') + ';window.INTRODB_EXTRA=' + JSON.stringify(introdb).replace(/</g, '\\u003c') + ';window.INTRODB_AVISO_EXTRA=' + JSON.stringify(introdbAviso) + ';window.SUGERENCIA_EXTRA=' + JSON.stringify(sug).replace(/</g, '\\u003c') + ';window.MENSAJE_EMERGENTE=' + JSON.stringify(mensajeEmergente).replace(/</g, '\\u003c') + ';window.BANNER_EXTRA=' + JSON.stringify(ban).replace(/</g, '\\u003c') + ';window.BANNER_AJUSTES=' + JSON.stringify(banAj) + ';window.TV_HOME_AJUSTES=' + JSON.stringify(tvHome) + ';window.BANNER_EXCLUIDOS=' + JSON.stringify(banEx).replace(/</g, '\\u003c') + ';window.BANNER_AZAR_ANIO=' + (banAnio ? 'true' : 'false') + ';window.CAM_EXTRA=' + JSON.stringify(camEx).replace(/</g, '\\u003c') + ';';
    let telegram = '';
    try { if (db) { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'telegram_contacto'").first(); telegram = telegramValido(r && r.valor); } } catch (e) {}
    return new Response('window.TELEGRAM_CONTACTO=' + JSON.stringify(telegram) + ';' + js, { headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' } });
  }

  /* ---- Administración ---- */
  if (accion === 'admin' && esPost) {
    if (!env.ADMIN_CLAVE) return json({ error: 'Falta configurar ADMIN_CLAVE en Cloudflare.' }, 503);
    if (!(await mismaClave(String(cuerpo.clave || ''), String(env.ADMIN_CLAVE)))) {
      return json({ error: 'Clave incorrecta.' }, 401);
    }

    if (cuerpo.op === 'verificar_clave') return json({ ok: true, claveValida: true });

    if (cuerpo.op === 'presencia') {
      await asegurarPresencia(db);
      const ahora = Date.now(), desde = ahora - 180000;
      const r = await db.prepare('SELECT dispositivo, plataforma, usuario_hash, actividad FROM presencia WHERE actividad >= ?1').bind(desde).all();
      const filas = r.results || [], tomar = (plataforma, campo) => new Set(filas.filter(x => x.plataforma === plataforma && x[campo]).map(x => x[campo]));
      const dispositivosWeb = tomar('web', 'dispositivo'), dispositivosApp = tomar('app', 'dispositivo');
      const cuentasWeb = tomar('web', 'usuario_hash'), cuentasApp = tomar('app', 'usuario_hash');
      const anonimosWeb = tomar('web', 'dispositivo'); filas.filter(x => x.plataforma === 'web' && x.usuario_hash).forEach(x => anonimosWeb.delete(x.dispositivo));
      const anonimosApp = tomar('app', 'dispositivo'); filas.filter(x => x.plataforma === 'app' && x.usuario_hash).forEach(x => anonimosApp.delete(x.dispositivo));
      const interseccion = (a, b) => [...a].filter(x => b.has(x)).length;

      /* Enlace con las cuentas que canjearon códigos: de cada una se calcula la misma huella que guarda la presencia y se busca entre las activas. */
      const activas = new Map();                                      // huella → { plataformas, última actividad }
      filas.forEach(x => {
        if (!x.usuario_hash) return;
        const a = activas.get(x.usuario_hash) || { plataformas: new Set(), actividad: 0 };
        a.plataformas.add(x.plataforma); a.actividad = Math.max(a.actividad, Number(x.actividad) || 0); activas.set(x.usuario_hash, a);
      });
      const LIMITE_CODIGOS = 5000, LIMITE_LISTA = 300;
      const enlace = { cuentasActivas: activas.size, conCodigo: 0, sinCodigo: activas.size, cuentas: [], parcial: false };
      if (activas.size) {
        await asegurarBloqueos(db);
        const rc = await db.prepare('SELECT c.usado_por AS correo, c.codigo, c.plan, c.dias, c.peliculas, c.usado_fecha, u.plan AS plan_actual, u.vence, u.vales, u.canje FROM codigos c JOIN usuarios u ON u.correo = c.usado_por WHERE c.usado_por IS NOT NULL ORDER BY c.usado_fecha DESC LIMIT ?1').bind(LIMITE_CODIGOS).all();
        const filasCodigos = rc.results || [], porCorreo = new Map();
        enlace.parcial = filasCodigos.length >= LIMITE_CODIGOS;       // hay más códigos canjeados de los que se revisan: alguna cuenta antigua podría faltar
        for (const k of filasCodigos) {
          let c = porCorreo.get(k.correo);
          if (!c) porCorreo.set(k.correo, c = { correo: k.correo, plan: k.plan_actual || null, vence: k.vence || 0, vales: k.vales | 0, canje: !!k.canje, total: 0, codigos: [] });
          c.total++;
          if (c.codigos.length < 5) c.codigos.push({ codigo: k.codigo, plan: k.plan, ...(k.dias != null ? { dias: k.dias } : {}), ...(k.peliculas != null ? { peliculas: k.peliculas } : {}), fecha: k.usado_fecha || 0 });
        }
        const correos = [...porCorreo.keys()], huellas = await Promise.all(correos.map(c => huellaCuenta(env, c)));
        const bloqueados = new Set(((await db.prepare('SELECT correo FROM usuarios_bloqueados').all()).results || []).map(x => x.correo));
        const encontradas = [];
        correos.forEach((correo, i) => {
          const a = activas.get(huellas[i]); if (!a) return;
          const c = porCorreo.get(correo), sinVence = PLANES_SIN_VENCE.includes(c.plan), vence = sinVence ? SIN_FIN : c.vence;
          encontradas.push({ correo, plataformas: [...a.plataformas].sort(), actividad: a.actividad, plan: c.plan, sinVence, vence, vigente: sinVence || vence > ahora, vales: c.vales, canje: c.canje, bloqueado: bloqueados.has(correo), totalCodigos: c.total, codigos: c.codigos });
        });
        encontradas.sort((a, b) => b.actividad - a.actividad);
        enlace.conCodigo = encontradas.length; enlace.sinCodigo = activas.size - encontradas.length; enlace.cuentas = encontradas.slice(0, LIMITE_LISTA);
      }
      return json({
        web: { cuentas: cuentasWeb.size, anonimos: anonimosWeb.size, dispositivos: dispositivosWeb.size, usuarios: cuentasWeb.size + anonimosWeb.size },
        app: { cuentas: cuentasApp.size, anonimos: anonimosApp.size, dispositivos: dispositivosApp.size, usuarios: cuentasApp.size + anonimosApp.size },
        ambos: { cuentas: interseccion(cuentasWeb, cuentasApp), dispositivos: interseccion(dispositivosWeb, dispositivosApp) },
        enlace,
        actualizado: ahora, ventanaSegundos: 180
      });
    }

    if (cuerpo.op === 'reproducciones_admin') {
      await db.prepare('CREATE TABLE IF NOT EXISTS reproducciones (tmdb INTEGER NOT NULL, tipo TEXT NOT NULL, titulo TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0, actualizado INTEGER NOT NULL, PRIMARY KEY (tipo, tmdb)) WITHOUT ROWID').run();
      await db.prepare('CREATE TABLE IF NOT EXISTS reproducciones_plataformas (tmdb INTEGER NOT NULL, tipo TEXT NOT NULL, plataforma TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tipo, tmdb, plataforma)) WITHOUT ROWID').run();
      await db.prepare('CREATE TABLE IF NOT EXISTS reproducciones_dispositivos (tmdb INTEGER NOT NULL, tipo TEXT NOT NULL, plataforma TEXT NOT NULL, dispositivo_hash TEXT NOT NULL, PRIMARY KEY (tipo, tmdb, plataforma, dispositivo_hash)) WITHOUT ROWID').run();
      const base = await db.prepare('SELECT tmdb, tipo, titulo, total FROM reproducciones WHERE total > 0 ORDER BY total DESC, actualizado DESC LIMIT 10').all();
      const items = base.results || [];
      if (!items.length) return json({ items: [] });
      const detalle = await db.prepare(`SELECT p.tmdb, p.tipo, p.plataforma, p.total AS reproducciones, COUNT(DISTINCT d.dispositivo_hash) AS dispositivos
        FROM reproducciones_plataformas p
        LEFT JOIN reproducciones_dispositivos d ON d.tmdb = p.tmdb AND d.tipo = p.tipo AND d.plataforma = p.plataforma
        INNER JOIN (SELECT tmdb, tipo FROM reproducciones WHERE total > 0 ORDER BY total DESC, actualizado DESC LIMIT 10) t
          ON t.tmdb = p.tmdb AND t.tipo = p.tipo
        GROUP BY p.tmdb, p.tipo, p.plataforma, p.total`).all();
      const porTitulo = new Map();
      (detalle.results || []).forEach(x => {
        const key = x.tipo + ':' + x.tmdb;
        if (!porTitulo.has(key)) porTitulo.set(key, {});
        porTitulo.get(key)[x.plataforma] = { reproducciones: Number(x.reproducciones || 0), dispositivos: Number(x.dispositivos || 0) };
      });
      return json({ items: items.map(x => ({ ...x, plataformas: porTitulo.get(x.tipo + ':' + x.tmdb) || {} })) });
    }

    if (cuerpo.op === 'mensaje_emergente') {
      let item = {};
      try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'mensaje_emergente'").first(); if (r && r.valor) item = JSON.parse(r.valor) || {}; } catch (e) {}
      return json({ item });
    }
    if (cuerpo.op === 'guardar_mensaje_emergente') {
      const a = cuerpo.item || {}, titulo = String(a.titulo || '').trim().slice(0, 100), mensaje = String(a.mensaje || '').trim().slice(0, 1000);
      const activo = a.activo === true, comentarios = a.comentarios !== false;
      if (activo && (!titulo || !mensaje)) return json({ error: 'Escribe el título y el mensaje antes de activarlo.' }, 400);
      const item = { activo, titulo, mensaje, comentarios, version: Date.now() };
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('mensaje_emergente', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(item)).run();
      return json({ ok: true, item });
    }
    if (cuerpo.op === 'comentarios') {
      await asegurarComentarios(db);
      const r = await db.prepare('SELECT id, correo, mensaje, creado, atendido, respuesta, respondido FROM comentarios ORDER BY creado DESC LIMIT 300').all();
      return json({ items: r.results || [] });
    }
    if (cuerpo.op === 'responder_comentario') {
      await asegurarComentarios(db);
      const id = Math.floor(Number(cuerpo.id)), respuesta = String(cuerpo.respuesta || '').trim().slice(0, 1000);
      if (!(id > 0) || respuesta.length < 2) return json({ error: 'Escribe una respuesta antes de enviarla.' }, 400);
      const comentario = await db.prepare('SELECT correo, mensaje FROM comentarios WHERE id = ?1').bind(id).first();
      if (!comentario) return json({ error: 'No se encontró ese comentario.' }, 404);
      await db.prepare('UPDATE comentarios SET respuesta = ?1, respondido = ?2, atendido = 1 WHERE id = ?3').bind(respuesta, Date.now(), id).run();
      if (!comentario.correo) return json({ ok: true, anonimo: true });
      const aviso = await avisarUsuario(env, comentario.correo, { titulo: 'Respuesta a tu comentario', texto: respuesta.slice(0, 180), datos: { tipo: 'respuesta_comentario', comentarioId: id } });
      return json({ ok: true, enviados: aviso.enviados || 0, sinDispositivos: aviso.error === 'sin_dispositivos' });
    }
    if (cuerpo.op === 'comentario_atendido') {
      await asegurarComentarios(db);
      const id = Math.floor(Number(cuerpo.id));
      if (!(id > 0)) return json({ error: 'Comentario no válido.' }, 400);
      await db.prepare('UPDATE comentarios SET atendido = ?1 WHERE id = ?2').bind(cuerpo.atendido ? 1 : 0, id).run();
      return json({ ok: true });
    }
    if (cuerpo.op === 'borrar_comentario') {
      await asegurarComentarios(db);
      const id = Math.floor(Number(cuerpo.id));
      if (!(id > 0)) return json({ error: 'Comentario no válido.' }, 400);
      await db.prepare('DELETE FROM comentarios WHERE id = ?1').bind(id).run();
      return json({ ok: true });
    }

    if (cuerpo.op === 'crear_enlace_compartido') {
      const tipo = ['coleccion', 'pelicula', 'serie'].includes(cuerpo.tipo) ? cuerpo.tipo : '';
      const destino = String(cuerpo.destino || '').trim().toLowerCase();
      const titulo = String(cuerpo.titulo || '').trim().slice(0, 160);
      const nombre = String(cuerpo.nombre || titulo).trim().slice(0, 100) || titulo;
      if (!tipo || !/^[a-z0-9][a-z0-9-]{0,119}$/.test(destino) || !titulo) return json({ error: 'Faltan el tipo, destino o título del enlace.' }, 400);
      await prepararEnlacesCompartidos(db);
      const minutos = tipo === 'pelicula' ? Math.floor(Number(cuerpo.prueba_min)) : 0, limite = minutos >= 1 && minutos <= 60 ? minutos * 60 : 0;
      const token = b64url(crypto.getRandomValues(new Uint8Array(24)));
      await db.prepare('INSERT INTO enlaces_compartidos (token, tipo, destino, titulo, creado, revocado, nombre, limite) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7)')
        .bind(token, tipo, destino, titulo, Date.now(), nombre, limite).run();
      return json({ token, tipo, destino, titulo, nombre, limite });
    }
    if (cuerpo.op === 'enlace_catalogo' || cuerpo.op === 'nuevo_enlace_catalogo') {
      await prepararEnlacesCompartidos(db);
      const nuevo = cuerpo.op === 'nuevo_enlace_catalogo';
      const actual = await db.prepare("SELECT token, tipo, destino, titulo, creado, nombre FROM enlaces_compartidos WHERE tipo = 'catalogo' AND revocado = 0 ORDER BY creado DESC LIMIT 1").first();
      if (actual && !nuevo) return json(actual);
      if (nuevo) await db.prepare("UPDATE enlaces_compartidos SET revocado = 1 WHERE tipo = 'catalogo' AND revocado = 0").run();
      const token = b64url(crypto.getRandomValues(new Uint8Array(24))), creado = Date.now();
      await db.prepare('INSERT INTO enlaces_compartidos (token, tipo, destino, titulo, creado, revocado, nombre) VALUES (?1, \'catalogo\', \'todos\', \'Catálogo de películas\', ?2, 0, \'Catálogo de películas\')').bind(token, creado).run();
      return json({ token, tipo: 'catalogo', destino: 'todos', titulo: 'Catálogo de películas', nombre: 'Catálogo de películas', creado });
    }
    if (cuerpo.op === 'enlaces_compartidos') {
      await prepararEnlacesCompartidos(db);
      const r = await db.prepare(`SELECT e.token, e.tipo, e.destino, e.titulo, e.nombre, e.creado, e.revocado, e.limite, e.creador,
        COUNT(a.dispositivo) AS dispositivos FROM enlaces_compartidos e
        LEFT JOIN aperturas_compartidas a ON a.token = e.token
        GROUP BY e.token ORDER BY e.creado DESC LIMIT 500`).all();
      const d = await db.prepare(`SELECT a.token, substr(a.dispositivo, 1, 6) AS id_dispositivo, a.plataforma, a.navegador, a.ciudad, a.region, a.pais, a.primera, a.ultima, a.aperturas, a.descargas
        FROM aperturas_compartidas a JOIN enlaces_compartidos e ON e.token = a.token
        ORDER BY a.ultima DESC LIMIT 5000`).all();
      const dispositivos = new Map();
      d.results.forEach(x => { if (!dispositivos.has(x.token)) dispositivos.set(x.token, []); dispositivos.get(x.token).push(x); });
      return json({ items: r.results.map(x => ({ ...x, dispositivos: dispositivos.get(x.token) || [] })) });
    }
    if (cuerpo.op === 'guardar_nombre_enlace') {
      await prepararEnlacesCompartidos(db);
      const token = String(cuerpo.token || '').trim(), nombre = String(cuerpo.nombre || '').trim().slice(0, 100);
      if (!/^[A-Za-z0-9_-]{32,80}$/.test(token)) return json({ error: 'El enlace no es válido.' }, 400);
      const r = await db.prepare('UPDATE enlaces_compartidos SET nombre = ?1 WHERE token = ?2').bind(nombre, token).run();
      if (!r.meta || !r.meta.changes) return json({ error: 'No encontré ese enlace.' }, 404);
      return json({ ok: true, nombre });
    }
    if (cuerpo.op === 'revocar_enlace_compartido') {
      await prepararEnlacesCompartidos(db);
      const token = String(cuerpo.token || '').trim();
      if (!/^[A-Za-z0-9_-]{32,80}$/.test(token)) return json({ error: 'El enlace no es válido.' }, 400);
      const r = await db.prepare('UPDATE enlaces_compartidos SET revocado = 1 WHERE token = ?1').bind(token).run();
      if (!r.meta || !r.meta.changes) return json({ error: 'No encontré ese acceso compartido.' }, 404);
      return json({ ok: true });
    }
    if (cuerpo.op === 'eliminar_enlace_compartido') {
      await prepararEnlacesCompartidos(db);
      const token = String(cuerpo.token || '').trim();
      if (!/^[A-Za-z0-9_-]{32,80}$/.test(token)) return json({ error: 'El enlace no es válido.' }, 400);
      const r = await db.batch([
        db.prepare('DELETE FROM aperturas_compartidas WHERE token = ?1').bind(token),
        db.prepare('DELETE FROM enlaces_compartidos WHERE token = ?1').bind(token),
      ]);
      if (!r[1] || !r[1].meta || !r[1].meta.changes) return json({ error: 'No encontré ese enlace.' }, 404);
      return json({ ok: true });
    }

    if (cuerpo.op === 'introdb') {
      let items = [];
      try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'introdb'").first(); if (r && r.valor) items = JSON.parse(r.valor) || []; } catch (e) {}
      let avisoSegundos = 5;
      try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'introdb_aviso'").first(); if (r && r.valor) { const v = JSON.parse(r.valor), n = Number(v && v.segundos); if (Number.isInteger(n)) avisoSegundos = Math.max(-300, Math.min(600, n)); } } catch (e) {}
      return json({ items, avisoSegundos });
    }
    if (cuerpo.op === 'guardar_introdb') {
      const src = Array.isArray(cuerpo.items) ? cuerpo.items : [];
      const items = [], vistos = new Set();
      for (const x of src.slice(0, 3000)) {
        const tmdb = Math.floor(Number(x && x.tmdb)), tipo = x && x.tipo === 'serie' ? 'serie' : 'pelicula';
        const titulo = String(x && x.titulo || '').trim().slice(0, 200), k = tipo + ':' + tmdb;
        const avisoSegundos = x && x.avisoSegundos != null && x.avisoSegundos !== '' ? Number(x.avisoSegundos) : null;
        if (tmdb > 0 && titulo && !vistos.has(k)) { vistos.add(k); items.push({ tmdb, tipo, titulo, ...(Number.isInteger(avisoSegundos) ? { avisoSegundos: Math.max(-300, Math.min(600, avisoSegundos)) } : {}) }); }
      }
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('introdb', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(items)).run();
      let avisoSegundos = 5;
      if (cuerpo.avisoSegundos == null) {
        try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'introdb_aviso'").first(); if (r && r.valor) { const v = JSON.parse(r.valor), n = Number(v && v.segundos); if (Number.isInteger(n)) avisoSegundos = Math.max(-300, Math.min(600, n)); } } catch (e) {}
      } else {
        const avisoEntrada = Number(cuerpo.avisoSegundos);
        if (!Number.isInteger(avisoEntrada) || avisoEntrada < -300 || avisoEntrada > 600) return json({ error: 'El tiempo general debe ser un entero entre -300 y 600 segundos.' }, 400);
        avisoSegundos = avisoEntrada;
      }
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('introdb_aviso', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify({ segundos: avisoSegundos })).run();
      return json({ items, avisoSegundos });
    }

    /* Teléfonos del administrador que reciben el aviso de pedidos nuevos (app Black BOX Admin) */
    if (cuerpo.op === 'push_registrar') {
      const t = String(cuerpo.token || '').trim();
      if (t.length < 20 || t.length > 4096) return json({ error: 'Token no válido.' }, 400);
      await asegurarPushAdmin(db);
      await db.prepare('INSERT INTO dispositivos_admin (token, plataforma, creado) VALUES (?1, ?2, ?3) ON CONFLICT(token) DO UPDATE SET plataforma = ?2').bind(t, String(cuerpo.plataforma || 'android').slice(0, 20), Date.now()).run();
      return json({ ok: true });
    }
    if (cuerpo.op === 'push_quitar') {
      await asegurarPushAdmin(db);
      await db.prepare('DELETE FROM dispositivos_admin WHERE token = ?1').bind(String(cuerpo.token || '')).run();
      return json({ ok: true });
    }
    if (cuerpo.op === 'push_probar') {
      if (!env.FCM_SERVICE_ACCOUNT) return json({ error: 'Falta el secreto FCM_SERVICE_ACCOUNT en Cloudflare (ver LEEME-PUSH.md).' }, 503);
      await asegurarPushAdmin(db);
      const n = await avisarAdmins(env, { titulo: 'Prueba de Black BOX Admin', texto: 'Si ves esto, los avisos de pedidos nuevos funcionan.', datos: { tipo: 'prueba' } });
      return json(n ? { ok: true, enviados: n } : { error: 'Todavía no hay ningún teléfono registrado. Abre la app, escribe la clave y toca «Activar avisos».' }, n ? 200 : 404);
    }
    if (cuerpo.op === 'push_usuario_probar') {
      if (!env.FCM_SERVICE_ACCOUNT) return json({ error: 'Falta configurar FCM_SERVICE_ACCOUNT en Cloudflare.' }, 503);
      const correo = String(cuerpo.correo || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo)) return json({ error: 'Escribe un correo válido para la cuenta de Black BOX.' }, 400);
      await asegurarPush(db);
      const dispositivos = await db.prepare('SELECT COUNT(*) AS total FROM dispositivos WHERE correo = ?1').bind(correo).first();
      if (!dispositivos || !dispositivos.total) return json({ error: 'Esa cuenta no tiene ningún dispositivo Black BOX registrado. Inicia sesión en la app y activa las notificaciones.' }, 404);
      const clavePrueba = 'push-admin-prueba:' + correo;
      if (await intentosDe(db, clavePrueba)) return json({ error: 'Espera un minuto antes de volver a enviar otra prueba a esta cuenta.' }, 429);
      await sumarIntento(db, clavePrueba, 60);
      const resultado = await avisarUsuario(env, correo, { titulo: 'Notificación de prueba', texto: 'Esta prueba fue enviada desde el panel de administración de Black BOX.', datos: { tipo: 'prueba' } });
      if (resultado.error === 'sin_configuracion') return json({ error: 'No se pudo conectar con el servicio de notificaciones.' }, 503);
      if (!resultado.enviados) return json({ error: 'FCM no pudo entregar la prueba. Revisa Workers Logs para el error [push].' }, 502);
      return json({ ok: true, enviados: resultado.enviados, fallidos: resultado.fallidos });
    }

    const plan = PLANES_OK.includes(cuerpo.plan) ? cuerpo.plan : 'basico';
    const dias = Math.floor(Number(cuerpo.dias));
    const peliculas = Math.floor(Number(cuerpo.peliculas));

    if (cuerpo.op === 'generar') {
      const cantidad = Math.floor(Number(cuerpo.cantidad));
      const nombre = String(cuerpo.nombre || '').trim().slice(0, 100);
      const vale = plan === 'pedidos';                       // plan "Películas por pedido": el código vale por N películas, no por días
      const sinVence = PLANES_SIN_VENCE.includes(plan);      // gratis y distribuidor: el código activa el plan sin fecha de fin
      if (vale && !(peliculas >= 1 && peliculas <= 20)) return json({ error: 'Las películas por código deben ser entre 1 y 20.' }, 400);
      if (!vale && !sinVence && !(dias >= 1 && dias <= 3650)) return json({ error: 'Los días deben ser entre 1 y 3650.' }, 400);
      if (!(cantidad >= 1 && cantidad <= 50)) return json({ error: 'La cantidad debe ser entre 1 y 50.' }, 400);
      try { await db.prepare("ALTER TABLE codigos ADD COLUMN nombre TEXT NOT NULL DEFAULT ''").run(); }
      catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
      const creado = Date.now();
      let codigos = [];
      for (let intento = 0; intento < 3 && !codigos.length; intento++) {
        const nuevos = new Set();
        while (nuevos.size < cantidad) nuevos.add(nuevoCodigo());
        try {
          await db.batch([...nuevos].map(cod => db.prepare('INSERT INTO codigos (codigo, plan, dias, peliculas, creado, nombre) VALUES (?1, ?2, ?3, ?4, ?5, ?6)')
            .bind(cod, plan, vale || sinVence ? null : dias, vale ? peliculas : null, creado, nombre)));
          codigos = [...nuevos];
        } catch (e) { if (!/unique|constraint/i.test(String(e && e.message))) throw e; }   // choque de códigos (casi imposible): se reintenta
      }
      if (!codigos.length) return json({ error: 'No se pudieron generar los códigos. Inténtalo de nuevo.' }, 500);
      return json(vale ? { codigos, plan, peliculas } : sinVence ? { codigos, plan, sinVence: true } : { codigos, dias, plan });
    }

    if (cuerpo.op === 'listar') {
      try { await db.prepare("ALTER TABLE codigos ADD COLUMN nombre TEXT NOT NULL DEFAULT ''").run(); }
      catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
      await db.prepare('CREATE TABLE IF NOT EXISTS codigos_canje_info (codigo TEXT PRIMARY KEY, pais TEXT, ciudad TEXT, canjeado INTEGER NOT NULL) WITHOUT ROWID').run();
      await asegurarBloqueos(db);
      const r = await db.prepare('SELECT c.codigo, c.plan, c.dias, c.peliculas, c.creado, c.nombre, c.usado_por, c.usado_fecha, u.pais AS pais_canje, u.ciudad AS ciudad_canje, (SELECT 1 FROM usuarios x WHERE x.correo = c.usado_por) AS existe, (SELECT 1 FROM usuarios_bloqueados b WHERE b.correo = c.usado_por) AS bloqueado FROM codigos c LEFT JOIN codigos_canje_info u ON u.codigo = c.codigo ORDER BY c.creado DESC LIMIT 2000').all();
      return json({ codigos: r.results.map(k => ({
        codigo: k.codigo, plan: k.plan, creado: k.creado, nombre: k.nombre || '',
        ...(k.dias != null ? { dias: k.dias } : {}), ...(k.peliculas != null ? { peliculas: k.peliculas } : {}),
        usado: k.usado_por ? { por: k.usado_por, fecha: k.usado_fecha, existe: !!k.existe, bloqueado: !!k.bloqueado, ubicacion: { pais: k.pais_canje || '', ciudad: k.ciudad_canje || '' } } : null,
      })) });
    }
    if (cuerpo.op === 'lotes_codigos') {
      try { await db.prepare("ALTER TABLE codigos ADD COLUMN nombre TEXT NOT NULL DEFAULT ''").run(); }
      catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
      const r = await db.prepare("SELECT creado, MAX(nombre) AS nombre, COUNT(*) AS cantidad FROM codigos GROUP BY creado ORDER BY creado DESC LIMIT 500").all();
      return json({ items: r.results || [] });
    }
    if (cuerpo.op === 'guardar_nombre_lote_codigos') {
      const creado = Math.floor(Number(cuerpo.creado)), nombre = String(cuerpo.nombre || '').trim().slice(0, 100);
      if (!(creado > 0)) return json({ error: 'La tanda de códigos no es válida.' }, 400);
      try { await db.prepare("ALTER TABLE codigos ADD COLUMN nombre TEXT NOT NULL DEFAULT ''").run(); }
      catch (e) { if (!/duplicate column/i.test(String(e && e.message))) throw e; }
      const r = await db.prepare('UPDATE codigos SET nombre = ?1 WHERE creado = ?2').bind(nombre, creado).run();
      if (!r.meta || !r.meta.changes) return json({ error: 'No encontré esa tanda de códigos.' }, 404);
      return json({ ok: true, nombre, cantidad: r.meta.changes });
    }
    if (cuerpo.op === 'eliminar_codigo') {
      const codigo = normalizarCodigo(cuerpo.codigo);
      if (!codigo) return json({ error: 'El código no es válido.' }, 400);
      await db.prepare('CREATE TABLE IF NOT EXISTS codigos_canje_info (codigo TEXT PRIMARY KEY, pais TEXT, ciudad TEXT, canjeado INTEGER NOT NULL) WITHOUT ROWID').run();
      const r = await db.batch([
        db.prepare('DELETE FROM codigos_canje_info WHERE codigo = ?1').bind(codigo),
        db.prepare('DELETE FROM codigos WHERE codigo = ?1').bind(codigo),
      ]);
      if (!r[1] || !r[1].meta || !r[1].meta.changes) return json({ error: 'No encontré ese código.' }, 404);
      return json({ ok: true });
    }

    if (cuerpo.op === 'conceder') {
      const correo = limpiarCorreo(cuerpo.correo);
      const vale = plan === 'pedidos' && cuerpo.peliculas !== undefined && cuerpo.peliculas !== '';
      const sinVence = PLANES_SIN_VENCE.includes(plan);      // gratis y distribuidor no usan días
      if (vale && !(peliculas >= 1 && peliculas <= 50)) return json({ error: 'Las películas deben ser entre 1 y 50.' }, 400);
      if (!vale && !sinVence && !(dias >= 1 && dias <= 3650)) return json({ error: 'Los días deben ser entre 1 y 3650.' }, 400);
      if (!correo || !(await db.prepare('SELECT 1 AS x FROM usuarios WHERE correo = ?1').bind(correo).first())) return json({ error: 'Ese correo no tiene cuenta.' }, 404);
      return json({ correo, acceso: vale ? await ajustarVales(db, correo, peliculas) : await sumarDias(db, correo, dias, plan) });
    }

    if (cuerpo.op === 'pedidos') {
      const r = await db.prepare("SELECT * FROM pedidos ORDER BY CASE estado WHEN 'pendiente' THEN 0 WHEN 'listo' THEN 1 ELSE 2 END, creado DESC LIMIT 300").all();
      return json({ pedidos: r.results.map(filaPedido) });
    }

    /* Bloquear / desbloquear / eliminar la cuenta de quien canjeó un código (botones en la lista de códigos) */
    /* Detalles de una cuenta: qué títulos ha reproducido, con cuántas veces y cuándo fue la última. */
    if (cuerpo.op === 'historial_usuario') {
      const correo = limpiarCorreo(cuerpo.correo);
      if (!correo) return json({ error: 'Falta el correo.' }, 400);
      await asegurarHistorial(db);
      const r = await db.prepare('SELECT tipo, tmdb, titulo, veces, primera, ultima FROM historial_usuario WHERE correo = ?1 ORDER BY ultima DESC LIMIT 300').bind(correo).all();
      const items = (r.results || []).map(x => ({ tipo: x.tipo, tmdb: x.tmdb, titulo: x.titulo, veces: Number(x.veces) || 1, primera: Number(x.primera) || 0, ultima: Number(x.ultima) || 0 }));
      return json({ correo, items, total: items.reduce((a, x) => a + x.veces, 0) });
    }

    if (cuerpo.op === 'bloquear_usuario' || cuerpo.op === 'eliminar_usuario') {
      const correo = limpiarCorreo(cuerpo.correo);
      if (!correo || !(await db.prepare('SELECT 1 AS x FROM usuarios WHERE correo = ?1').bind(correo).first())) return json({ error: 'Ese correo ya no tiene cuenta.' }, 404);
      await asegurarBloqueos(db);

      if (cuerpo.op === 'bloquear_usuario') {
        if (cuerpo.bloquear === false) {
          await db.prepare('DELETE FROM usuarios_bloqueados WHERE correo = ?1').bind(correo).run();
          return json({ ok: true, correo, bloqueado: false });
        }
        await db.batch([
          db.prepare('INSERT OR REPLACE INTO usuarios_bloqueados (correo, fecha) VALUES (?1, ?2)').bind(correo, Date.now()),
          db.prepare('DELETE FROM sesiones WHERE correo = ?1').bind(correo),       // se le cierra la sesión en todos sus dispositivos
        ]);
        try { await asegurarPush(db); await db.prepare('DELETE FROM dispositivos_preferencias WHERE token IN (SELECT token FROM dispositivos WHERE correo = ?1)').bind(correo).run(); await db.prepare('DELETE FROM dispositivos WHERE correo = ?1').bind(correo).run(); } catch (e) {}   // sin avisos al teléfono
        return json({ ok: true, correo, bloqueado: true });
      }

      /* Eliminar: se borra la cuenta y todo lo suyo (sesiones, lista, pedidos, progreso, teléfonos). Los códigos canjeados se conservan como historial. */
      await asegurarGoogle(db); await asegurarHistorial(db);
      await db.batch([
        db.prepare('DELETE FROM historial_usuario WHERE correo = ?1').bind(correo),
        db.prepare('DELETE FROM cuentas_google WHERE correo = ?1').bind(correo),
        db.prepare('DELETE FROM sesiones WHERE correo = ?1').bind(correo),
        db.prepare('DELETE FROM lista WHERE correo = ?1').bind(correo),
        db.prepare('DELETE FROM pedidos WHERE correo = ?1').bind(correo),
        db.prepare('DELETE FROM usuarios_bloqueados WHERE correo = ?1').bind(correo),
        db.prepare('DELETE FROM usuarios WHERE correo = ?1').bind(correo),
      ]);
      try { await asegurarPush(db); await db.prepare('DELETE FROM dispositivos_preferencias WHERE token IN (SELECT token FROM dispositivos WHERE correo = ?1)').bind(correo).run(); await db.prepare('DELETE FROM dispositivos WHERE correo = ?1').bind(correo).run(); } catch (e) {}
      try { if (env.DATOS) await env.DATOS.delete(claveDatos(correo)); else await db.prepare('DELETE FROM datos WHERE correo = ?1').bind(correo).run(); } catch (e) {}
      return json({ ok: true, correo, eliminado: true });
    }

    /* Crear cuentas en bloque desde una relación (correo + películas): ya con plan y días, como si hubieran canjeado el código. */
    if (cuerpo.op === 'crear_usuarios') {
      const items = (Array.isArray(cuerpo.items) ? cuerpo.items : []).slice(0, 100);
      if (!items.length) return json({ error: 'No hay cuentas por crear.' }, 400);
      const alfabeto = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const generar = () => Array.from(crypto.getRandomValues(new Uint8Array(10)), x => alfabeto[x % alfabeto.length]).join('');
      const resultados = [];
      for (const it of items) {
        const correo = limpiarCorreo(it && it.correo);
        const plan = it && ['basico', 'plus'].includes(it.plan) ? it.plan : 'basico';
        const dias = Math.min(3650, Math.max(1, Math.floor(Number(it && it.dias)) || 30));
        const clave = String((it && it.clave) || '').trim() || generar();
        const pelis = (Array.isArray(it && it.peliculas) ? it.peliculas : []).map(t => String(t || '').trim().slice(0, 200)).filter(Boolean).slice(0, 50);
        const fila = { correo, plan, dias, clave, peliculas: pelis };
        if (correo.length > 254 || !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(correo)) { resultados.push({ ...fila, estado: 'error', detalle: 'Correo no válido' }); continue; }
        if (clave.length < 8 || clave.length > 200) { resultados.push({ ...fila, estado: 'error', detalle: 'La contraseña debe tener al menos 8 caracteres' }); continue; }
        if (await db.prepare('SELECT 1 AS x FROM usuarios WHERE correo = ?1').bind(correo).first()) { resultados.push({ ...fila, estado: 'existe', detalle: 'Ya tenía cuenta (no se cambió nada)' }); continue; }
        try {
          const salt = crypto.getRandomValues(new Uint8Array(16)), hash = await hashClave(clave, salt);
          await db.prepare('INSERT INTO usuarios (correo, salt, hash, creado) VALUES (?1, ?2, ?3, ?4)').bind(correo, b64(salt), b64(hash), Date.now()).run();
          await sumarDias(db, correo, dias, plan);
          let puestas = 0; for (const t of pelis) { const r = await asignarLista(db, correo, t, null, null); if (!r.error) puestas++; }
          resultados.push({ ...fila, estado: 'ok', detalle: puestas ? puestas + ' película(s) en su lista' : '', agregadas: puestas });
        } catch (e) { resultados.push({ ...fila, estado: 'error', detalle: 'No se pudo crear: ' + String(e && e.message || e).slice(0, 80) }); }
      }
      return json({ resultados, creadas: resultados.filter(x => x.estado === 'ok').length });
    }

    if (cuerpo.op === 'cuenta') {
      const correo = limpiarCorreo(cuerpo.correo);
      if (!correo || !(await db.prepare('SELECT 1 AS x FROM usuarios WHERE correo = ?1').bind(correo).first())) return json({ error: 'Ese correo no tiene cuenta.' }, 404);
      return json({ correo, ...(await estadoDe(db, correo)) });
    }

    if (cuerpo.op === 'asignar') {
      const correo = limpiarCorreo(cuerpo.correo);
      const r = await asignarLista(db, correo, String(cuerpo.titulo || '').trim().slice(0, 200), Math.floor(Number(cuerpo.tmdb)) || null, cuerpo.pedido, avisarAprobado);
      if (r.error) return json({ error: r.error }, r.status);
      return json({ correo, lista: r.lista });
    }

    if (cuerpo.op === 'publicar') {
      const titulo = String(cuerpo.titulo || '').trim().slice(0, 200);
      const tmdb = Math.floor(Number(cuerpo.tmdb)) || 0;
      const link = String(cuerpo.link || '').trim();
      if (!titulo || !tmdb) return json({ error: 'Faltan el título o el código de TMDB.' }, 400);
      if (!/^https?:\/\/\S{4,2000}$/.test(link)) return json({ error: 'El enlace debe empezar con http:// o https://' }, 400);
      await prepararCatalogo(db, kv);
      const tipo = cuerpo.tipo === 'serie' ? 'serie' : 'pelicula';
      const version = cuerpo.version === 'subtitulada' ? 'subtitulada' : cuerpo.version === 'latino' ? 'latino' : null;
      const ya = await db.prepare('SELECT link FROM publicados WHERE tmdb = ?1').bind(tmdb).first();
      if (!ya && (await totalPublicados(db)) >= 1500) return json({ error: 'Ya hay demasiadas películas publicadas desde el panel.' }, 400);
      const actualizado = Date.now();
      await db.prepare("INSERT INTO publicados (tmdb, titulo, tipo, link, episodios, version, proximamente, creado, actualizado) VALUES (?1, ?2, ?3, ?4, '{}', COALESCE(?5, 'latino'), 0, ?6, ?7) ON CONFLICT(tmdb) DO UPDATE SET titulo = ?2, tipo = ?3, link = ?4, version = COALESCE(?5, publicados.version), proximamente = 0, actualizado = ?7")
        .bind(tmdb, titulo, tipo, link, version, actualizado, actualizado).run();
      if (tipo === 'serie' && (!ya || !ya.link))       // primera vez con plantilla = todas las temporadas (corregir el enlace después no cuenta)
        await db.prepare("UPDATE publicados SET novedades = json_set(novedades, '$.\"*\"', ?2) WHERE tmdb = ?1").bind(tmdb, actualizado).run();
      if (typeof cuerpo.cam === 'boolean' || cuerpo.inicio !== undefined) await aplicarCam(db, [{ tmdb, tipo, titulo, cam: cuerpo.cam, ini: cuerpo.inicio }]);       // si ya existía, se conservan sus capítulos sueltos
      if (cuerpo.introdb !== undefined) await guardarIntroDbTitulo(db, tmdb, tipo, titulo, cuerpo.introdb === true);
      let lista = null;
      if (cuerpo.correo) {
        const r = await asignarLista(db, limpiarCorreo(cuerpo.correo), titulo, tmdb, cuerpo.pedido, avisarAprobado);
        if (r.error) return json({ error: 'Se publicó, pero: ' + r.error }, r.status);
        lista = r.lista;
      } else if (cuerpo.pedido) {
        const solicitud = await db.prepare('SELECT correo FROM pedidos WHERE id = ?1').bind(String(cuerpo.pedido)).first();
        if (solicitud && esPedidoCatalogo(solicitud.correo)) await db.prepare("UPDATE pedidos SET estado = 'listo', listo = ?1 WHERE id = ?2").bind(actualizado, String(cuerpo.pedido)).run();
      }
      return json({ publicadas: await totalPublicados(db), lista });
    }

    if (cuerpo.op === 'publicadas') {
      await prepararCatalogo(db, kv);
      const r = await db.prepare('SELECT titulo, tmdb, link, tipo, episodios, version, proximamente FROM publicados ORDER BY creado DESC').all();
      const marcas = await leerCam(db);
      return json({ items: r.results.map(i => ({ titulo: i.titulo, tmdb: i.tmdb, link: i.link, tipo: i.tipo, version: i.version === 'subtitulada' ? 'subtitulada' : 'latino', proximamente: !!i.proximamente, cam: camActiva(marcas, i.tipo, i.tmdb, i.titulo), eps: Object.keys(epsDe(i.episodios)).length })) });
    }

    if (cuerpo.op === 'r2_buscar') {
      try { return json(await buscarArchivosR2(env, request, cuerpo.q, cuerpo.actualizar === true, Math.floor(Number(cuerpo.desde)) || 0, Math.max(0, Math.min(R2_MAX_HOY, Math.floor(Number(cuerpo.ultimos)) || 0)))); }
      catch (e) { return json({ error: e && e.message ? e.message : 'No se pudieron consultar los archivos de R2.' }, 400); }
    }

    if (cuerpo.op === 'r2_audio') {
      try { return json(await buscarAudioR2(env, request, cuerpo.q, cuerpo.todos === true, Math.max(0, Math.floor(Number(cuerpo.offset)) || 0), cuerpo.actualizar !== false)); }
      catch (e) { return json({ error: e && e.message ? e.message : 'No se pudieron inspeccionar los audios de R2.' }, 400); }
    }

    if (cuerpo.op === 'version_titulo') {
      await prepararCatalogo(db, kv);
      const tmdb = Math.floor(Number(cuerpo.tmdb)) || 0, version = cuerpo.version;
      if (!tmdb) return json({ error: 'Falta el código de TMDB.' }, 400);
      if (version !== 'latino' && version !== 'subtitulada') return json({ error: 'Elige Español latino o Subtitulada.' }, 400);
      const existe = await db.prepare('SELECT 1 AS x FROM publicados WHERE tmdb = ?1').bind(tmdb).first();
      if (!existe) return json({ error: 'Ese título ya no está registrado en la biblioteca.' }, 404);
      await db.prepare('UPDATE publicados SET version = ?2, actualizado = ?3 WHERE tmdb = ?1').bind(tmdb, version, Date.now()).run();
      const fila = await db.prepare('SELECT titulo, tipo FROM publicados WHERE tmdb = ?1').bind(tmdb).first();
      if (typeof cuerpo.cam === 'boolean' || cuerpo.inicio !== undefined) await aplicarCam(db, [{ tmdb, tipo: fila.tipo, titulo: fila.titulo, cam: cuerpo.cam, ini: cuerpo.inicio }]);
      return json({ tmdb, version, cam: camActiva(await leerCam(db), fila.tipo, tmdb, fila.titulo) });
    }

    if (cuerpo.op === 'actualizar_publicacion') {
      await prepararCatalogo(db, kv);
      const tmdb = Math.floor(Number(cuerpo.tmdb)) || 0, titulo = String(cuerpo.titulo || '').trim().slice(0, 200);
      const tipo = cuerpo.tipo === 'serie' ? 'serie' : 'pelicula', version = cuerpo.version === 'subtitulada' ? 'subtitulada' : cuerpo.version === 'latino' ? 'latino' : null;
      if (!tmdb || !titulo || !version) return json({ error: 'Faltan el título o la versión.' }, 400);
      const existe = await db.prepare('SELECT 1 AS x FROM publicados WHERE tmdb = ?1').bind(tmdb).first();
      if (!existe) return json({ error: 'Este título no está publicado desde Admin. Para agregarlo por primera vez necesitas su enlace.' }, 404);
      await db.prepare('UPDATE publicados SET titulo = ?2, tipo = ?3, version = ?4, actualizado = ?5 WHERE tmdb = ?1').bind(tmdb, titulo, tipo, version, Date.now()).run();
      if (typeof cuerpo.cam === 'boolean' || cuerpo.inicio !== undefined) await aplicarCam(db, [{ tmdb, tipo, titulo, cam: cuerpo.cam, ini: cuerpo.inicio }]);
      if (cuerpo.introdb !== undefined) await guardarIntroDbTitulo(db, tmdb, tipo, titulo, cuerpo.introdb === true);
      return json({ tmdb, titulo, tipo, version, actualizada: true });
    }

    if (cuerpo.op === 'estado_publicacion') {
      await prepararCatalogo(db, kv);
      const tmdb = Math.floor(Number(cuerpo.tmdb)) || 0, proximamente = cuerpo.proximamente === true ? 1 : 0;
      const existe = await db.prepare('SELECT 1 AS x FROM publicados WHERE tmdb = ?1').bind(tmdb).first();
      if (!existe) return json({ error: 'Ese título ya no está registrado en la biblioteca.' }, 404);
      await db.prepare('UPDATE publicados SET proximamente = ?2, actualizado = ?3 WHERE tmdb = ?1').bind(tmdb, proximamente, Date.now()).run();
      return json({ tmdb, proximamente: !!proximamente });
    }

    /* Capítulos sueltos de una serie: ver los guardados y guardar/actualizar uno ("1x3" = temporada 1, capítulo 3). */
    if (cuerpo.op === 'episodios') {
      await prepararCatalogo(db, kv);
      const tmdb = Math.floor(Number(cuerpo.tmdb)) || 0;
      const it = await db.prepare('SELECT link, episodios FROM publicados WHERE tmdb = ?1').bind(tmdb).first();
      return json({ episodios: it ? epsDe(it.episodios) : {}, plantilla: (it && it.link) || '' });
    }

    if (cuerpo.op === 'publicar_ep') {
      const titulo = String(cuerpo.titulo || '').trim().slice(0, 200);
      const tmdb = Math.floor(Number(cuerpo.tmdb)) || 0;
      const t = Math.floor(Number(cuerpo.t)), e = Math.floor(Number(cuerpo.e));
      const link = String(cuerpo.link || '').trim();
      if (!titulo || !tmdb) return json({ error: 'Faltan el título o el código de TMDB.' }, 400);
      if (!(t >= 1 && t <= 100 && e >= 1 && e <= 1000)) return json({ error: 'Temporada o capítulo no válidos.' }, 400);
      if (!/^https?:\/\/\S{4,2000}$/.test(link)) return json({ error: 'El enlace debe empezar con http:// o https://' }, 400);
      await prepararCatalogo(db, kv);
      const k = t + 'x' + e;
      const version = cuerpo.version === 'subtitulada' ? 'subtitulada' : cuerpo.version === 'latino' ? 'latino' : null;
      const ya = await db.prepare('SELECT episodios FROM publicados WHERE tmdb = ?1').bind(tmdb).first();
      if (!ya) {
        if ((await totalPublicados(db)) >= 1500) return json({ error: 'Ya hay demasiadas películas publicadas desde el panel.' }, 400);
        await db.prepare("INSERT OR IGNORE INTO publicados (tmdb, titulo, tipo, link, episodios, creado) VALUES (?1, ?2, 'serie', '', '{}', ?3)").bind(tmdb, titulo, Date.now()).run();
      } else {
        const eps = epsDe(ya.episodios);
        if (!eps[k] && Object.keys(eps).length >= 3000) return json({ error: 'Esta serie ya tiene demasiados capítulos.' }, 400);
      }
      await db.prepare("UPDATE publicados SET titulo = ?2, tipo = 'serie', episodios = json_set(episodios, ?3, ?4), novedades = CASE WHEN json_extract(episodios, ?3) IS NULL THEN json_set(novedades, ?3, ?6) ELSE novedades END, version = COALESCE(?5, version), proximamente = 0, actualizado = ?6 WHERE tmdb = ?1")
        .bind(tmdb, titulo, '$."' + k + '"', link, version, Date.now()).run();       // cambia solo ese capítulo, de un solo golpe
      if (cuerpo.introdb !== undefined) await guardarIntroDbTitulo(db, tmdb, 'serie', titulo, cuerpo.introdb === true);
      const r = await db.prepare('SELECT episodios FROM publicados WHERE tmdb = ?1').bind(tmdb).first();
      return json({ episodios: epsDe(r && r.episodios) });
    }

    if (cuerpo.op === 'despublicar') {
      await prepararCatalogo(db, kv);
      const tmdb = Math.floor(Number(cuerpo.tmdb)) || 0;
      await db.prepare('DELETE FROM publicados WHERE tmdb = ?1').bind(tmdb).run();
      return json({ publicadas: await totalPublicados(db) });
    }

    /* Colecciones del inicio creadas desde el panel */
    /* Pantalla de acceso de la app: logo y textos (se guardan en la tabla meta) */
    if (cuerpo.op === 'acceso') {
      let v = {};
      try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'acceso'").first(); if (r && r.valor) v = JSON.parse(r.valor) || {}; } catch (e) {}
      return json({ item: v });
    }
    if (cuerpo.op === 'guardar_acceso') {
      const a = cuerpo.acceso || {};
      const t = (x, n) => String(x == null ? '' : x).trim().slice(0, n);
      const logo = urlCol(a.logo);
      if (logo === null) return json({ error: 'El logo debe ser un enlace que empiece con https:// (o una ruta como /logo.png).' }, 400);
      const br = Number(a.brillo);
      const v = { titulo: t(a.titulo, 60), subtitulo: t(a.subtitulo, 240), canje: t(a.canje, 300), explorar: t(a.explorar, 30), logo, brillo: isFinite(br) && a.brillo !== '' && a.brillo != null ? Math.max(0, Math.min(100, Math.round(br))) : 60 };
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('acceso', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(v)).run();
      return json({ ok: true });
    }

    if (cuerpo.op === 'cam_marcas') return json({ items: await leerCam(db) });
    if (cuerpo.op === 'guardar_cam') {
      const cambios = (Array.isArray(cuerpo.cambios) ? cuerpo.cambios : []).slice(0, 500).filter(c => c && (typeof c.cam === 'boolean' || typeof c.imax === 'boolean'));
      return json({ ok: true, items: await aplicarCam(db, cambios) });
    }
    if (cuerpo.op === 'banner_excluidos') {
      let v = [];
      try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'banner_excluidos'").first(); if (r && r.valor) v = limpiarBannerExcluidos(JSON.parse(r.valor)); } catch (e) {}
      return json({ items: v, azarAnio: await leerAzarAnio(db) });
    }
    /* Banner al azar con TODOS los títulos del año en curso (en vez de solo 9): interruptor del panel */
    if (cuerpo.op === 'guardar_banner_azar') {
      const on = cuerpo.azarAnio === true;
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('banner_azar_anio', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(on ? '1' : '0').run();
      return json({ ok: true, azarAnio: on });
    }
    if (cuerpo.op === 'guardar_banner_excluidos') {
      const v = limpiarBannerExcluidos(cuerpo.items);
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('banner_excluidos', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(v)).run();
      return json({ ok: true, items: v });
    }
    /* Ajustes del banner principal: dos versiones (h = horizontal, v = vertical). Solo se guardan los valores que se cambiaron; lo demás queda como estaba. */
    if (cuerpo.op === 'banner_ajustes') {
      let v = {};
      try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'banner_ajustes'").first(); if (r && r.valor) v = limpiarBannerAjustes(JSON.parse(r.valor)); } catch (e) {}
      return json({ item: v });
    }
    if (cuerpo.op === 'guardar_banner_ajustes') {
      const v = limpiarBannerAjustes(cuerpo.ajustes);
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('banner_ajustes', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(v)).run();
      return json({ ok: true });
    }
    if (cuerpo.op === 'tv_home') {
      let v = limpiarTvHome({});
      try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'android_tv_home'").first(); if (r && r.valor) v = limpiarTvHome(JSON.parse(r.valor)); } catch (e) {}
      return json({ item: v });
    }
    if (cuerpo.op === 'guardar_tv_home') {
      const v = limpiarTvHome(cuerpo.ajustes);
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('android_tv_home', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(v)).run();
      return json({ ok: true, item: v });
    }

    /* Efectos visuales (cristal de la barra inferior y del panel de acceso): valores de los deslizadores */
    const EF_RANGOS = { rebote: [0, 100, 30], velocidad: [0, 100, 60], intensidad: [0, 100, 60], brilloFondo: [0, 100, 58], desenfoque: [0, 20, 3], agrandar: [0, 40, 12], estirar: [0, 100, 50], panel: [0, 40, 28] };
    if (cuerpo.op === 'efectos') {
      let v = {};
      try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'efectos'").first(); if (r && r.valor) v = JSON.parse(r.valor) || {}; } catch (e) {}
      return json({ item: v });
    }
    if (cuerpo.op === 'guardar_efectos') {
      const a = cuerpo.efectos || {}, v = {};
      for (const k in EF_RANGOS) { const [mn, mx, d] = EF_RANGOS[k], n = Number(a[k]); v[k] = (a[k] === '' || a[k] == null || !isFinite(n)) ? d : Math.max(mn, Math.min(mx, Math.round(n))); }
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('efectos', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(v)).run();
      return json({ ok: true });
    }

    /* Animaciones, transiciones y vibraciones asignadas a gestos e interacciones */
    const IN_ANIM = ['ninguna', 'rebote', 'hundir', 'pulso', 'sacudir', 'giro', 'brillo', 'onda'];
    const IN_VIB = ['ninguna', 'suave', 'medio', 'fuerte', 'doble', 'triple', 'largo', 'tic', 'clic', 'pesado', 'latido', 'rampa', 'subida', 'caida', 'seco', 'espiral', 'resorte', 'textura', 'confirmar', 'rechazar', 'segmento', 'interruptor', 'agarrar'];
    const IN_M = ['mantener', 'doble', 'flick', 'borde', 'arrastre'];
    const IN_TRANS = ['auto', 'fundido', 'deslizar', 'zoom', 'subir', 'ninguna'];
    const IN_AV = ['tarjeta', 'principal', 'dock', 'atras', 'cuenta', 'menu', 'control', 'episodio'];
    const IN_V = ['carrusel', 'slider', 'perfil', 'reproducir'];
    const IN_T = ['seccion', 'ficha', 'busqueda'];
    if (cuerpo.op === 'interacciones') {
      let v = {};
      try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'interacciones'").first(); if (r && r.valor) v = JSON.parse(r.valor) || {}; } catch (e) {}
      return json({ item: v });
    }
    if (cuerpo.op === 'guardar_interacciones') {
      const a = cuerpo.interacciones || {}, ai = a.i || {}, at = a.t || {}, v = { i: {}, t: {} };
      for (const k of IN_AV) { const x = ai[k] || {}, sp = Number(x.speed); v.i[k] = { a: IN_ANIM.includes(x.a) ? x.a : 'ninguna', v: IN_VIB.includes(x.v) ? x.v : 'ninguna', speed: isFinite(sp) ? Math.max(50, Math.min(200, Math.round(sp))) : 100 }; }
      for (const k of IN_V) { const x = ai[k] || {}; v.i[k] = { a: 'ninguna', v: IN_VIB.includes(x.v) ? x.v : 'ninguna' }; }
      for (const k of IN_T) {
        const x = at[k] || {}, estilo = typeof x === 'string' ? x : (x.style || x.estilo), sp = Number(x.speed);
        v.t[k] = { style: IN_TRANS.includes(estilo) ? estilo : 'auto', speed: isFinite(sp) ? Math.max(50, Math.min(200, Math.round(sp))) : 100 };
      }
      const am = a.m || {}; v.m = {};
      for (const k of IN_M) v.m[k] = IN_VIB.includes(am[k]) ? am[k] : 'ninguna';
      const pn = Number(am.paso), it = Number(am.intensidad);
      v.m.paso = isFinite(pn) ? Math.max(16, Math.min(160, Math.round(pn))) : 48;
      v.m.intensidad = isFinite(it) ? Math.max(10, Math.min(100, Math.round(it))) : 70;
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('interacciones', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(v)).run();
      return json({ ok: true });
    }

    if (cuerpo.op === 'sugerencia') {
      const clave = 'sugerencia';
      let item = {};
      try { const r = await db.prepare('SELECT valor FROM meta WHERE clave = ?1').bind(clave).first(); if (r && r.valor) item = JSON.parse(r.valor) || {}; } catch (e) {}
      return json({ item });
    }
    if (cuerpo.op === 'guardar_sugerencia') {
      const a = cuerpo.sugerencia || {}, n = (v, d) => Math.max(0, Math.min(100, Math.round(Number.isFinite(+v) ? +v : d)));
      const v = { estilo: ['cristal', 'azul', 'claro'].includes(a.estilo) ? a.estilo : 'cristal', playX: n(a.playX, 4), playY: Math.max(55, Math.min(80, n(a.playY, 68))), cancelX: n(a.cancelX, 52), cancelY: Math.max(55, Math.min(80, n(a.cancelY, 68))) };
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('sugerencia', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(v)).run();
      return json({ ok: true });
    }

    if (cuerpo.op === 'banner') {
      let items = [];
      try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'banner'").first(); if (r && r.valor) items = limpiarBanner(JSON.parse(r.valor)); } catch (e) {}
      return json({ items, max: BANNER_MAX });
    }
    if (cuerpo.op === 'guardar_banner') {
      const items = limpiarBanner(cuerpo.items);
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('banner', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(items)).run();
      return json({ ok: true, items });
    }

    if (cuerpo.op === 'telegram_contacto') {
      let enlace = '';
      try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'telegram_contacto'").first(); enlace = telegramValido(r && r.valor); } catch (e) {}
      return json({ enlace });
    }
    if (cuerpo.op === 'guardar_telegram_contacto') {
      const entrada = String(cuerpo.enlace || '').trim(), enlace = telegramValido(entrada);
      if (entrada && !enlace) return json({ error: 'Usa un enlace https://t.me/ de Telegram válido.' }, 400);
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('telegram_contacto', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(enlace).run();
      return json({ ok: true, enlace });
    }
    if (cuerpo.op === 'anuncios') {
      let v = limpiarAnuncios({});
      try { const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'anuncios'").first(); if (r && r.valor) v = limpiarAnuncios(JSON.parse(r.valor)); } catch (e) {}
      return json({ ...v, max: ANUNCIOS_MAX, prueba: GOOGLE_PRUEBA });
    }
    if (cuerpo.op === 'guardar_anuncios') {
      const v = limpiarAnuncios({ activo: cuerpo.activo, items: cuerpo.items, google: cuerpo.google });
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('anuncios', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(v)).run();
      return json({ ok: true, ...v });
    }

    if (cuerpo.op === 'colecciones') {
      await prepararCatalogo(db, kv);
      const r = await db.prepare('SELECT datos FROM colecciones ORDER BY creado, id').all();
      let orden = [];
      try { const o = await db.prepare("SELECT valor FROM meta WHERE clave = 'colecciones_orden'").first(); if (o && o.valor) orden = JSON.parse(o.valor) || []; } catch (e) {}
      return json({ items: r.results.map(x => datosCol(x.datos)).filter(Boolean), orden });
    }

    if (cuerpo.op === 'ordenar_col') {
      const orden = [], vistos = new Set();
      for (const raw of Array.isArray(cuerpo.orden) ? cuerpo.orden.slice(0, 100) : []) {
        const id = String(raw || '').trim().toLowerCase();
        if (/^[a-z0-9][a-z0-9-]{0,39}$/.test(id) && !vistos.has(id)) { vistos.add(id); orden.push(id); }
      }
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('colecciones_orden', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(orden)).run();
      return json({ ok: true, orden });
    }

    if (cuerpo.op === 'guardar_col') {
      const v = limpiarCol(cuerpo.col);
      if (v.error) return json({ error: v.error }, 400);
      await prepararCatalogo(db, kv);
      const ya = await db.prepare('SELECT 1 AS x FROM colecciones WHERE id = ?1').bind(v.col.id).first();
      if (!ya && (await db.prepare('SELECT COUNT(*) AS n FROM colecciones').first()).n >= 100) return json({ error: 'Ya hay demasiadas colecciones creadas desde el panel.' }, 400);
      await db.prepare('INSERT INTO colecciones (id, datos, creado) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET datos = ?2')
        .bind(v.col.id, JSON.stringify(v.col), Date.now()).run();      // si ya existía, se actualiza y conserva su lugar
      return json({ ok: true, id: v.col.id, nueva: !ya });
    }

    if (cuerpo.op === 'borrar_col') {
      await prepararCatalogo(db, kv);
      await db.prepare('DELETE FROM colecciones WHERE id = ?1').bind(String(cuerpo.id || '').slice(0, 60)).run();
      return json({ ok: true });
    }

    /* Temáticas del inicio («Explora por temática»): lista completa y ordenada, guardada en meta */
    if (cuerpo.op === 'tematicas') {
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      const r = await db.prepare("SELECT valor FROM meta WHERE clave = 'tematicas'").first();
      let items = null; try { const v = r && r.valor ? JSON.parse(r.valor) : null; if (Array.isArray(v)) items = v; } catch (e) {}
      return json({ items });
    }
    if (cuerpo.op === 'guardar_tematicas') {
      const txt = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
      const lista = (Array.isArray(cuerpo.items) ? cuerpo.items : []).slice(0, 80), vistos = new Set(), out = [];
      for (const x of lista) {
        const k = txt(x && x.k, 40).toLowerCase();
        if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(k) || vistos.has(k)) continue;
        const n = txt(x.n, 40); if (!n) continue;
        const imagen = txt(x.imagen, 600); if (imagen && !/^(https:\/\/|\/)/.test(imagen)) return json({ error: 'La imagen de «' + n + '» debe ser un enlace https://.' }, 400);
        vistos.add(k);
        out.push({ k, n, kw: (Array.isArray(x.kw) ? x.kw : []).map(w => txt(w, 40).toLowerCase()).filter(Boolean).slice(0, 20),
          incluir: (Array.isArray(x.incluir) ? x.incluir : []).map(w => txt(w, 150)).filter(Boolean).slice(0, 200),
          imagen, pelicula: txt(x.pelicula, 150), oculta: !!x.oculta });
      }
      if (!out.length) return json({ error: 'Deja al menos una temática.' }, 400);
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("INSERT INTO meta (clave, valor) VALUES ('tematicas', ?1) ON CONFLICT(clave) DO UPDATE SET valor = ?1").bind(JSON.stringify(out)).run();
      return json({ ok: true, total: out.length });
    }
    if (cuerpo.op === 'restablecer_tematicas') {
      await db.prepare('CREATE TABLE IF NOT EXISTS meta (clave TEXT PRIMARY KEY, valor TEXT) WITHOUT ROWID').run();
      await db.prepare("DELETE FROM meta WHERE clave = 'tematicas'").run();
      return json({ ok: true });
    }

    /* Secciones temáticas */
    if (cuerpo.op === 'secciones') {
      await prepararCatalogo(db, kv);
      const r = await db.prepare('SELECT datos FROM secciones ORDER BY creado, id').all();
      return json({ items: r.results.map(x => datosSec(x.datos)).filter(Boolean) });
    }

    if (cuerpo.op === 'guardar_sec') {
      const v = limpiarSec(cuerpo.sec);
      if (v.error) return json({ error: v.error }, 400);
      await prepararCatalogo(db, kv);
      const ya = await db.prepare('SELECT 1 AS x FROM secciones WHERE id = ?1').bind(v.sec.id).first();
      if (!ya && (await db.prepare('SELECT COUNT(*) AS n FROM secciones').first()).n >= 60) return json({ error: 'Ya hay demasiadas secciones creadas desde el panel.' }, 400);
      await db.prepare('INSERT INTO secciones (id, datos, creado) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO UPDATE SET datos = ?2')
        .bind(v.sec.id, JSON.stringify(v.sec), Date.now()).run();      // si ya existía, se actualiza y conserva su lugar en la lista
      return json({ ok: true, id: v.sec.id, nueva: !ya });
    }

    if (cuerpo.op === 'ordenar_sec') {      // guarda en qué lugar de la página va cada sección: [{ id, despues, orden }]
      await prepararCatalogo(db, kv);
      const L = (Array.isArray(cuerpo.orden) ? cuerpo.orden : []).slice(0, 100)
        .filter(x => x && /^[a-z0-9][a-z0-9-]{0,39}$/.test(String(x.id || '')) && ANCLAS_SEC.has(x.despues));
      if (L.length) await db.batch(L.map(x => db.prepare("UPDATE secciones SET datos = json_set(datos, '$.despues', ?2, '$.orden', ?3) WHERE id = ?1")
        .bind(String(x.id), x.despues, Math.max(0, Math.min(999, Math.floor(Number(x.orden)) || 0)))));
      return json({ ok: true });
    }

    if (cuerpo.op === 'borrar_sec') {
      await prepararCatalogo(db, kv);
      await db.prepare('DELETE FROM secciones WHERE id = ?1').bind(String(cuerpo.id || '').slice(0, 60)).run();
      return json({ ok: true });
    }

    if (cuerpo.op === 'quitar') {
      const correo = limpiarCorreo(cuerpo.correo);
      await db.prepare('DELETE FROM lista WHERE correo = ?1 AND titulo = ?2').bind(correo, String(cuerpo.titulo || '')).run();
      return json({ correo, lista: await listaDe(db, correo) });
    }

    if (cuerpo.op === 'rechazar') {
      const q = await db.prepare('SELECT id, correo, titulo, poster, estado, vale FROM pedidos WHERE id = ?1').bind(String(cuerpo.pedido || '')).first();
      if (!q) return json({ error: 'Ese pedido ya no existe.' }, 404);
      const pasos = [db.prepare("UPDATE pedidos SET estado = 'rechazado', vale = 0 WHERE id = ?1").bind(q.id)];
      if (q.estado === 'pendiente' && q.vale) pasos.push(db.prepare('UPDATE usuarios SET vales = vales + 1, canje = 1 WHERE correo = ?1').bind(q.correo));   // pedido rechazado: se le devuelve la película
      await db.batch(pasos);
      if (q.estado === 'pendiente' && !esPedidoCatalogo(q.correo)) {
        const texto = q.vale
          ? 'Tu solicitud de «' + q.titulo + '» fue rechazada. El vale usado se devolvió a tu cuenta.'
          : 'Tu solicitud de «' + q.titulo + '» fue rechazada.';
        const imagen = posterDePedido(q.poster);
        const p = avisarUsuario(env, q.correo, { titulo: 'Pedido rechazado', texto, datos: { tipo: 'pedido_rechazado', titulo: q.titulo, valeDevuelto: !!q.vale, ...(imagen ? { poster: imagen } : {}) } });
        if (waitUntil) waitUntil(p);
      }
      return json({ ok: true });
    }

    if (cuerpo.op === 'completar_pedido_compartido') {
      const id = String(cuerpo.pedido || '');
      const solicitud = await db.prepare('SELECT correo, estado FROM pedidos WHERE id = ?1').bind(id).first();
      if (!solicitud || !esPedidoCatalogo(solicitud.correo)) return json({ error: 'Esa solicitud compartida no existe.' }, 404);
      await db.prepare("UPDATE pedidos SET estado = 'listo', listo = ?1 WHERE id = ?2").bind(Date.now(), id).run();
      return json({ ok: true });
    }

    return json({ error: 'Operación no válida.' }, 400);
  }

  return json({ error: 'No encontrado.' }, 404);
}

export async function onRequest(ctx) {
  // /extras y /descargar usan KV/R2; las demás acciones necesitan la base de datos D1.
  if (!['extras', 'descargar', 'app', 'app-download'].includes(ctx.params.accion) && !ctx.env.DB) {
    return json({ error: 'La base de datos de usuarios no está conectada: falta el binding DB (D1) en wrangler.jsonc.' }, 503);
  }
  try { return await manejar(ctx); }
  catch (e) {
    const m = String((e && e.message) || e);
    console.error('[usuario]', ctx.params.accion, m);
    return json({ error: /no such table/i.test(m) ? 'Faltan las tablas: pega y ejecuta schema.sql en la consola de D1.' : 'Error del servidor: ' + m }, 500);
  }
}
