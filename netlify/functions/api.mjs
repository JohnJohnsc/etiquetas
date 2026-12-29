import { getStore } from "@netlify/blobs";
import { atender } from "../../shared/api.mjs";

export default req => atender(req, getStore({ name: "etiquetas", consistency: "strong" }), process.env.CLAVE_ADMIN);

export const config = { path: "/api" };
