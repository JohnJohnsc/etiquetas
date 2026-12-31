// Lee el Excel de Cropster aparte de la app (en un Web Worker): el archivo no puede tocar la página.
importScripts("xlsx.js");
onmessage = e => {
  try {
    const libro = XLSX.read(new Uint8Array(e.data), { type: "array" });
    const hoja = libro.SheetNames.find(n => /por evaluador|per (evaluator|cupper)|by (evaluator|cupper)/i.test(n));
    if (!hoja) return postMessage({ error: "No encuentro la hoja «Por evaluador». Exporta las catas desde Cropster en Excel." });
    postMessage({ filas: XLSX.utils.sheet_to_json(libro.Sheets[hoja], { defval: "" }).slice(0, 2000) });
  } catch (x) { postMessage({ error: "No pude leer ese archivo. Debe ser el Excel de Cropster." }); }
};
