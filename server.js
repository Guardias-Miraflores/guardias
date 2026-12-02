'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
let Pool = null;
try { ({ Pool } = require('pg')); } catch (_) {}

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL || '';
const DATA = path.join(__dirname, 'data'), DBF = path.join(DATA, 'db.json'), FILES = path.join(DATA, 'files');
const TRAMOS = ['1ª Hora (08:15 - 09:15)','2ª Hora (09:15 - 10:15)','3ª Hora (10:15 - 11:15)','Recreo (11:15 - 11:45)','4ª Hora (11:45 - 12:45)','5ª Hora (12:45 - 13:45)'];
const ROLES = ['profesor', 'guardia', 'jefatura'], DATE = /^\d{4}-\d{2}-\d{2}$/, MAXF = 2621440;
fs.mkdirSync(FILES, { recursive: true });

const ALFA = 'abcdefghjkmnpqrstuvwxyz23456789';
const gen = (n = 10) => Array.from({ length: n }, () => ALFA[crypto.randomInt(ALFA.length)]).join('');
const COPIAS = process.env.COPIAS_DIR || path.join(DATA, 'copias'), KEEP = 14, RE_COPIA = /^db-\d{4}-\d{2}-\d{2}\.json$/;
const hoy = () => { const d = new Date(); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };

const hash = (pw, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
const check = (pw, h) => {
  if (!h || !h.includes(':')) return false;
  const [s, k] = h.split(':');
  const a = Buffer.from(hash(pw, s).split(':')[1], 'hex'), b = Buffer.from(k, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

let pool = null;
if (DATABASE_URL) {
  if (!Pool) { console.error('Falta instalar "pg". Ejecuta: npm install'); process.exit(1); }
  pool = new Pool({ connectionString: DATABASE_URL, ssl: { rejectUnauthorized: false } });
}

let cambios = false;
const slug = n => n.split(' (')[0].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.|\.$/g, '') || 'usuario';
const CUENTAS = { profesor: ['profesores', 'cuentas'], guardia: ['guardias', 'cuentasG'] };

function defaultDb() {
  const init = {
    profesores: ['Juan Pérez (Matemáticas)','María López (Lengua Castellana)','Carlos Ruiz (Física y Química)','Ana Belén García (Inglés)','David Fernández (Geografía e Historia)'],
    guardias: ['Fco. Javier Gómez','Rocío Benítez','Miguel Ángel Tobar','Patricia Oliva','Alejandro Sanz'],
    ausencias: [], claves: {}, inicial: { jefatura: true }, cuentas: {}, cuentasG: {}, historial: []
  };
  console.log('\nContraseñas iniciales (cámbialas en Ajustes con el perfil Jefatura):');
  for (const r of ['jefatura']) { const p = gen(10); init.claves[r] = hash(p); console.log(`  ${r.padEnd(9)} ${p}`); }
  console.log('Las cuentas de profesores y de profesores de guardia las genera Jefatura en Ajustes.');
  return init;
}

function sincronizarCuentasEn(d) {
  d.cuentas = d.cuentas || {}; d.cuentasG = d.cuentasG || {}; d.inicial = d.inicial || {}; delete d.inicial.guardia;
  d.historial = d.historial || [];
  for (const [rol, [lista, mapa]] of Object.entries(CUENTAS)) {
    const c = d[mapa];
    for (const n of Object.keys(c)) if (!d[lista].includes(n)) delete c[n];
    for (const n of d[lista]) if (!c[n]) {
      const usados = new Set(Object.values(c).map(v => v.usuario)); let u = slug(n), k = 2;
      while (usados.has(u)) u = slug(n) + k++;
      c[n] = { usuario: u, hash: null, temporal: false };
    }
  }
}

async function initStorage() {
  if (pool) {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS app_state (
        id TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS app_files (
        file_id TEXT PRIMARY KEY,
        data BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    const res = await pool.query('SELECT payload FROM app_state WHERE id = $1', ['main']);
    let d;
    if (res.rows.length) {
      d = res.rows[0].payload;
    } else if (fs.existsSync(DBF)) {
      d = JSON.parse(fs.readFileSync(DBF, 'utf8'));
    } else {
      d = defaultDb();
    }
    sincronizarCuentasEn(d);
    await pool.query(
      `INSERT INTO app_state (id, payload, updated_at) VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
      ['main', JSON.stringify(d)]
    );
    return d;
  }

  let d;
  if (fs.existsSync(DBF)) d = JSON.parse(fs.readFileSync(DBF, 'utf8'));
  else d = defaultDb();
  sincronizarCuentasEn(d);
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(DBF + '.tmp', JSON.stringify(d)); fs.renameSync(DBF + '.tmp', DBF);
  return d;
}

let db = null;
const sessions = new Map(), fails = new Map(), DUMMY = hash(gen(12));
let sucias = false;

async function cargarSesionesIniciales() {
  if (pool) {
    const r = await pool.query('SELECT payload FROM app_state WHERE id = $1', ['sessions']);
    if (r.rows.length && r.rows[0].payload) {
      for (const [k, v] of Object.entries(r.rows[0].payload)) sessions.set(k, v);
    }
    return;
  }
  const SESF = path.join(DATA, 'sesiones.json');
  try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(SESF, 'utf8')))) sessions.set(k, v); } catch (_) {}
}

function flushSesiones() {
  if (!sucias) return;
  const obj = Object.fromEntries(sessions);
  if (pool) {
    sucias = false;
    pool.query(
      `INSERT INTO app_state (id, payload, updated_at) VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
      ['sessions', JSON.stringify(obj)]
    ).catch(e => { sucias = true; console.error('No se pudieron guardar las sesiones:', e.message); });
    return;
  }
  sucias = false;
  try {
    fs.writeFileSync(path.join(DATA, 'sesiones.json.tmp'), JSON.stringify(obj));
    fs.renameSync(path.join(DATA, 'sesiones.json.tmp'), path.join(DATA, 'sesiones.json'));
  } catch (e) { sucias = true; console.error('No se pudieron guardar las sesiones:', e.message); }
}

const quitarSesion = k => { sessions.delete(k); sucias = true; flushSesiones(); };

function save(d = db) {
  cambios = true;
  if (pool) {
    return pool.query(
      `INSERT INTO app_state (id, payload, updated_at) VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
      ['main', JSON.stringify(d)]
    );
  }
  fs.writeFileSync(DBF + '.tmp', JSON.stringify(d)); fs.renameSync(DBF + '.tmp', DBF);
  return Promise.resolve();
}

async function escribirArchivo(fileId, buf) {
  if (pool) {
    await pool.query(
      `INSERT INTO app_files (file_id, data) VALUES ($1, $2)
       ON CONFLICT (file_id) DO UPDATE SET data = EXCLUDED.data`,
      [fileId, buf]
    );
    return;
  }
  fs.writeFileSync(path.join(FILES, fileId), buf);
}

async function leerArchivo(fileId) {
  if (pool) {
    const r = await pool.query('SELECT data FROM app_files WHERE file_id = $1', [fileId]);
    return r.rows.length ? Buffer.from(r.rows[0].data) : null;
  }
  const ruta = path.join(FILES, fileId);
  return fs.existsSync(ruta) ? fs.readFileSync(ruta) : null;
}

function borrarArchivoSiHuerfano(id) {
  if (!id || db.ausencias.some(a => a.fileId === id)) return;
  if (pool) { pool.query('DELETE FROM app_files WHERE file_id = $1', [id]).catch(() => {}); return; }
  fs.rm(path.join(FILES, id), () => {});
}

const hk = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const cortoT = t => String(t).split(' (')[0];
const quien = s => (s.nombre ? s.nombre.split(' (')[0] : 'Jefatura');
const desc = a => `${a.profesor.split(' (')[0]} · ${a.fecha} · ${cortoT(a.tramo)} · ${a.grupo}${a.aula ? ' / ' + a.aula : ''}`;
const diaLocal = iso => { const d = new Date(iso); return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
function anota(s, accion, detalle, id) {
  db.historial.push({ t: new Date().toISOString(), rol: s.rol, quien: quien(s), accion, detalle, id: id || null });
  if (db.historial.length > 20000) db.historial.splice(0, db.historial.length - 20000);
}

const ipDe = req => {
  const a = req.socket.remoteAddress || '', h = req.headers['cf-connecting-ip'];
  return (/^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(a) && typeof h === 'string' && h.slice(0, 45)) || a;
};
const fail = (c, m) => { const e = new Error(m); e.status = c; throw e; };
const send = (res, c, o) => { res.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(o)); };
const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const need = (s, roles) => { if (!roles.includes(s.rol)) fail(403, 'No tienes permiso para esta acción.'); };
const body = req => new Promise((ok, ko) => {
  let b = '';
  req.on('data', c => { b += c; if (b.length > 4.5e6) { ko(Object.assign(new Error('Petición demasiado grande.'), { status: 413 })); req.destroy(); } });
  req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (_) { ko(Object.assign(new Error('JSON no válido.'), { status: 400 })); } });
});
const sesion = req => {
  const t = (req.headers.authorization || '').slice(7), k = hk(t), s = sessions.get(k), ahora = Date.now();
  let motivo = null;
  if (!t) motivo = 'No has iniciado sesión.';
  else if (!s) motivo = 'La sesión ya no existe (se cambió la contraseña o se cerró desde otro sitio). Vuelve a entrar.';
  else if (s.exp < ahora) motivo = 'La sesión ha caducado (12 horas). Vuelve a entrar.';
  else if (ahora - s.ultimo > 30 * 60000) motivo = 'La sesión se cerró por 30 minutos de inactividad. Vuelve a entrar.';
  if (motivo) { if (s) quitarSesion(k); throw Object.assign(new Error(motivo), { status: 401, codigo: 'sesion' }); }
  if (!req.headers['x-auto']) { s.ultimo = ahora; sucias = true; }
  return s;
};
const listaTexto = (a, max) => [...new Set((Array.isArray(a) ? a : []).map(x => str(x, max)).filter(Boolean))].slice(0, 300);

async function editar(s, a, b) {
  need(s, ['profesor', 'jefatura']);
  if (s.rol === 'profesor') {
    if (a.profesor !== s.nombre) fail(403, 'Solo puedes editar tus propias ausencias.');
    if (a.estado !== 'Pendiente') fail(403, 'Ya tiene suplente asignado. Pide a Jefatura que la modifique.');
  }
  const n = {
    profesor: s.rol === 'jefatura' && b.profesor !== undefined ? str(b.profesor, 120) : a.profesor,
    fecha: b.fecha ?? a.fecha, tramo: b.tramo ?? a.tramo,
    grupo: b.grupo !== undefined ? str(b.grupo, 40) : a.grupo, aula: b.aula !== undefined ? str(b.aula, 40) : (a.aula || ''),
    instrucciones: b.instrucciones !== undefined ? (str(b.instrucciones, 1000) || 'Sin instrucciones.') : a.instrucciones
  };
  if (n.profesor !== a.profesor && !db.profesores.includes(n.profesor)) fail(400, 'Profesor no válido.');
  if (!DATE.test(n.fecha) || !TRAMOS.includes(n.tramo) || !n.grupo || !n.aula) fail(400, 'Datos no válidos: indica grupo y aula.');
  if (db.ausencias.some(x => x !== a && x.profesor === n.profesor && x.fecha === n.fecha && x.tramo === n.tramo)) fail(409, 'Ya existe una ausencia de ese profesor en ese día y tramo.');
  let buf = null; const quita = !!(b.quitarArchivo && a.fileId);
  if (b.archivo && typeof b.archivo.data === 'string') { buf = Buffer.from(b.archivo.data, 'base64'); if (buf.length > MAXF) fail(400, 'El archivo supera los 2,5 MB.'); }
  const cambiosLista = [];
  for (const k of ['profesor', 'fecha', 'tramo', 'grupo', 'aula']) if (n[k] !== (a[k] || '')) cambiosLista.push(`${k}: ${k === 'tramo' ? cortoT(a[k]) + ' → ' + cortoT(n[k]) : (a[k] || '—') + ' → ' + n[k]}`);
  if (n.instrucciones !== a.instrucciones) cambiosLista.push('instrucciones modificadas');
  let fileId = a.fileId, archivo = a.archivo;
  if (buf) {
    fileId = crypto.randomUUID();
    await escribirArchivo(fileId, buf);
    archivo = str(b.archivo.name, 120).replace(/[\\/"\r\n]/g, '_') || 'tarea';
    cambiosLista.push(`archivo: ${a.archivo || 'ninguno'} → ${archivo}`);
  } else if (quita) {
    fileId = null; archivo = ''; cambiosLista.push(`archivo quitado (${a.archivo})`);
  }
  if (!cambiosLista.length) fail(400, 'No has cambiado nada.');
  const antes = desc(a), viejo = a.fileId, mueve = n.fecha !== a.fecha || n.tramo !== a.tramo || n.profesor !== a.profesor;
  Object.assign(a, n, { fileId, archivo });
  let aviso = null;
  if (mueve && a.estado !== 'Pendiente') { a.estado = 'Pendiente'; a.suplente = '-'; aviso = 'La ausencia vuelve a estar pendiente porque ha cambiado el día, el tramo o el profesor.'; cambiosLista.push('vuelve a Pendiente'); }
  if (viejo && viejo !== fileId) borrarArchivoSiHuerfano(viejo);
  anota(s, 'Editó', `${antes} — ${cambiosLista.join('; ')}`, a.id);
  return aviso;
}

function hacerCopia() {
  try {
    fs.mkdirSync(COPIAS, { recursive: true });
    const f = path.join(COPIAS, `db-${hoy()}.json`);
    fs.writeFileSync(f + '.tmp', JSON.stringify(db)); fs.renameSync(f + '.tmp', f); cambios = false;
    const todas = fs.readdirSync(COPIAS).filter(n => RE_COPIA.test(n)).sort();
    todas.slice(0, Math.max(0, todas.length - KEEP)).forEach(n => fs.rmSync(path.join(COPIAS, n), { force: true }));
    return true;
  } catch (e) { console.error('No se pudo hacer la copia de seguridad:', e.message); return false; }
}

async function start() {
  db = await initStorage();
  await cargarSesionesIniciales();
  hacerCopia();
  setInterval(() => { if (cambios) hacerCopia(); }, 15 * 60000).unref();
  setInterval(() => {
    const lim = Date.now() - 864e5;
    for (const [k, v] of sessions) if (v.exp < lim || v.ultimo < lim) { sessions.delete(k); sucias = true; }
    flushSesiones();
  }, 15000).unref();
  ['SIGINT', 'SIGTERM'].forEach(sg => process.on(sg, () => process.exit(0)));

  http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x'), p = u.pathname;
      res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'");
      if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
      }
      if (!p.startsWith('/api/')) return send(res, 404, { error: 'No encontrado.' });
      res.setHeader('Cache-Control', 'no-store');
      const r = p.slice(5).split('/'), m = req.method;

      if (r[0] === 'login' && m === 'POST') {
        const b = await body(req), usr = str(b.usuario, 80).toLowerCase(), claves = [ipDe(req), `${b.rol}:${usr}`], lim = [5, 10];
        const cnt = claves.map(k => { const f = fails.get(k) || { n: 0, t: Date.now() }; if (Date.now() - f.t > 600000) { f.n = 0; f.t = Date.now(); } return f; });
        if (cnt.some((f, i) => f.n >= lim[i])) fail(429, 'Demasiados intentos. Espera 10 minutos.');
        let nombre = null, h = DUMMY;
        if (ROLES.includes(b.rol)) {
          if (CUENTAS[b.rol]) { const e = Object.entries(db[CUENTAS[b.rol][1]]).find(([, c]) => c.usuario === usr); if (e && e[1].hash) { nombre = e[0]; h = e[1].hash; } }
          else h = db.claves[b.rol];
        }
        if (typeof b.clave !== 'string' || b.clave.length > 200 || !check(b.clave, h) || (CUENTAS[b.rol] && !nombre)) {
          claves.forEach((k, i) => { cnt[i].n++; fails.set(k, cnt[i]); }); fail(401, 'Usuario o contraseña incorrectos.');
        }
        claves.forEach(k => fails.delete(k));
        const token = crypto.randomBytes(24).toString('hex'), ahora = Date.now();
        sessions.set(hk(token), { rol: b.rol, nombre, exp: ahora + 12 * 3600e3, ultimo: ahora }); sucias = true; flushSesiones();
        return send(res, 200, { token, rol: b.rol, nombre });
      }

      const s = sesion(req);
      if (r[0] === 'config' && m === 'GET') {
        const o = { tramos: TRAMOS, guardias: db.guardias, nombre: s.nombre || null, profesores: s.rol === 'profesor' ? [s.nombre] : s.rol === 'jefatura' ? db.profesores : [] };
        if (CUENTAS[s.rol]) o.temporal = !!(db[CUENTAS[s.rol][1]][s.nombre] || {}).temporal;
        if (s.rol === 'jefatura') {
          o.inicial = ['jefatura'].filter(k => db.inicial[k]);
          o.cuentas = db.profesores.map(n => ({ nombre: n, usuario: db.cuentas[n].usuario, conClave: !!db.cuentas[n].hash }));
          o.cuentasG = db.guardias.map(n => ({ nombre: n, usuario: db.cuentasG[n].usuario, conClave: !!db.cuentasG[n].hash }));
        }
        return send(res, 200, o);
      }

      if (r[0] === 'ausencias') {
        if (m === 'GET' && r[1] && r[2] === 'archivo') {
          const x = db.ausencias.find(v => v.id === r[1]);
          if (!x || !x.fileId) fail(404, 'Esta ausencia no tiene archivo adjunto.');
          const buf = await leerArchivo(x.fileId);
          if (!buf) fail(404, 'El archivo ya no está en el servidor.');
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(x.archivo)}` });
          return res.end(buf);
        }
        if (m === 'GET') {
          const d = u.searchParams.get('desde'), h = u.searchParams.get('hasta');
          if (!DATE.test(d) || !DATE.test(h)) fail(400, 'Fechas no válidas.');
          return send(res, 200, { ausencias: db.ausencias.filter(a => a.fecha >= d && a.fecha <= h).map(({ fileId, ...a }) => ({ ...a, tieneArchivo: !!fileId })) });
        }
        if (m === 'POST') {
          need(s, ['profesor', 'jefatura']);
          const b = await body(req), prof = s.rol === 'profesor' ? s.nombre : str(b.profesor, 120), grupo = str(b.grupo, 40), aula = str(b.aula, 40);
          if (!db.profesores.includes(prof) || !DATE.test(b.fecha) || !grupo || !aula || !Array.isArray(b.tramos) || !b.tramos.length || !b.tramos.every(t => TRAMOS.includes(t))) fail(400, 'Datos no válidos.');
          let fileId = null, archivo = '';
          if (b.archivo && typeof b.archivo.data === 'string') {
            const buf = Buffer.from(b.archivo.data, 'base64');
            if (buf.length > MAXF) fail(400, 'El archivo supera los 2,5 MB.');
            fileId = crypto.randomUUID();
            await escribirArchivo(fileId, buf);
            archivo = str(b.archivo.name, 120).replace(/[\\/"\r\n]/g, '_') || 'tarea';
          }
          const nuevos = [...new Set(b.tramos)].filter(t => !db.ausencias.some(a => a.profesor === prof && a.fecha === b.fecha && a.tramo === t));
          if (!nuevos.length) { if (fileId) borrarArchivoSiHuerfano(fileId); fail(409, 'Esa ausencia ya está registrada.'); }
          nuevos.forEach(t => {
            const x = { id: crypto.randomUUID(), profesor: prof, fecha: b.fecha, grupo, aula, tramo: t, instrucciones: str(b.instrucciones, 1000) || 'Sin instrucciones.', archivo, fileId, suplente: '-', estado: 'Pendiente', creada: new Date().toISOString() };
            db.ausencias.push(x); anota(s, 'Creó', desc(x), x.id);
          });
          await save(); return send(res, 201, { creadas: nuevos.length });
        }
        const a = db.ausencias.find(x => x.id === r[1]); if (!a) fail(404, 'No existe esa ausencia.');
        if (m === 'PATCH') {
          const b = await body(req); let aviso = null;
          if (b.accion === 'cubrir') { need(s, ['guardia', 'jefatura']); const sup = s.rol === 'guardia' ? s.nombre : b.suplente; if (a.estado !== 'Pendiente' || !db.guardias.includes(sup)) fail(400, 'No se puede asignar.'); a.suplente = sup; a.estado = 'Cubierta'; anota(s, 'Cubrió', `${desc(a)} → ${sup.split(' (')[0]}`, a.id); }
          else if (b.accion === 'resolver') { need(s, ['guardia', 'jefatura']); if (a.estado !== 'Cubierta') fail(400, 'Primero debe estar cubierta.'); a.estado = 'Resuelta'; anota(s, 'Resolvió', desc(a), a.id); }
          else if (b.accion === 'reabrir') { need(s, ['jefatura']); a.suplente = '-'; a.estado = 'Pendiente'; anota(s, 'Reabrió', desc(a), a.id); }
          else if (b.accion === 'editar') aviso = await editar(s, a, b);
          else fail(400, 'Acción no válida.');
          await save(); return send(res, 200, { ok: true, aviso });
        }
        if (m === 'DELETE') {
          need(s, ['profesor', 'jefatura']);
          if (s.rol === 'profesor' && a.profesor !== s.nombre) fail(403, 'Solo puedes eliminar tus propias ausencias.');
          if (s.rol === 'profesor' && a.estado !== 'Pendiente') fail(403, 'Ya tiene suplente asignado. Pide a Jefatura que la elimine.');
          anota(s, 'Eliminó', desc(a), a.id); db.ausencias = db.ausencias.filter(x => x !== a); borrarArchivoSiHuerfano(a.fileId);
          await save(); return send(res, 200, { ok: true });
        }
      }

      if (r[0] === 'listas' && m === 'PUT') {
        need(s, ['jefatura']); const b = await body(req);
        const pr = listaTexto(b.profesores, 120), gu = listaTexto(b.guardias, 120);
        if (!pr.length) fail(400, 'La lista de profesores no puede quedar vacía.');
        const dif = (nuevo, viejo) => [nuevo.filter(x => !viejo.includes(x)), viejo.filter(x => !nuevo.includes(x))];
        const [ap, qp] = dif(pr, db.profesores), [ag, qg] = dif(gu, db.guardias), lst = (t, l) => l.length ? `${t}: ${l.map(cortoT).join(', ')}` : '';
        const det = [lst('Profesores añadidos', ap), lst('Profesores quitados', qp), lst('Guardias añadidos', ag), lst('Guardias quitados', qg)].filter(Boolean).join('. ');
        if (det) anota(s, 'Listas', det);
        db.profesores = pr; db.guardias = gu; sincronizarCuentasEn(db);
        await save(); return send(res, 200, { ok: true });
      }
      if (r[0] === 'claves' && m === 'PUT') {
        need(s, ['jefatura']); const b = await body(req);
        if (b.rol !== 'jefatura' || typeof b.clave !== 'string' || b.clave.length < 10 || b.clave.length > 200) fail(400, 'La contraseña debe tener al menos 10 caracteres.');
        db.claves[b.rol] = hash(b.clave); db.inicial[b.rol] = false; anota(s, 'Contraseña', 'Cambió la contraseña de Jefatura');
        await save();
        for (const [t, x] of sessions) if (x.rol === b.rol && t !== hk((req.headers.authorization || '').slice(7))) quitarSesion(t);
        return send(res, 200, { ok: true });
      }
      if (r[0] === 'cuentas' && r[1] === 'reiniciar' && m === 'POST') {
        need(s, ['jefatura']); const b = await body(req), out = [], rol = b.rol || 'profesor';
        if (!CUENTAS[rol]) fail(400, 'Perfil no válido.');
        const mapa = db[CUENTAS[rol][1]], nombres = b.todos ? Object.keys(mapa).filter(n => !mapa[n].hash) : [str(b.nombre, 120)];
        for (const n of nombres) {
          const c = mapa[n]; if (!c) continue;
          const p = gen(10); c.hash = hash(p); c.temporal = true; out.push({ nombre: n, usuario: c.usuario, clave: p });
          anota(s, 'Contraseña', `Generó una contraseña temporal para ${n.split(' (')[0]} (${rol === 'guardia' ? 'profesor de guardia' : 'profesor'})`);
          for (const [t, x] of sessions) if (x.rol === rol && x.nombre === n) quitarSesion(t);
        }
        if (!out.length) fail(400, 'No hay cuentas que generar.');
        await save(); return send(res, 200, { cuentas: out });
      }
      if (r[0] === 'mi-clave' && m === 'PUT') {
        need(s, ['profesor', 'guardia']); const b = await body(req), c = db[CUENTAS[s.rol][1]][s.nombre];
        if (!c || !c.hash || typeof b.actual !== 'string' || b.actual.length > 200 || !check(b.actual, c.hash)) fail(400, 'La contraseña actual no es correcta.');
        if (typeof b.nueva !== 'string' || b.nueva.length < 10 || b.nueva.length > 200) fail(400, 'La nueva contraseña debe tener al menos 10 caracteres.');
        c.hash = hash(b.nueva); c.temporal = false; anota(s, 'Contraseña', 'Cambió su propia contraseña');
        await save();
        const tk = (req.headers.authorization || '').slice(7);
        for (const [t, x] of sessions) if (x.rol === s.rol && x.nombre === s.nombre && t !== hk(tk)) quitarSesion(t);
        return send(res, 200, { ok: true });
      }
      if (r[0] === 'pendientes' && m === 'GET') {
        need(s, ['guardia', 'jefatura']); const h = hoy();
        const l = db.ausencias.filter(a => a.estado === 'Pendiente' && a.fecha >= h).sort((a, b) => a.fecha.localeCompare(b.fecha) || TRAMOS.indexOf(a.tramo) - TRAMOS.indexOf(b.tramo))
          .slice(0, 300).map(({ id, profesor, fecha, tramo, grupo, aula }) => ({ id, profesor, fecha, tramo, grupo, aula }));
        return send(res, 200, { hoy: h, pendientes: l });
      }
      if (r[0] === 'copias') {
        need(s, ['jefatura']);
        const lista = () => (fs.existsSync(COPIAS) ? fs.readdirSync(COPIAS).filter(n => RE_COPIA.test(n)).sort().reverse() : []).map(n => { const st = fs.statSync(path.join(COPIAS, n)); return { nombre: n, fecha: n.slice(3, 13), bytes: st.size, modificada: st.mtime.toISOString() }; });
        if (m === 'GET' && !r[1]) return send(res, 200, { copias: lista(), carpeta: COPIAS });
        if (m === 'POST') { if (!hacerCopia()) fail(500, 'No se pudo crear la copia. Revisa la consola del servidor.'); anota(s, 'Copia', 'Creó una copia de seguridad manual'); await save(); return send(res, 200, { copias: lista(), carpeta: COPIAS }); }
        if (m === 'GET' && RE_COPIA.test(r[1] || '') && fs.existsSync(path.join(COPIAS, r[1]))) {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="${r[1]}"` });
          return res.end(fs.readFileSync(path.join(COPIAS, r[1])));
        }
      }
      if (r[0] === 'historial' && m === 'GET') {
        need(s, ['jefatura']); const ini = u.searchParams.get('desde') || '0000-00-00', fin = u.searchParams.get('hasta') || '9999-99-99';
        if (!DATE.test(ini) || !DATE.test(fin)) fail(400, 'Fechas no válidas.');
        const l = db.historial.filter(x => { const d = diaLocal(x.t); return d >= ini && d <= fin; }).reverse();
        return send(res, 200, { historial: l.slice(0, 1000), total: l.length });
      }
      if (r[0] === 'informe' && m === 'GET') {
        need(s, ['jefatura']); const mes = u.searchParams.get('mes') || hoy().slice(0, 7);
        if (!/^\d{4}-\d{2}$/.test(mes)) fail(400, 'Mes no válido.');
        const l = db.ausencias.filter(a => a.fecha.startsWith(mes)), prof = {}, gua = {};
        for (const a of l) {
          const p = prof[a.profesor] ??= { nombre: a.profesor, tramos: 0, dias: new Set(), sinCubrir: 0 };
          p.tramos++; p.dias.add(a.fecha); if (a.estado === 'Pendiente') p.sinCubrir++;
          if (a.suplente && a.suplente !== '-') { const g = gua[a.suplente] ??= { nombre: a.suplente, cubiertas: 0, resueltas: 0 }; g.cubiertas++; if (a.estado === 'Resuelta') g.resueltas++; }
        }
        for (const n of db.guardias) gua[n] ??= { nombre: n, cubiertas: 0, resueltas: 0 };
        const por = (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]);
        return send(res, 200, {
          mes, totales: { ausencias: l.length, pendientes: l.filter(a => a.estado === 'Pendiente').length, cubiertas: l.filter(a => a.estado === 'Cubierta').length, resueltas: l.filter(a => a.estado === 'Resuelta').length, profesores: Object.keys(prof).length, dias: new Set(l.map(a => a.fecha)).size },
          profesores: Object.values(prof).map(p => ({ nombre: p.nombre, tramos: p.tramos, dias: p.dias.size, sinCubrir: p.sinCubrir })).sort((a, b) => por([a.nombre, a.tramos], [b.nombre, b.tramos])),
          guardias: Object.values(gua).sort((a, b) => por([a.nombre, a.cubiertas], [b.nombre, b.cubiertas]))
        });
      }
      fail(404, 'No encontrado.');
    } catch (e) {
      if (!e.status) console.error(e);
      send(res, e.status || 500, { error: e.status ? e.message : 'Error interno del servidor.', codigo: e.codigo });
    }
  }).listen(PORT, () => console.log(`\nGuardias en marcha: http://localhost:${PORT}\n`));
}

start().catch(e => { console.error('Error al iniciar:', e); process.exit(1); });
