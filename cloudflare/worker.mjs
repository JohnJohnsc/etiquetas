import { DurableObject } from "cloudflare:workers";
import { createHash, timingSafeEqual } from "node:crypto";

const CAMPOS = ["pp","pg","nombre","finca","variedad","proceso","ingreso","tipo","muestra","pilado","hum1","temp1","malla","mano","densi","base","hum2","temp2","aw","gl","kghl","oro","secado","brix","lote","fir","preparado","silo","tueste"];
const POR_PAGINA = 30;
const json = (c, status = 200) => new Response(JSON.stringify(c), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const igual = (a, b) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
const limpio = t => String(t).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const nombreDe = d => String(d.nombre || d.variedad || "sin nombre") + (d.pp ? " (PP " + d.pp + ")" : "");
// Las iniciales son las primeras letras del nombre del café: "PAL-MOKKITA LOTE 14" -> PAL
const iniciales = n => (limpio(n || "").trim().match(/^[a-z]{2,}/) || [""])[0];
// Siglas de las fincas. Tienen prioridad sobre lo que la app aprenda.
const FINCAS = {
  pal: "EL PALOMAR ESTATE", pe: "EL PALOMAR ESTATE",
  vol: "VOLCANCITO ESTATE", ve: "VOLCANCITO ESTATE",
  mg: "MARGARITA ESTATE", me: "MARGARITA ESTATE", mv: "MARGARITA ESTATE",
  lr: "LOS ROSALES ESTATE", le: "LOS ROSALES ESTATE"
};
const num = v => { const t = String(v ?? "").replace(/[%\s]/g, "").replace(",", "."); return t === "" ? NaN : Number(t); };
// Libras, oro aproximado y merma, con la misma cuenta que se ve en la app.
const cuentas = d => {
  const m = num(d.muestra), v = num(d.pilado), lb = num(d.lote);
  let o = num(d.oro);
  if (isNaN(o)) o = v - ["malla", "mano", "densi"].reduce((a, k) => a + (num(d[k]) || 0), 0);
  const vale = m > 0 && v <= m && o >= 0 && o <= v;
  return { lb: lb > 0 ? lb : 0, oroLb: vale && lb > 0 ? lb * o / m : 0 };
};
// Planilla de cata SCAA: 7 atributos de 6 a 10 (en cuartos), 3 por tazas (2 puntos cada una) y defectos.
const ATRIBUTOS = ["aroma", "sabor", "regusto", "acidez", "cuerpo", "balance", "general"];
const fichaDe = f => {
  const r = {};
  for (const k of ["catador", "comentario"]) { const v = String(f?.[k] ?? "").trim().slice(0, 200); if (v) r[k] = v; }
  let total = 0, completa = true;
  for (const k of ATRIBUTOS) { const n = num(f?.[k]); if (n >= 6 && n <= 10 && n * 4 % 1 === 0) { r[k] = n; total += n; } else completa = false; }
  const tazas = (k, def) => { const n = num(f?.[k]); return Number.isInteger(n) && n >= 0 && n <= 5 ? n : def; };
  for (const k of ["uniformidad", "limpia", "dulzor"]) { r[k] = tazas(k, 5); total += 2 * r[k]; }
  r.leves = tazas("leves", 0); r.graves = tazas("graves", 0);
  total -= 2 * r.leves + 4 * r.graves;
  if (completa) r.puntaje = Math.max(0, total);
  return r;
};
const mediana = l => {
  if (!l.length) return "";
  const o = [...l].sort((a, b) => a - b), m = o.length >> 1;
  return String(Math.round((o.length % 2 ? o[m] : (o[m - 1] + o[m]) / 2) * 100) / 100);
};
// El número de lote empieza en 01 cada año (hora de Panamá).
const anioDe = t => new Date(t - 5 * 3600e3).getUTCFullYear();
const VARIEDADES = ["EV", "EB", "SL-28", "PACAMARA", "CATUAI", "CRIOLLO", "RUMESUDAN", "MOKKA", "MOKKITA", "GEISHA"];
// La casilla de cada lote sale de su variedad; si está vacía, se busca en el nombre.
const REGLAS = [["MOKKITA", /\bmo(k|c|kk|cc)ita/], ["MOKKA", /\bmo(k|c|kk|cc|ch)a\b/], ["GEISHA", /\bge[i]?sha/], ["PACAMARA", /pacamara/], ["CATUAI", /catuai/], ["CRIOLLO", /criollo/], ["RUMESUDAN", /r[uo]me ?sudan/], ["SL-28", /\bsl ?28/], ["EV", /\b(pal|pe|vol|ve|mg|me|mv|lr|le)?ev(lote)?(?![a-z])|green ?(tip|type)/], ["EB", /\b(pal|pe|vol|ve|mg|me|mv|lr|le)?eb(lote)?(?![a-z])|brown ?(tip|type)/]];
const casillaDe = d => {
  // Primero la variedad escrita; si no se reconoce, el código que venga en el nombre.
  for (const x of [d.variedad, d.nombre]) {
    const t = String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ");
    const r = REGLAS.find(([, re]) => re.test(t));
    if (r) return r[0];
  }
  return "OTRAS";
};
const idValido = id => /^[a-z0-9-]{8,40}$/i.test(String(id));

export class Almacen extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS lotes (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, datos TEXT NOT NULL, editado INTEGER NOT NULL, borrado INTEGER)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS recientes ON lotes (editado DESC) WHERE borrado IS NULL");
    this.sql.exec("DROP INDEX IF EXISTS por_pp");
    this.sql.exec("CREATE TABLE IF NOT EXISTS catas (i INTEGER PRIMARY KEY AUTOINCREMENT, lote TEXT NOT NULL, t INTEGER NOT NULL, quien TEXT, nota TEXT)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS catas_lote ON catas (lote)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS catas_dia ON catas (t)");
    if (!this.filas("PRAGMA table_info(lotes)").some(c => c.name === "creado")) {
      this.sql.exec("ALTER TABLE lotes ADD COLUMN creado INTEGER");
      this.sql.exec("UPDATE lotes SET creado = editado");
    }
    this.sql.exec("CREATE INDEX IF NOT EXISTS por_dia ON lotes (creado)");
    this.sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS indice USING fts5(texto)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS registro (i INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, quien TEXT, accion TEXT, lote TEXT, cambios TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS fincas (ini TEXT PRIMARY KEY, finca TEXT NOT NULL)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS lotes_creado ON lotes (creado)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS catas_t ON catas (t)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS planillas (i INTEGER PRIMARY KEY AUTOINCREMENT, lote TEXT NOT NULL, cata INTEGER NOT NULL, t INTEGER NOT NULL, quien TEXT, ficha TEXT NOT NULL)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS planillas_lote ON planillas (lote)");
    if (!this.filas("PRAGMA table_info(catas)").some(c => c.name === "cid")) this.sql.exec("ALTER TABLE catas ADD COLUMN cid TEXT");
    this.recuperar();
    this.numerar();
    if (!this.filas("PRAGMA table_info(lotes)").some(c => c.name === "anio")) this.ctx.storage.transactionSync(() => {
      this.sql.exec("ALTER TABLE lotes ADD COLUMN anio INTEGER");
      this.sql.exec("UPDATE lotes SET anio = CAST(strftime('%Y', coalesce(creado, editado) / 1000 - 18000, 'unixepoch') AS INTEGER)");
      this.sql.exec("CREATE INDEX IF NOT EXISTS por_anio ON lotes (anio DESC, num) WHERE borrado IS NULL");
    });
    this.sql.exec("CREATE TABLE IF NOT EXISTS ajustes (k TEXT PRIMARY KEY)");
    if (!this.filas("SELECT k FROM ajustes WHERE k = 'indice-fincas-mv'").length) {
      this.ctx.storage.transactionSync(() => {
        for (const f of this.filas("SELECT n, datos FROM lotes WHERE borrado IS NULL")) this.indexar(f.n, JSON.parse(f.datos));
        this.sql.exec("INSERT INTO ajustes (k) VALUES ('indice-fincas-mv')");
      });
    }
    // Desde cuándo tiene impresa su etiqueta de cata; lo ya impreso se toma del registro.
    if (!this.filas("PRAGMA table_info(lotes)").some(c => c.name === "etiquetado")) this.ctx.storage.transactionSync(() => {
      this.sql.exec("ALTER TABLE lotes ADD COLUMN etiquetado INTEGER");
      const impresos = new Map();
      for (const e of this.filas("SELECT t, lote FROM registro WHERE accion IN ('exportó una etiqueta', 'exportó etiquetas de cata') ORDER BY t DESC"))
        for (const nombre of String(e.lote).split(", ")) impresos.set(nombre, e.t);
      for (const f of this.filas("SELECT n, datos, creado FROM lotes")) {
        const t = impresos.get(nombreDe(JSON.parse(f.datos)));
        if (t && t >= (f.creado || 0)) this.sql.exec("UPDATE lotes SET etiquetado = ? WHERE n = ?", t, f.n);
      }
    });
    // Una sola vez: los lotes del 31-12-2026 vuelven a "Por catar", porque la marca tomada del registro los dejó fuera.
    if (!this.filas("SELECT k FROM ajustes WHERE k = 'porcatar-31-12'").length) this.ctx.storage.transactionSync(() => {
      const hoy = this.sql.exec("UPDATE lotes SET etiquetado = NULL WHERE creado >= 1798693200000 AND creado < 1798779600000 AND etiquetado IS NOT NULL").rowsWritten;
      this.sql.exec("INSERT INTO ajustes (k) VALUES ('porcatar-31-12')");
      if (hoy) this.anotar("Sistema", "devolvió a Por catar", "los lotes añadidos el 31-12-2026");
    });
    this.sql.exec("CREATE INDEX IF NOT EXISTS por_catar ON lotes (creado DESC) WHERE borrado IS NULL AND etiquetado IS NULL");
  }
  // Recupera, una sola vez, los lotes que quedaron escritos encima de otro (les cambiaron el PP).
  recuperar() {
    for (const e of this.filas("SELECT i, cambios FROM registro WHERE accion = 'editó' AND t < 1798576894000 ORDER BY i DESC")) {
      const cambios = JSON.parse(e.cambios);
      const pp = cambios.find(([k]) => k === "pp");
      const id = "recuperado-" + e.i;
      if (!pp || !pp[1] || !pp[2] || this.uno(id)) continue;
      const actual = this.filas("SELECT * FROM lotes WHERE borrado IS NULL ORDER BY n").find(f => JSON.parse(f.datos).pp === pp[2]);
      if (!actual) continue;
      const datos = JSON.parse(actual.datos);
      for (const [k, antes] of cambios) { if (antes) datos[k] = antes; else delete datos[k]; }
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("INSERT INTO lotes (id, datos, editado, creado) VALUES (?, ?, ?, ?)", id, JSON.stringify(datos), Date.now(), actual.creado);
        this.indexar(this.uno(id).n, datos);
        this.anotar("Sistema", "recuperó", nombreDe(datos));
      });
    }
  }
  // Número visible del lote: 1, 2, 3... en el orden en que se ingresaron.
  numerar() {
    if (this.filas("PRAGMA table_info(lotes)").some(c => c.name === "num")) return;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("ALTER TABLE lotes ADD COLUMN num INTEGER");
      const ingreso = f => this.filas("SELECT min(t) AS t FROM registro WHERE accion IN ('creó', 'editó') AND lote = ?", nombreDe(JSON.parse(f.datos)))[0].t || f.creado;
      this.filas("SELECT * FROM lotes WHERE borrado IS NULL").map(f => ({ f, t: ingreso(f) })).sort((a, b) => a.t - b.t || a.f.n - b.f.n)
        .forEach(({ f }, i) => {
          this.sql.exec("UPDATE lotes SET num = ? WHERE n = ?", i + 1, f.n);
          this.indexar(f.n, JSON.parse(f.datos));
        });
      this.sql.exec("CREATE INDEX IF NOT EXISTS por_num ON lotes (num) WHERE borrado IS NULL");
    });
  }
  indexar(n, datos) {
    const num = this.filas("SELECT * FROM lotes WHERE n = ?", n)[0]?.num || n;
    const texto = limpio([num, datos.pp, datos.pg, datos.nombre, datos.finca || this.fincaDe(datos.nombre), datos.variedad, datos.proceso, datos.ingreso, datos.tueste].filter(Boolean).join(" "));
    this.sql.exec("DELETE FROM indice WHERE rowid = ?", n);
    this.sql.exec("INSERT INTO indice (rowid, texto) VALUES (?, ?)", n, texto);
  }
  filas(q, ...a) { return this.sql.exec(q, ...a).toArray(); }
  uno(id) { return idValido(id) ? this.filas("SELECT * FROM lotes WHERE id = ?", id)[0] : undefined; }
  salida(f) {
    const datos = JSON.parse(f.datos);
    const c = this.filas("SELECT count(*) AS total, max(t) AS ultima FROM catas WHERE lote = ?", f.id)[0];
    // Ingresar el lote es su cata 01; cada vez que se vuelve a catar suma una.
    const total = c.total + 1;
    datos.cata = String(total).padStart(2, "0");
    if (!datos.finca) { const finca = this.fincaDe(datos.nombre); if (finca) datos.finca = finca; }
    return { puntaje: this.puntaje(f.id), id: f.id, n: f.num || f.n, anio: f.anio || anioDe(f.creado || f.editado), editado: f.editado, catas: total, ultima: c.ultima || f.creado, creado: f.creado, etiquetado: f.etiquetado || 0, datos };
  }
  // Se guarda cada planilla; el puntaje del lote es la mediana de todas.
  planillas(id) { return this.filas("SELECT i, cata, ficha FROM planillas WHERE lote = ? ORDER BY i LIMIT 500", id).map(f => ({ p: f.i, cata: f.cata, ...JSON.parse(f.ficha) })); }
  puntaje(id) { return mediana(this.planillas(id).map(x => x.puntaje)); }
  fincas() { return { ...Object.fromEntries(this.filas("SELECT ini, finca FROM fincas LIMIT 500").map(f => [f.ini, f.finca])), ...FINCAS }; }
  fincaDe(nombre) { const i = iniciales(nombre); return i ? FINCAS[i] || this.filas("SELECT finca FROM fincas WHERE ini = ?", i)[0]?.finca : undefined; }
  anotar(quien, accion, lote, cambios = []) {
    this.sql.exec("INSERT INTO registro (t, quien, accion, lote, cambios) VALUES (?, ?, ?, ?, ?)", Date.now(), quien, accion, lote, JSON.stringify(cambios));
  }

  async fetch(req) {
    if (req.method !== "POST") return json({ error: "Método no permitido" }, 405);
    let p;
    try { p = await req.json(); } catch { return json({ error: "Datos no válidos" }, 400); }
    const clave = String(p.clave || ""), admin = this.env.CLAVE_ADMIN;
    if (clave && !admin) return json({ error: "Falta crear CLAVE_ADMIN en Cloudflare." }, 503);
    if (clave && !igual(clave, admin)) { await new Promise(r => setTimeout(r, 1000)); return json({ error: "Clave incorrecta" }, 401); }
    const rol = clave ? "admin" : "equipo";
    const quien = clave ? "Administrador" : "Equipo " + String(p.equipo || "").replace(/[^a-z0-9]/gi, "").slice(0, 4).toUpperCase();

    if (p.accion === "buscar") {
      const palabras = limpio(p.q || "").match(/[a-z0-9]+/g) || [];
      const desde = Math.max(0, Math.floor(Number(p.desde) || 0));
      // Con filtros de finca, variedad o proceso se revisan los lotes uno por uno.
      const filtros = ["finca", "variedad", "proceso"].map(k => [k, limpio(p.filtros?.[k] || "").trim()]).filter(([, v]) => v);
      if (filtros.length) {
        // Al filtrar por finca, cada finca se cuenta desde 01 en cada año.
        const porFinca = filtros.some(([k]) => k === "finca"), cuenta = {};
        const todos = this.filas("SELECT * FROM lotes WHERE borrado IS NULL ORDER BY anio DESC, num").filter(f => {
          const d = JSON.parse(f.datos);
          d.finca ||= this.fincaDe(d.nombre) || "";
          if (porFinca) { const k = f.anio + "|" + limpio(d.finca).trim(); f.nf = cuenta[k] = (cuenta[k] || 0) + 1; }
          const texto = limpio([f.num, d.pp, d.pg, d.nombre, d.finca, d.variedad, d.proceso].filter(Boolean).join(" ")).match(/[a-z0-9]+/g) || [];
          return filtros.every(([k, v]) => limpio(k === "variedad" ? casillaDe(d) : d[k] || "").trim() === v) && palabras.every(x => texto.some(t => t.startsWith(x)));
        });
        return json({ rol, fincas: this.fincas(), total: todos.length, lotes: todos.slice(desde, desde + POR_PAGINA).map(f => ({ ...this.salida(f), nf: f.nf })), hayMas: todos.length > desde + POR_PAGINA });
      }
      const filas = palabras.length
        ? this.filas("SELECT l.* FROM indice JOIN lotes l ON l.n = indice.rowid WHERE indice MATCH ? AND l.borrado IS NULL ORDER BY l.anio DESC, l.num LIMIT ? OFFSET ?", palabras.map(x => '"' + x + '"*').join(" "), POR_PAGINA + 1, desde)
        : this.filas("SELECT * FROM lotes WHERE borrado IS NULL ORDER BY anio DESC, num LIMIT ? OFFSET ?", POR_PAGINA + 1, desde);
      return json({ rol, fincas: this.fincas(), lotes: filas.slice(0, POR_PAGINA).map(f => this.salida(f)), hayMas: filas.length > POR_PAGINA });
    }

    // Copia para trabajar sin internet: los últimos 2000 lotes con sus catas. Si nada cambió, no se vuelve a mandar.
    if (p.accion === "copia") {
      const version = "e:" + (this.filas("SELECT max(i) AS v FROM registro")[0]?.v || 0);
      if (p.version === version) return json({ igual: true });
      const catas = new Map(), planillas = new Map();
      const meter = (m, k, v) => m.has(k) ? m.get(k).push(v) : m.set(k, [v]);
      for (const c of this.filas("SELECT i, lote, t, nota, cid FROM catas ORDER BY i")) meter(catas, c.lote, c);
      for (const q of this.filas("SELECT i, lote, cata, ficha FROM planillas ORDER BY i")) meter(planillas, q.lote, { p: q.i, cata: q.cata, ...JSON.parse(q.ficha) });
      const lotes = this.filas("SELECT * FROM lotes WHERE borrado IS NULL ORDER BY anio DESC, num DESC LIMIT 2000").map(f => {
        const d = JSON.parse(f.datos), cs = catas.get(f.id) || [], ps = planillas.get(f.id) || [];
        d.cata = "01"; d.finca ||= this.fincaDe(d.nombre) || "";
        return { id: f.id, n: f.num || f.n, anio: f.anio, creado: f.creado || f.editado, etiquetado: f.etiquetado || 0, datos: d, catas: 1 + cs.length, puntaje: mediana(ps.map(q => q.puntaje)),
          lista: [{ i: 0, t: f.creado || f.editado, nota: "" }, ...cs].map(c => ({ i: c.i, t: c.t, cid: c.cid || "", nota: c.nota || "", planillas: ps.filter(q => q.cata === c.i) })) };
      });
      return json({ version, lotes, fincas: this.fincas() });
    }

    if (p.accion === "opciones") {
      const valores = { finca: new Map(), variedad: new Map(), proceso: new Map() };
      const conteo = {};
      for (const f of this.filas("SELECT datos FROM lotes WHERE borrado IS NULL")) {
        const d = JSON.parse(f.datos);
        d.finca ||= this.fincaDe(d.nombre) || "";
        const c = casillaDe(d); conteo[c] = (conteo[c] || 0) + 1;
        for (const k in valores) { const v = String(d[k] || "").trim(); if (v) valores[k].set(limpio(v), v.toUpperCase()); }
      }
      return json({ ...Object.fromEntries(Object.entries(valores).map(([k, m]) => [k, [...m.values()].sort()])), conteo });
    }

    // Pestaña Catas: cada cata (el ingreso es la primera), de la más reciente a la más antigua.
    if (p.accion === "catasPorDia") {
      const palabras = limpio(p.q || "").match(/[a-z0-9]+/g) || [];
      const desde = Math.max(0, Math.floor(Number(p.desde) || 0)), tope = desde + POR_PAGINA + 1;
      const busca = palabras.length ? " AND l.n IN (SELECT rowid FROM indice WHERE indice MATCH ?)" : "";
      const args = palabras.length ? [palabras.map(x => '"' + x + '"*').join(" ")] : [];
      const todas = [
        ...this.filas("SELECT l.id, l.creado AS t, 1 AS vez FROM lotes l WHERE l.borrado IS NULL" + busca + " ORDER BY l.creado DESC LIMIT ?", ...args, tope),
        ...this.filas("SELECT l.id, c.t, 1 + (SELECT count(*) FROM catas x WHERE x.lote = c.lote AND x.i <= c.i) AS vez, c.i, c.nota FROM catas c JOIN lotes l ON l.id = c.lote WHERE l.borrado IS NULL" + busca + " ORDER BY c.t DESC LIMIT ?", ...args, tope),
      ].sort((a, b) => b.t - a.t);
      return json({
        catas: todas.slice(desde, desde + POR_PAGINA).map(x => {
          const lista = this.planillas(x.id), suyas = lista.filter(q => q.cata === (x.i || 0));
          return { t: x.t, vez: x.vez, i: x.i, nota: x.nota || "", planillas: suyas, mediana: mediana(suyas.map(q => q.puntaje)), total: lista.length, lote: this.salida(this.uno(x.id)) };
        }),
        hayMas: todas.length > desde + POR_PAGINA,
      });
    }

    // Lotes sin etiqueta de cata impresa.
    if (p.accion === "porcatar") {
      const desde = Math.max(0, Math.floor(Number(p.desde) || 0)), donde = "FROM lotes WHERE borrado IS NULL AND etiquetado IS NULL";
      const filas = this.filas("SELECT * " + donde + " ORDER BY creado DESC, n DESC LIMIT ? OFFSET ?", POR_PAGINA + 1, desde);
      return json({ total: this.filas("SELECT count(*) AS c " + donde)[0].c, lotes: filas.slice(0, POR_PAGINA).map(f => this.salida(f)), hayMas: filas.length > POR_PAGINA });
    }

    // Lotes añadidos, del más nuevo al más antiguo.
    if (p.accion === "recientes") {
      const desde = Math.max(0, Math.floor(Number(p.desde) || 0));
      const filas = this.filas("SELECT * FROM lotes WHERE borrado IS NULL ORDER BY creado DESC, n DESC LIMIT ? OFFSET ?", POR_PAGINA + 1, desde);
      return json({ lotes: filas.slice(0, POR_PAGINA).map(f => this.salida(f)), hayMas: filas.length > POR_PAGINA });
    }

    // Días con movimientos, para los cuadros del Historial.
    if (p.accion === "dias") {
      const off = Number(p.off) || 0, tope = Math.min(1000, Math.max(1, Math.floor(Number(p.tope) || 12)));
      const dias = new Map(), poner = (f, i) => { const v = dias.get(f.dd) || [f.dd, 0, 0]; v[i] = f.c; dias.set(f.dd, v); };
      this.filas("SELECT CAST((creado - ?) / 86400000 AS INTEGER) AS dd, count(*) AS c FROM lotes WHERE borrado IS NULL AND creado IS NOT NULL GROUP BY dd ORDER BY dd DESC LIMIT ?", off, tope + 1).forEach(f => poner(f, 1));
      this.filas("SELECT CAST((c.t - ?) / 86400000 AS INTEGER) AS dd, count(*) AS c FROM catas c JOIN lotes l ON l.id = c.lote WHERE l.borrado IS NULL GROUP BY dd ORDER BY dd DESC LIMIT ?", off, tope + 1).forEach(f => poner(f, 2));
      const todos = [...dias.values()].sort((a, b) => b[0] - a[0]);
      return json({ dias: todos.slice(0, tope), hayMas: todos.length > tope });
    }

    if (p.accion === "dia") {
      const ini = Number(p.ini) || 0, fin = Number(p.fin) || 0;
      const lotes = this.filas("SELECT * FROM lotes WHERE creado >= ? AND creado < ? AND borrado IS NULL ORDER BY num LIMIT 1000", ini, fin).map(f => this.salida(f));
      const catas = this.filas("SELECT c.i, c.lote AS id, c.t, c.nota, l.num AS n, l.anio, l.datos FROM catas c JOIN lotes l ON l.id = c.lote WHERE c.t >= ? AND c.t < ? AND l.borrado IS NULL ORDER BY c.t LIMIT 500", ini, fin)
        .map(c => ({ t: c.t, nota: c.nota || (m => m && m + " pts")(mediana(this.planillas(c.id).filter(q => q.cata === c.i).map(q => q.puntaje))), n: c.n, anio: c.anio, lote: nombreDe(JSON.parse(c.datos)) }));
      return json({ lotes, catas });
    }

    if (p.accion === "guardar") {
      if (!idValido(p.id)) return json({ error: "Lote no válido" }, 400);
      let id = p.id, previo = this.uno(id);
      if (previo?.borrado) return json({ error: "Ese lote fue eliminado por otra persona." }, 409);
      const datos = previo ? JSON.parse(previo.datos) : {};
      // Protección: si cambia el PP de un lote guardado, se guarda como lote nuevo y el anterior no se toca,
      // salvo que la persona confirme que está corrigiendo (p.corregir).
      const ppNuevo = typeof p.cambios?.pp === "string" ? p.cambios.pp.trim() : "";
      if (previo && datos.pp && ppNuevo && ppNuevo !== datos.pp.trim() && p.corregir !== true) { id = crypto.randomUUID(); previo = undefined; }
      const cambios = [];
      for (const k of CAMPOS) {
        if (typeof p.cambios?.[k] !== "string") continue;
        const antes = datos[k] || "", despues = p.cambios[k].slice(0, 200);
        if (antes !== despues) { datos[k] = despues; cambios.push([k, antes, despues]); }
      }
      if (!previo && !datos.finca) { const finca = this.fincaDe(datos.nombre); if (finca) { datos.finca = finca; cambios.push(["finca", "", finca]); } }
      // La app aprende la finca de cada iniciales a partir de lo que se escribe.
      const ini = iniciales(datos.nombre);
      if (ini && datos.finca && cambios.some(([k]) => k === "finca")) this.sql.exec("INSERT INTO fincas (ini, finca) VALUES (?, ?) ON CONFLICT(ini) DO UPDATE SET finca = excluded.finca", ini, datos.finca.trim());
      // Un lote guardado sin internet conserva la hora en que se escribió (hasta 30 días atrás).
      const pedido = Number(p.creado), ahora = Date.now();
      const creado = pedido > ahora - 30 * 864e5 && pedido < ahora ? Math.floor(pedido) : ahora;
      if (cambios.length || !previo) {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec("INSERT INTO lotes (id, datos, editado, creado, anio) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET datos = excluded.datos, editado = excluded.editado", id, JSON.stringify(datos), Date.now(), creado, anioDe(creado));
          this.sql.exec("UPDATE lotes SET num = (SELECT coalesce(max(num), 0) + 1 FROM lotes WHERE borrado IS NULL AND anio = ?) WHERE id = ? AND num IS NULL", this.uno(id).anio, id);
          this.indexar(this.uno(id).n, datos);
          this.anotar(quien, previo ? "editó" : "creó", nombreDe(datos), cambios);
        });
      }
      return json(this.salida(this.uno(id)));
    }

    if (["catar", "catas", "quitarCata", "puntuar", "quitarPlanilla"].includes(p.accion)) {
      const f = this.uno(p.id);
      if (!f || f.borrado) return json({ error: "Ese lote ya no existe." }, 404);
      const lote = nombreDe(JSON.parse(f.datos));
      const anotarPlanilla = (cata, ficha) => this.sql.exec("INSERT INTO planillas (lote, cata, t, quien, ficha) VALUES (?, ?, ?, ?, ?)", f.id, cata, Date.now(), quien, JSON.stringify(ficha));
      const pid = String(p.ficha?.pid || "").slice(0, 40), cid = String(p.cid || "").slice(0, 40);
      // Lo enviado desde un teléfono sin señal puede llegar dos veces: cada cata y puntaje lleva su propia marca.
      const repetida = () => pid && this.planillas(f.id).some(q => q.pid === pid);
      const porCid = () => cid ? this.filas("SELECT i FROM catas WHERE cid = ? AND lote = ?", cid, f.id)[0]?.i : undefined;
      const hora = Number(p.t) > Date.now() - 30 * 864e5 && Number(p.t) < Date.now() ? Math.floor(Number(p.t)) : Date.now();
      if (p.accion === "catar" && porCid() === undefined) {
        const ficha = fichaDe(p.ficha);
        if (pid) ficha.pid = pid;
        const nota = String(p.nota || (ficha.puntaje === undefined && p.ficha?.comentario) || "").slice(0, 300);
        this.sql.exec("INSERT INTO catas (lote, t, quien, nota, cid) VALUES (?, ?, ?, ?, ?)", f.id, hora, quien, nota, cid || null);
        if (ficha.puntaje !== undefined) anotarPlanilla(this.filas("SELECT last_insert_rowid() AS i")[0].i, ficha);
        this.anotar(quien, "registró una cata de", lote + (nota ? " (" + nota + ")" : ""));
      }
      if (p.accion === "puntuar") {
        const ficha = fichaDe(p.ficha), cata = cid ? porCid() : Number(p.i) || 0;
        if (pid) ficha.pid = pid;
        if (cata === undefined) return json({ error: "Esa cata ya no existe." }, 404);
        if (ficha.puntaje === undefined) return json({ error: "Faltan puntos en la planilla." }, 400);
        if (cata && !this.filas("SELECT i FROM catas WHERE i = ? AND lote = ?", cata, f.id).length) return json({ error: "Esa cata ya no existe." }, 404);
        if (!p.planilla && repetida()) return json(this.salida(f));
        if (p.planilla) this.sql.exec("UPDATE planillas SET ficha = ? WHERE i = ? AND lote = ?", JSON.stringify(ficha), Number(p.planilla) || 0, f.id);
        else anotarPlanilla(cata, ficha);
        this.anotar(quien, p.planilla ? "cambió un puntaje de" : "puntuó", lote + " (" + ficha.puntaje + " pts)");
      }
      if (p.accion === "quitarPlanilla" && this.filas("SELECT i FROM planillas WHERE i = ? AND lote = ?", Number(p.planilla) || 0, f.id).length) {
        this.sql.exec("DELETE FROM planillas WHERE i = ?", Number(p.planilla));
        this.anotar(quien, "quitó un puntaje de", lote);
      }
      if (p.accion === "quitarCata" && this.filas("SELECT i FROM catas WHERE i = ? AND lote = ?", Number(p.i) || 0, f.id).length) {
        this.sql.exec("DELETE FROM catas WHERE i = ?", Number(p.i));
        this.sql.exec("DELETE FROM planillas WHERE cata = ? AND lote = ?", Number(p.i), f.id);
        this.anotar(quien, "quitó una cata de", lote);
      }
      return json({ ...this.salida(f), lista: this.filas("SELECT i, t, nota FROM catas WHERE lote = ? ORDER BY i DESC LIMIT 100", f.id) });
    }

    if (p.accion === "borrar") {
      const f = this.uno(p.id);
      if (f && !f.borrado) {
        this.sql.exec("UPDATE lotes SET borrado = ? WHERE id = ?", Date.now(), p.id);
        this.anotar(quien, "eliminó", nombreDe(JSON.parse(f.datos)));
      }
      return json({ ok: true });
    }

    // Datos frescos de los lotes elegidos, para el Excel.
    if (p.accion === "lotes") {
      const filas = (Array.isArray(p.ids) ? p.ids.slice(0, 2000) : []).map(id => this.uno(id)).filter(f => f && !f.borrado);
      return json({ lotes: filas.map(f => this.salida(f)).sort((a, b) => b.anio - a.anio || a.n - b.n) });
    }

    // Planillas de Cropster: se buscan los cafés por PP. Sin "aplicar" solo se muestra lo que se encontró.
    if (p.accion === "cropster") {
      const clave = v => String(v ?? "").toUpperCase().replace(/^\s*PP[\s\-:#.]*/, "").replace(/\s+/g, "");
      const porPP = new Map();
      for (const f of this.filas("SELECT id, datos FROM lotes WHERE borrado IS NULL")) {
        const k = clave(JSON.parse(f.datos).pp); if (k) porPP.set(k, [...(porPP.get(k) || []), f.id]);
      }
      let guardadas = 0;
      const filas = (Array.isArray(p.filas) ? p.filas.slice(0, 300) : []).map(x => {
        const ids = porPP.get(clave(x.pp)) || [];
        const ficha = fichaDe(x), final = num(x.final);
        // Manda el puntaje final de Cropster, tal como salió en la mesa.
        if (final > 0 && final <= 100) ficha.puntaje = final;
        for (const k of ATRIBUTOS) { const n = num(x[k]); if (n >= 0 && n <= 10) ficha[k] = n; }
        ficha.origen = "Cropster";
        const firma = q => [String(q.catador || "").toLowerCase(), q.puntaje, ...ATRIBUTOS.map(k => q[k])].join("|");
        const opciones = ids.map(id => { const l = this.uno(id); return { id, n: l.num || l.n, anio: l.anio, nombre: nombreDe(JSON.parse(l.datos)), ya: this.planillas(id).some(q => firma(q) === firma(ficha)) }; });
        const elegido = opciones.find(o => o.id === x.id);
        if (p.aplicar && elegido && !elegido.ya && ficha.puntaje !== undefined) {
          const ultima = this.filas("SELECT i FROM catas WHERE lote = ? ORDER BY i DESC LIMIT 1", elegido.id)[0];
          let cata = ultima ? ultima.i : 0;
          // Si ese catador ya puntuó la última cata, esta es una cata nueva.
          if (this.planillas(elegido.id).some(q => q.cata === cata && String(q.catador || "").toLowerCase() === String(ficha.catador || "").toLowerCase())) {
            this.sql.exec("INSERT INTO catas (lote, t, quien, nota) VALUES (?, ?, ?, ?)", elegido.id, Date.now(), quien, "");
            cata = this.filas("SELECT last_insert_rowid() AS i")[0].i;
          }
          this.sql.exec("INSERT INTO planillas (lote, cata, t, quien, ficha) VALUES (?, ?, ?, ?, ?)", elegido.id, cata, Date.now(), quien, JSON.stringify(ficha));
          this.anotar(quien, "importó de Cropster", elegido.nombre + " (" + ficha.puntaje + " pts)");
          guardadas++;
        }
        return { opciones, puntaje: ficha.puntaje };
      });
      return json({ filas, guardadas });
    }

    if (p.accion === "resumen") {
      const fincas = {}, anios = {};
      for (const f of this.filas("SELECT datos, anio FROM lotes WHERE borrado IS NULL")) {
        anios[f.anio] = (anios[f.anio] || 0) + 1;
        const d = JSON.parse(f.datos), k = String(d.finca || this.fincaDe(d.nombre) || "SIN FINCA").trim().toUpperCase();
        const r = fincas[k] ||= { finca: k, lotes: 0, lb: 0, oroLb: 0 }, c = cuentas(d);
        r.lotes++; r.lb += c.lb; r.oroLb += c.oroLb;
      }
      return json({ anios: Object.entries(anios).sort((a, b) => b[0] - a[0]), fincas: Object.values(fincas).sort((a, b) => b.lotes - a.lotes) });
    }

    if (["todo", "papelera", "recuperar"].includes(p.accion)) {
      if (rol !== "admin") return json({ error: "Solo el administrador puede hacer esto." }, 403);
      const desde = Math.max(0, Math.floor(Number(p.desde) || 0));
      if (p.accion === "todo") {
        const filas = this.filas("SELECT * FROM lotes WHERE borrado IS NULL ORDER BY anio DESC, num LIMIT 501 OFFSET ?", desde);
        return json({ lotes: filas.slice(0, 500).map(f => this.salida(f)), hayMas: filas.length > 500 });
      }
      if (p.accion === "recuperar") {
        const f = this.uno(p.id);
        if (f?.borrado) this.ctx.storage.transactionSync(() => {
          // Si su número ya lo tiene otro lote, toma el siguiente libre.
          const ocupado = this.filas("SELECT n FROM lotes WHERE borrado IS NULL AND num = ? AND anio = ?", f.num, f.anio).length;
          this.sql.exec("UPDATE lotes SET borrado = NULL WHERE id = ?", f.id);
          if (ocupado) this.sql.exec("UPDATE lotes SET num = (SELECT coalesce(max(num), 0) + 1 FROM lotes WHERE borrado IS NULL AND anio = ?) WHERE id = ?", f.anio, f.id);
          this.indexar(f.n, JSON.parse(f.datos));
          this.anotar(quien, "recuperó", nombreDe(JSON.parse(f.datos)));
        });
      }
      const filas = this.filas("SELECT * FROM lotes WHERE borrado IS NOT NULL ORDER BY borrado DESC LIMIT 101 OFFSET ?", p.accion === "papelera" ? desde : 0);
      return json({ lotes: filas.slice(0, 100).map(f => ({ id: f.id, n: f.num || f.n, anio: f.anio, borrado: f.borrado, datos: JSON.parse(f.datos) })), hayMas: filas.length > 100 });
    }

    if (p.accion === "exportar") {
      const ids = Array.isArray(p.ids) ? p.ids.slice(0, 200) : [], filas = ids.map(id => this.uno(id)).filter(Boolean);
      const hay = new Set(filas.map(f => f.id));
      if (/etiqueta/.test(String(p.tipo))) for (const f of filas) this.sql.exec("UPDATE lotes SET etiquetado = coalesce(etiquetado, ?) WHERE id = ?", Date.now(), f.id);
      if (filas.length) this.anotar(quien, "exportó " + String(p.tipo || "PDF").slice(0, 60), filas.map(f => nombreDe(JSON.parse(f.datos))).join(", "));
      return json({ ok: true, faltan: ids.filter(id => !hay.has(id)) });
    }

    if (p.accion === "historial") {
      if (rol !== "admin") return json({ error: "Solo el administrador puede ver el registro." }, 403);
      const desde = Math.max(0, Math.floor(Number(p.desde) || 0));
      const filas = this.filas("SELECT * FROM registro ORDER BY i DESC LIMIT 101 OFFSET ?", desde);
      return json({ movimientos: filas.slice(0, 100).map(m => ({ ...m, cambios: JSON.parse(m.cambios) })), hayMas: filas.length > 100 });
    }

    return json({ error: "Acción desconocida" }, 400);
  }
}

export default {
  fetch(req, env) {
    if (new URL(req.url).pathname === "/api") return env.DB.get(env.DB.idFromName("etiquetas")).fetch(req);
    return env.ASSETS.fetch(req);
  }
};
