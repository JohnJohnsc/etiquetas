import { getStore } from "@netlify/blobs";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

const CAMPOS = ["pp","pg","nombre","variedad","proceso","ingreso","cata","tipo","muestra","pilado","hum1","temp1","malla","mano","densi","base","hum2","temp2","aw","gl","kghl","oro","secado","brix","lote","fir","preparado","silo","tueste"];
const json = (cuerpo, status = 200) => new Response(JSON.stringify(cuerpo), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const igual = (a, b) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
const nombreDe = c => String(c.datos.nombre || c.datos.variedad || "sin nombre") + (c.datos.pp ? " (PP " + c.datos.pp + ")" : "");

export default async req => {
  if (req.method !== "POST") return json({ error: "Método no permitido" }, 405);
  const admin = process.env.CLAVE_ADMIN, equipo = process.env.CLAVE_EQUIPO;
  if (!admin || !equipo) return json({ error: "Faltan las claves CLAVE_ADMIN y CLAVE_EQUIPO en Netlify." }, 503);

  let p;
  try { p = await req.json(); } catch { return json({ error: "Datos no válidos" }, 400); }
  const clave = String(p.clave || "");
  const rol = igual(clave, admin) ? "admin" : igual(clave, equipo) ? "equipo" : null;
  if (!rol) { await new Promise(r => setTimeout(r, 1000)); return json({ error: "Clave incorrecta" }, 401); }
  const quien = String(p.nombre || "").trim().slice(0, 40);
  if (!quien) return json({ error: "Falta tu nombre" }, 400);

  const db = getStore({ name: "etiquetas", consistency: "strong" });
  const todos = async () => {
    const { blobs } = await db.list({ prefix: "cafe/" });
    const lista = (await Promise.all(blobs.map(b => db.get(b.key, { type: "json" })))).filter(Boolean);
    lista.sort((a, b) => a.creado - b.creado || a.id.localeCompare(b.id));
    lista.forEach((c, i) => (c.n = i + 1));
    return lista;
  };
  const anotar = (accion, cafe, cambios) => {
    const t = Date.now();
    return db.setJSON("log/" + t + "-" + randomUUID(), { t, quien, rol, accion, cafe, cambios });
  };
  const leer = async id => (/^[a-z0-9-]{8,40}$/i.test(String(id)) ? db.get("cafe/" + id, { type: "json" }) : null);

  if (p.accion === "lista") {
    return json({ rol, cafes: (await todos()).filter(c => !c.borrado).map(c => ({ id: c.id, n: c.n, datos: c.datos })) });
  }

  if (p.accion === "guardar") {
    if (!/^[a-z0-9-]{8,40}$/i.test(String(p.id))) return json({ error: "Café no válido" }, 400);
    const previo = await leer(p.id);
    if (previo?.borrado) return json({ error: "Ese café fue eliminado por otra persona." }, 409);
    const cafe = previo || { id: p.id, creado: Date.now(), datos: {} };
    const cambios = [];
    for (const k of CAMPOS) {
      if (typeof p.cambios?.[k] !== "string") continue;
      const antes = cafe.datos[k] || "", despues = p.cambios[k].slice(0, 200);
      if (antes !== despues) { cafe.datos[k] = despues; cambios.push([k, antes, despues]); }
    }
    if (cambios.length || !previo) {
      await db.setJSON("cafe/" + cafe.id, cafe);
      await anotar(previo ? "editó" : "creó", nombreDe(cafe), cambios);
    }
    return json({ n: (await todos()).find(c => c.id === cafe.id)?.n, datos: cafe.datos });
  }

  if (p.accion === "borrar") {
    const cafe = await leer(p.id);
    if (cafe && !cafe.borrado) {
      cafe.borrado = Date.now();
      await db.setJSON("cafe/" + cafe.id, cafe);
      await anotar("eliminó", nombreDe(cafe), []);
    }
    return json({ ok: true });
  }

  if (p.accion === "exportar") {
    const cafes = (await Promise.all((Array.isArray(p.ids) ? p.ids.slice(0, 200) : []).map(leer))).filter(Boolean);
    if (cafes.length) await anotar("exportó " + String(p.tipo || "PDF").slice(0, 60), cafes.map(nombreDe).join(", "), []);
    return json({ ok: true });
  }

  if (p.accion === "historial") {
    if (rol !== "admin") return json({ error: "Solo el administrador puede ver el registro." }, 403);
    const { blobs } = await db.list({ prefix: "log/" });
    const claves = blobs.map(b => b.key).sort().reverse().slice(0, 300);
    return json({ total: blobs.length, movimientos: await Promise.all(claves.map(k => db.get(k, { type: "json" }))) });
  }

  return json({ error: "Acción desconocida" }, 400);
};

export const config = { path: "/api" };
