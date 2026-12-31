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
const FICHA = ["puntaje", "aroma", "sabor", "acidez", "cuerpo", "catador", "comentario"];
const fichaDe = f => {
  const r = {};
  for (const k of FICHA) { const v = String(f?.[k] ?? "").trim().slice(0, 200); if (v) r[k] = v; }
  if (r.puntaje) { const n = num(r.puntaje); if (n >= 0 && n <= 100) r.puntaje = String(n); else delete r.puntaje; }
  return r;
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
    if (!this.filas("PRAGMA table_info(catas)").some(c => c.name === "ficha")) this.sql.exec("ALTER TABLE catas ADD COLUMN ficha TEXT");
    this.sql.exec("CREATE TABLE IF NOT EXISTS cata1 (lote TEXT PRIMARY KEY, ficha TEXT NOT NULL)");
    this.recuperar();
    this.numerar();
    this.sql.exec("CREATE TABLE IF NOT EXISTS ajustes (k TEXT PRIMARY KEY)");
    if (!this.filas("SELECT k FROM ajustes WHERE k = 'indice-fincas-mv'").length) {
      this.ctx.storage.transactionSync(() => {
        for (const f of this.filas("SELECT n, datos FROM lotes WHERE borrado IS NULL")) this.indexar(f.n, JSON.parse(f.datos));
        this.sql.exec("INSERT INTO ajustes (k) VALUES ('indice-fincas-mv')");
      });
    }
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
    return { puntaje: this.puntaje(f.id), id: f.id, n: f.num || f.n, editado: f.editado, catas: total, ultima: c.ultima || f.creado, creado: f.creado, datos };
  }
  // El puntaje del lote es el de su cata más reciente que tenga uno.
  puntaje(id) {
    for (const c of this.filas("SELECT ficha FROM catas WHERE lote = ? AND ficha IS NOT NULL ORDER BY i DESC LIMIT 20", id)) {
      const p = JSON.parse(c.ficha).puntaje; if (p) return p;
    }
    return this.ficha1(id).puntaje || "";
  }
  ficha1(id) { const f = this.filas("SELECT ficha FROM cata1 WHERE lote = ?", id)[0]; return f ? JSON.parse(f.ficha) : {}; }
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
        const todos = this.filas("SELECT * FROM lotes WHERE borrado IS NULL ORDER BY num").filter(f => {
          const d = JSON.parse(f.datos);
          d.finca ||= this.fincaDe(d.nombre) || "";
          const texto = limpio([f.num, d.pp, d.pg, d.nombre, d.finca, d.variedad, d.proceso].filter(Boolean).join(" ")).match(/[a-z0-9]+/g) || [];
          return filtros.every(([k, v]) => limpio(d[k] || "").trim() === v) && palabras.every(x => texto.some(t => t.startsWith(x)));
        });
        return json({ rol, fincas: this.fincas(), total: todos.length, lotes: todos.slice(desde, desde + POR_PAGINA).map(f => this.salida(f)), hayMas: todos.length > desde + POR_PAGINA });
      }
      const filas = palabras.length
        ? this.filas("SELECT l.* FROM indice JOIN lotes l ON l.n = indice.rowid WHERE indice MATCH ? AND l.borrado IS NULL ORDER BY l.num LIMIT ? OFFSET ?", palabras.map(x => '"' + x + '"*').join(" "), POR_PAGINA + 1, desde)
        : this.filas("SELECT * FROM lotes WHERE borrado IS NULL ORDER BY num LIMIT ? OFFSET ?", POR_PAGINA + 1, desde);
      return json({ rol, fincas: this.fincas(), lotes: filas.slice(0, POR_PAGINA).map(f => this.salida(f)), hayMas: filas.length > POR_PAGINA });
    }

    if (p.accion === "opciones") {
      const valores = { finca: new Map(), variedad: new Map(), proceso: new Map() };
      for (const f of this.filas("SELECT datos FROM lotes WHERE borrado IS NULL")) {
        const d = JSON.parse(f.datos);
        d.finca ||= this.fincaDe(d.nombre) || "";
        for (const k in valores) { const v = String(d[k] || "").trim(); if (v) valores[k].set(limpio(v), v.toUpperCase()); }
      }
      return json(Object.fromEntries(Object.entries(valores).map(([k, m]) => [k, [...m.values()].sort()])));
    }

    // Pestaña Catas: cada cata (el ingreso es la primera), de la más reciente a la más antigua.
    if (p.accion === "catasPorDia") {
      const palabras = limpio(p.q || "").match(/[a-z0-9]+/g) || [];
      const desde = Math.max(0, Math.floor(Number(p.desde) || 0)), tope = desde + POR_PAGINA + 1;
      const busca = palabras.length ? " AND l.n IN (SELECT rowid FROM indice WHERE indice MATCH ?)" : "";
      const args = palabras.length ? [palabras.map(x => '"' + x + '"*').join(" ")] : [];
      const todas = [
        ...this.filas("SELECT l.id, l.creado AS t, 1 AS vez FROM lotes l WHERE l.borrado IS NULL" + busca + " ORDER BY l.creado DESC LIMIT ?", ...args, tope),
        ...this.filas("SELECT l.id, c.t, 1 + (SELECT count(*) FROM catas x WHERE x.lote = c.lote AND x.i <= c.i) AS vez, c.i, c.nota, c.ficha FROM catas c JOIN lotes l ON l.id = c.lote WHERE l.borrado IS NULL" + busca + " ORDER BY c.t DESC LIMIT ?", ...args, tope),
      ].sort((a, b) => b.t - a.t);
      return json({
        catas: todas.slice(desde, desde + POR_PAGINA).map(x => ({ t: x.t, vez: x.vez, i: x.i, nota: x.nota || "", ficha: x.i ? JSON.parse(x.ficha || "{}") : this.ficha1(x.id), lote: this.salida(this.uno(x.id)) })),
        hayMas: todas.length > desde + POR_PAGINA,
      });
    }

    if (p.accion === "dia") {
      const ini = Number(p.ini) || 0, fin = Number(p.fin) || 0;
      const lotes = this.filas("SELECT * FROM lotes WHERE creado >= ? AND creado < ? AND borrado IS NULL ORDER BY num LIMIT 200", ini, fin).map(f => this.salida(f));
      const catas = this.filas("SELECT c.t, c.nota, c.ficha, l.num AS n, l.datos FROM catas c JOIN lotes l ON l.id = c.lote WHERE c.t >= ? AND c.t < ? AND l.borrado IS NULL ORDER BY c.t LIMIT 500", ini, fin)
        .map(c => ({ t: c.t, nota: c.nota || (JSON.parse(c.ficha || "{}").puntaje ? JSON.parse(c.ficha).puntaje + " pts" : ""), n: c.n, lote: nombreDe(JSON.parse(c.datos)) }));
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
          this.sql.exec("INSERT INTO lotes (id, datos, editado, creado) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET datos = excluded.datos, editado = excluded.editado", id, JSON.stringify(datos), Date.now(), creado);
          this.sql.exec("UPDATE lotes SET num = (SELECT coalesce(max(num), 0) + 1 FROM lotes WHERE borrado IS NULL) WHERE id = ? AND num IS NULL", id);
          this.indexar(this.uno(id).n, datos);
          this.anotar(quien, previo ? "editó" : "creó", nombreDe(datos), cambios);
        });
      }
      return json(this.salida(this.uno(id)));
    }

    if (["catar", "catas", "quitarCata", "puntuar"].includes(p.accion)) {
      const f = this.uno(p.id);
      if (!f || f.borrado) return json({ error: "Ese lote ya no existe." }, 404);
      const lote = nombreDe(JSON.parse(f.datos));
      if (p.accion === "catar") {
        const nota = String(p.nota || "").slice(0, 300);
        const ficha = fichaDe(p.ficha);
        this.sql.exec("INSERT INTO catas (lote, t, quien, nota, ficha) VALUES (?, ?, ?, ?, ?)", f.id, Date.now(), quien, nota, JSON.stringify(ficha));
        this.anotar(quien, "registró una cata de", lote + (nota ? " (" + nota + ")" : ""));
      }
      if (p.accion === "puntuar") {
        const ficha = fichaDe(p.ficha);
        if (p.i) this.sql.exec("UPDATE catas SET ficha = ? WHERE i = ? AND lote = ?", JSON.stringify(ficha), Number(p.i) || 0, f.id);
        else this.sql.exec("INSERT INTO cata1 (lote, ficha) VALUES (?, ?) ON CONFLICT(lote) DO UPDATE SET ficha = excluded.ficha", f.id, JSON.stringify(ficha));
        this.anotar(quien, "anotó la cata de", lote + (ficha.puntaje ? " (" + ficha.puntaje + " pts)" : ""));
      }
      if (p.accion === "quitarCata" && this.filas("SELECT i FROM catas WHERE i = ? AND lote = ?", Number(p.i) || 0, f.id).length) {
        this.sql.exec("DELETE FROM catas WHERE i = ?", Number(p.i));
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
      return json({ lotes: filas.map(f => this.salida(f)).sort((a, b) => a.n - b.n) });
    }

    if (p.accion === "resumen") {
      const fincas = {};
      for (const f of this.filas("SELECT datos FROM lotes WHERE borrado IS NULL")) {
        const d = JSON.parse(f.datos), k = String(d.finca || this.fincaDe(d.nombre) || "SIN FINCA").trim().toUpperCase();
        const r = fincas[k] ||= { finca: k, lotes: 0, lb: 0, oroLb: 0 }, c = cuentas(d);
        r.lotes++; r.lb += c.lb; r.oroLb += c.oroLb;
      }
      return json({ fincas: Object.values(fincas).sort((a, b) => b.lotes - a.lotes) });
    }

    if (["todo", "papelera", "recuperar"].includes(p.accion)) {
      if (rol !== "admin") return json({ error: "Solo el administrador puede hacer esto." }, 403);
      const desde = Math.max(0, Math.floor(Number(p.desde) || 0));
      if (p.accion === "todo") {
        const filas = this.filas("SELECT * FROM lotes WHERE borrado IS NULL ORDER BY num LIMIT 501 OFFSET ?", desde);
        return json({ lotes: filas.slice(0, 500).map(f => this.salida(f)), hayMas: filas.length > 500 });
      }
      if (p.accion === "recuperar") {
        const f = this.uno(p.id);
        if (f?.borrado) this.ctx.storage.transactionSync(() => {
          // Si su número ya lo tiene otro lote, toma el siguiente libre.
          const ocupado = this.filas("SELECT n FROM lotes WHERE borrado IS NULL AND num = ?", f.num).length;
          this.sql.exec("UPDATE lotes SET borrado = NULL WHERE id = ?", f.id);
          if (ocupado) this.sql.exec("UPDATE lotes SET num = (SELECT max(num) + 1 FROM lotes WHERE borrado IS NULL) WHERE id = ?", f.id);
          this.indexar(f.n, JSON.parse(f.datos));
          this.anotar(quien, "recuperó", nombreDe(JSON.parse(f.datos)));
        });
      }
      const filas = this.filas("SELECT * FROM lotes WHERE borrado IS NOT NULL ORDER BY borrado DESC LIMIT 101 OFFSET ?", p.accion === "papelera" ? desde : 0);
      return json({ lotes: filas.slice(0, 100).map(f => ({ id: f.id, n: f.num || f.n, borrado: f.borrado, datos: JSON.parse(f.datos) })), hayMas: filas.length > 100 });
    }

    if (p.accion === "exportar") {
      const filas = (Array.isArray(p.ids) ? p.ids.slice(0, 200) : []).map(id => this.uno(id)).filter(Boolean);
      if (filas.length) this.anotar(quien, "exportó " + String(p.tipo || "PDF").slice(0, 60), filas.map(f => nombreDe(JSON.parse(f.datos))).join(", "));
      return json({ ok: true });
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
