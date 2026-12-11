// Servidor HTTP: recebe o webhook da Uazapi e dispara os follow-ups.

import Anthropic from "@anthropic-ai/sdk";
import Fastify from "fastify";
import { randomBytes } from "node:crypto";
import { Atendimento } from "./atendimento.js";
import { AgendaBanco, GoogleAgenda } from "./calendario.js";
import { Banco, criarPool } from "./db.js";
import { processarFollowups } from "./followups.js";
import type { Escritorio } from "./tipos.js";
import { extrairMensagem, Uazapi } from "./uazapi.js";

function exigir(nome: string): string {
  const v = process.env[nome];
  if (!v) throw new Error(`Variável de ambiente ${nome} não definida (veja .env.example)`);
  return v;
}

const pool = criarPool(exigir("DATABASE_URL"));
const banco = new Banco(pool);
const anthropic = new Anthropic(); // lê ANTHROPIC_API_KEY
const adminToken = exigir("ADMIN_TOKEN");
const credGoogle = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
// Endereço público deste servidor. No Render, RENDER_EXTERNAL_URL já vem preenchida.
const urlPublica = (process.env.PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL ?? "").replace(/\/+$/, "");

function canalPara(e: Escritorio) {
  if (!e.uazapi_url || !e.uazapi_token) throw new Error(`Escritório ${e.id} sem uazapi_url/uazapi_token`);
  return new Uazapi(e.uazapi_url, e.uazapi_token);
}

const atendimento = new Atendimento({
  banco,
  anthropic,
  canalPara,
  agendaPara: (e) =>
    e.google_calendar_id && credGoogle ? new GoogleAgenda(credGoogle, e.google_calendar_id) : new AgendaBanco(pool, e.id),
});

const app = Fastify({ logger: { level: "info" }, bodyLimit: 5 * 1024 * 1024 });

const tokenValido = (req: { query: unknown; headers: Record<string, unknown> }) => {
  const recebido = (req.query as Record<string, string>).token ?? String(req.headers.authorization ?? "").replace(/^Bearer /, "");
  return recebido === adminToken;
};

app.get("/saude", async () => ({ ok: true }));

// Webhook da Uazapi. Cada escritório tem uma URL com um segredo próprio:
// ela identifica o escritório e impede que terceiros enviem mensagens falsas.
app.post("/webhook/uazapi/:segredo", async (req, reply) => {
  const { segredo } = req.params as { segredo: string };
  const escritorio = segredo.length >= 24 ? await banco.escritorioPorSegredo(segredo) : null;
  if (!escritorio) return reply.code(404).send();
  reply.code(200).send(); // responde na hora; processa em seguida
  const msg = extrairMensagem(req.body);
  if (msg) atendimento.receber(escritorio, msg).catch((err) => app.log.error(err, "falha ao receber mensagem"));
});

// Liga a instância da Uazapi deste escritório ao webhook deste servidor.
// Pode ser aberta no navegador: /admin/escritorios/1/conectar?token=SEU_ADMIN_TOKEN
app.get("/admin/escritorios/:id/conectar", async (req, reply) => {
  if (!tokenValido(req)) return reply.code(401).send();
  if (!urlPublica) return reply.code(500).send({ erro: "Defina PUBLIC_URL com o endereço público deste servidor" });
  const id = Number((req.params as { id: string }).id);
  let e = await banco.escritorioPorId(id);
  if (!e) return reply.code(404).send({ erro: "escritório não encontrado" });
  if (!e.webhook_segredo) {
    await pool.query("UPDATE escritorios SET webhook_segredo = $2 WHERE id = $1", [id, randomBytes(24).toString("hex")]);
    e = await banco.escritorioPorId(id);
  }
  try {
    await canalPara(e).configurarWebhook(`${urlPublica}/webhook/uazapi/${e.webhook_segredo}`);
  } catch (err) {
    return reply.code(502).send({ erro: err instanceof Error ? err.message : String(err) });
  }
  return { ok: true, mensagem: `Webhook configurado para o escritório ${e.nome}. Mande uma mensagem de teste para o número.` };
});

// Retomar a assistente numa conversa pausada.
app.get("/admin/contatos/:id/retomar", async (req, reply) => {
  if (!tokenValido(req)) return reply.code(401).send();
  await banco.retomarBot(Number((req.params as { id: string }).id));
  return { ok: true };
});

let rodandoFollowups = false;
async function rodarFollowups() {
  if (rodandoFollowups) return;
  rodandoFollowups = true;
  try {
    await processarFollowups({ banco, canalPara });
  } catch (err) {
    app.log.error(err, "erro nos follow-ups");
  } finally {
    rodandoFollowups = false;
  }
}

// Roda periodicamente enquanto o servidor estiver acordado.
// FOLLOWUP_INTERVALO_SEG=0 desliga (no plano grátis do Neon, consultar o banco a cada
// minuto impede que ele hiberne e estoura a cota mensal; use só o agendador externo).
const intervaloSeg = Number(process.env.FOLLOWUP_INTERVALO_SEG ?? 60);
if (intervaloSeg > 0) setInterval(rodarFollowups, intervaloSeg * 1000);

// Em hospedagem gratuita o servidor "dorme" sem tráfego. Um agendador externo
// (ex.: cron-job.org) chama esta rota a cada 10 min: acorda o servidor e dispara
// os follow-ups. O banco só é consultado no máximo a cada FOLLOWUP_ROTA_INTERVALO_SEG.
const intervaloRotaSeg = Number(process.env.FOLLOWUP_ROTA_INTERVALO_SEG ?? 1500); // 25 min
let ultimaRotaFollowups = 0;
app.get("/tarefas/followups", async (req, reply) => {
  if (!tokenValido(req)) return reply.code(401).send();
  const agora = Date.now();
  if (agora - ultimaRotaFollowups < intervaloRotaSeg * 1000) return { ok: true, followups: "aguardando" };
  ultimaRotaFollowups = agora;
  await rodarFollowups();
  return { ok: true, followups: "executados" };
});

await app.listen({ port: Number(process.env.PORT ?? 3000), host: "0.0.0.0" });
