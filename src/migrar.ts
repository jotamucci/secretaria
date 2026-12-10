// Aplica db/schema.sql no banco (idempotente). Roda antes do servidor subir,
// para não depender do psql no servidor de hospedagem.

import { readFile } from "node:fs/promises";
import pg from "pg";
import { validarDatabaseUrl } from "./db.js";

const url = validarDatabaseUrl(process.env.DATABASE_URL);
const sql = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
const cliente = new pg.Client({ connectionString: url });
await cliente.connect();
try {
  await cliente.query(sql);
  console.log("[migrar] esquema aplicado");
} finally {
  await cliente.end();
}
