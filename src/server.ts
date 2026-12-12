// Servidor HTTP: recebe o webhook da Uazapi e dispara os follow-ups.

import Anthropic from "@anthropic-ai/sdk";
import Fastify from "fastify";
import { Atendimento } from "./atendimento.js";
import { AgendaBanco, AgendaCombinada, GoogleAgenda, lerCredencialGoogle } from "./calendario.js";
import { Banco, criarPool } from "./db.js";
import { deveRodarFollowups, processarFollowups } from "./followups.js";
import { expirarPedidos } from "./pedidos.js";
import { Push } from "./push.js";
import type { Escritorio } from "./tipos.js";
import { registrarPainel } from "./painel/rotas.js";
import { extrairMensagem, Uazapi } from "./uazapi.js";

function exigir(nome: string): string {
  const v = process.env[nome];
  if (!v) throw new Error(`Variável de ambiente ${nome} não definida (veja .env.example)`);
  return v;
}

const pool = criarPool(exigir("DATABASE_URL"));
// O que vence primeiro (em memória): lembrete ao advogado ou prazo de um pedido de consulta.
// Permite à rota do agendador rodar fora do intervalo normal só quando há algo vencido, sem consultar o banco à toa.
let proximoUrgente: number | null = null;
const aoProgramar = (quando: Date) => {
  const t = new Date(quando).getTime();
  if (proximoUrgente == null || t < proximoUrgente) proximoUrgente = t;
};
const banco = new Banco(pool, { aoProgramarLembreteAdvogado: aoProgramar, aoCriarPedido: aoProgramar });
// Lê ANTHROPIC_API_KEY. Chaves que não pertencem a um workspace exigem o ID do workspace no cabeçalho.
const workspaceId = process.env.ANTHROPIC_WORKSPACE_ID?.trim();
const anthropic = new Anthropic(workspaceId ? { defaultHeaders: { "anthropic-workspace-id": workspaceId } } : {});
const adminToken = exigir("ADMIN_TOKEN");
const google = lerCredencialGoogle(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
if (google && "erro" in google) console.error(`[google] GOOGLE_SERVICE_ACCOUNT_JSON inválida: ${google.erro}`);
const credGoogle = google && "credencial" in google ? google.credencial : null;
// Endereço público deste servidor. No Render, RENDER_EXTERNAL_URL já vem preenchida.
const urlPublica = (process.env.PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL ?? "").replace(/\/+$/, "");

// Push exige um endereço https (é o "subject" VAPID e a origem do painel instalado).
const push = urlPublica.startsWith("https://") ? new Push(pool, urlPublica) : null;

function canalPara(e: Escritorio) {
  if (!e.uazapi_url || !e.uazapi_token) throw new Error(`Escritório ${e.id} sem uazapi_url/uazapi_token`);
  return new Uazapi(e.uazapi_url, e.uazapi_token);
}

function agendaPara(e: Escritorio) {
  const banco = new AgendaBanco(pool, e.id);
  return e.google_calendar_id && credGoogle ? new AgendaCombinada(new GoogleAgenda(credGoogle, e.google_calendar_id), banco) : banco;
}

const atendimento = new Atendimento({
  banco,
  anthropic,
  canalPara,
  agendaPara,
  push,
  urlPublica,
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

let rodandoFollowups = false;
async function rodarFollowups() {
  if (rodandoFollowups) return;
  rodandoFollowups = true;
  try {
    await expirarPedidos({ banco, canalPara });
    await processarFollowups({ banco, canalPara, push, urlPublica });
    proximoUrgente = (await banco.proximoPrazoUrgente())?.getTime() ?? null;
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
let ultimaChamadaAgendador: number | null = null;
app.get("/tarefas/followups", async (req, reply) => {
  if (!tokenValido(req)) return reply.code(401).send();
  const agora = Date.now();
  ultimaChamadaAgendador = agora;
  if (!deveRodarFollowups(agora, ultimaRotaFollowups, intervaloRotaSeg * 1000, proximoUrgente))
    return { ok: true, followups: "aguardando" };
  ultimaRotaFollowups = agora;
  await rodarFollowups();
  return { ok: true, followups: "executados" };
});

registrarPainel(app, {
  pool, banco, anthropic, adminToken, urlPublica, canalPara, agendaPara,
  eventosGoogle: (e, de, ate) => (e.google_calendar_id && credGoogle ? new GoogleAgenda(credGoogle, e.google_calendar_id).eventos(de, ate) : null),
  ultimaChamadaAgendador: () => ultimaChamadaAgendador,
  push,
  google: {
    email: google && "email" in google ? google.email : null,
    erro: google && "erro" in google ? google.erro : null,
    testar: async (calendarId) => {
      if (!credGoogle) throw new Error("sem credencial");
      const agora = new Date();
      await new GoogleAgenda(credGoogle, calendarId).ocupados(agora, new Date(agora.getTime() + 86_400_000));
    },
  },
});

await app.listen({ port: Number(process.env.PORT ?? 3000), host: "0.0.0.0" });
