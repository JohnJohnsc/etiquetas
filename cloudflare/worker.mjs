import { DurableObject } from "cloudflare:workers";
import { atender } from "../shared/api.mjs";

export class Almacen extends DurableObject {
  fetch(req) {
    const s = this.ctx.storage;
    const db = {
      get: async k => (await s.get(k)) ?? null,
      setJSON: (k, v) => s.put(k, v),
      list: async ({ prefix }) => ({ blobs: [...(await s.list({ prefix })).keys()].map(key => ({ key })) })
    };
    return atender(req, db, this.env.CLAVE_ADMIN);
  }
}

export default {
  fetch(req, env) {
    if (new URL(req.url).pathname === "/api") return env.DB.get(env.DB.idFromName("etiquetas")).fetch(req);
    return env.ASSETS.fetch(req);
  }
};
