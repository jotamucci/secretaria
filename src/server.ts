// Servidor HTTP: recebe o webhook do WhatsApp e dispara os follow-ups.

import Anthropic from "@anthropic-ai/sdk";
import Fastify from "fastify";
import { Atendimento } from "./atendimento.js";
import { AgendaBanco, GoogleAgenda } from "./calendario.js";
import { Banco, criarPool } from "./db.js";
import { processarFollowups } from "./followups.js";
import { assinaturaValida, extrairMensagens, WhatsApp } from "./whatsapp.js";

function exigir(nome: string): string {
  const v = process.env[nome];
  if (!v) throw new Error(`Variável de ambiente ${nome} não definida (veja .env.example)`);
  return v;
}

const pool = criarPool(exigir("DATABASE_URL"));
const banco = new Banco(pool);
const whatsapp = new WhatsApp(exigir("WHATSAPP_TOKEN"), process.env.WHATSAPP_API_VERSION ?? "v23.0");
const anthropic = new Anthropic(); // lê ANTHROPIC_API_KEY
const appSecret = exigir("WHATSAPP_APP_SECRET");
const verifyToken = exigir("WHATSAPP_VERIFY_TOKEN");
const credGoogle = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;

const atendimento = new Atendimento({
  banco,
  whatsapp,
  anthropic,
  agendaPara: (e) =>
    e.google_calendar_id && credGoogle ? new GoogleAgenda(credGoogle, e.google_calendar_id) : new AgendaBanco(pool, e.id),
});

const app = Fastify({ logger: { level: "info" } });

// Precisamos do corpo bruto para validar a assinatura da Meta.
app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

app.get("/saude", async () => ({ ok: true }));

// Verificação do webhook (feita uma vez, ao configurar na Meta).
app.get("/webhook", async (req, reply) => {
  const q = req.query as Record<string, string>;
  if (q["hub.mode"] === "subscribe" && q["hub.verify_token"] === verifyToken) return reply.send(q["hub.challenge"]);
  return reply.code(403).send();
});

app.post("/webhook", async (req, reply) => {
  const bruto = req.body as Buffer;
  if (!assinaturaValida(bruto, req.headers["x-hub-signature-256"] as string | undefined, appSecret)) {
    return reply.code(401).send();
  }
  // Responde 200 na hora (a Meta reenvia se demorar) e processa em seguida.
  reply.code(200).send();
  let payload: unknown;
  try {
    payload = JSON.parse(bruto.toString("utf8"));
  } catch {
    return;
  }
  for (const msg of extrairMensagens(payload)) {
    atendimento.receber(msg).catch((err) => app.log.error(err, "falha ao receber mensagem"));
  }
});

// Retomar a assistente numa conversa que o advogado assumiu.
// (Provisório até existir o painel; protegido por ADMIN_TOKEN.)
app.post("/admin/contatos/:id/retomar", async (req, reply) => {
  const token = process.env.ADMIN_TOKEN;
  if (!token || req.headers.authorization !== `Bearer ${token}`) return reply.code(401).send();
  await banco.retomarBot(Number((req.params as { id: string }).id));
  return { ok: true };
});

let rodandoFollowups = false;
async function rodarFollowups() {
  if (rodandoFollowups) return;
  rodandoFollowups = true;
  try {
    await processarFollowups({ banco, whatsapp });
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
// (ex.: cron-job.org) chama esta rota a cada 5-10 min: acorda o servidor e
// dispara os follow-ups. Protegida por ADMIN_TOKEN (?token=... ou cabeçalho Bearer).
const intervaloRotaSeg = Number(process.env.FOLLOWUP_ROTA_INTERVALO_SEG ?? 1500); // 25 min
let ultimaRotaFollowups = 0;
app.get("/tarefas/followups", async (req, reply) => {
  const token = process.env.ADMIN_TOKEN;
  const recebido = (req.query as Record<string, string>).token ?? req.headers.authorization?.replace(/^Bearer /, "");
  if (!token || recebido !== token) return reply.code(401).send();
  // A rota pode ser chamada com frequência só para manter o servidor acordado; o banco
  // só é consultado de tempos em tempos, para o Neon grátis poder hibernar entre uma vez e outra.
  const agora = Date.now();
  if (agora - ultimaRotaFollowups < intervaloRotaSeg * 1000) return { ok: true, followups: "aguardando" };
  ultimaRotaFollowups = agora;
  await rodarFollowups();
  return { ok: true, followups: "executados" };
});

await app.listen({ port: Number(process.env.PORT ?? 3000), host: "0.0.0.0" });
