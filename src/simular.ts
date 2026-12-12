// Simulador: converse com a assistente pelo terminal, sem WhatsApp e sem banco.
// Uso: ANTHROPIC_API_KEY=... npm run simular
// Serve para ajustar o tom e testar casos difíceis antes de ligar no WhatsApp.

import Anthropic from "@anthropic-ai/sdk";
import { createInterface } from "node:readline/promises";
import { responder } from "./agente.js";
import { AgendaMemoria } from "./calendario.js";
import { dividirEmMensagens } from "./uazapi.js";
import type { Agendamento, Contato, Escritorio, PedidoConsulta, Repositorio } from "./tipos.js";

const escritorio: Escritorio = {
  id: 1,
  nome: "Souza Advocacia",
  advogado_nome: "Dra. Ana Souza",
  advogado_whatsapp: null,
  uazapi_url: null,
  uazapi_token: null,
  webhook_segredo: null,
  retomar_bot_horas: 12,
  ativo: true,
  areas_atuacao: "direito trabalhista e previdenciário (INSS)",
  endereco: "Av. Paulista, 1000, sala 52, São Paulo",
  atende_online: true,
  duracao_consulta_min: 60,
  antecedencia_min_horas: 2,
  lembrete_advogado_min: 15,
  horarios: { "1": [["09:00", "12:00"], ["14:00", "18:00"]], "2": [["14:00", "18:00"]], "3": [["09:00", "12:00"], ["14:00", "18:00"]], "4": [["14:00", "18:00"]], "5": [["09:00", "12:00"]] },
  fuso_offset: "-03:00",
  google_calendar_id: null,
  instrucoes_extras: null,
};

const contato: Contato = {
  id: 1, escritorio_id: 1, wa_id: "5511999990000", nome: null, status: "novo", area_direito: null,
  resumo_caso: null, urgente: false, opt_out: false, bot_pausado: false, ultima_msg_cliente_em: null,
};

const agendamentos: Agendamento[] = [];
const pedidos: PedidoConsulta[] = [];
const repo: Repositorio = {
  async atualizarLead(_id, dados) {
    Object.assign(contato, Object.fromEntries(Object.entries(dados).filter(([, v]) => v !== undefined)));
    console.log(`   \x1b[2m[ficha] ${JSON.stringify(dados)}\x1b[0m`);
  },
  async agendamentosFuturos() {
    return agendamentos.filter((a) => a.status === "agendado" && a.inicio > new Date());
  },
  async criarAgendamento(a) {
    const ag: Agendamento = { id: agendamentos.length + 1, inicio: a.inicio, fim: a.fim, modalidade: a.modalidade, status: "agendado" };
    agendamentos.push(ag);
    console.log(`   \x1b[2m[agenda] consulta #${ag.id} criada\x1b[0m`);
    return ag;
  },
  async cancelarAgendamento(_c, id) {
    const ag = agendamentos.find((a) => a.id === id && a.status === "agendado");
    if (!ag) return null;
    ag.status = "cancelado";
    console.log(`   \x1b[2m[agenda] consulta #${id} cancelada\x1b[0m`);
    return { googleEventId: null };
  },
  async criarPedido(p) {
    pedidos.forEach((x) => { if (x.status === "pendente") x.status = "cancelado"; });
    const pd: PedidoConsulta = { id: pedidos.length + 1, inicio: p.inicio, fim: p.fim, modalidade: p.modalidade, status: "pendente", expira_em: p.expiraEm };
    pedidos.push(pd);
    console.log(`   \x1b[2m[pedido] #${pd.id} aguardando aprovação até ${p.expiraEm.toISOString()}\x1b[0m`);
    return pd;
  },
  async ultimoPedido() {
    return pedidos.filter((p) => p.status !== "cancelado").at(-1) ?? null;
  },
  async cancelarPedido() {
    const p = pedidos.find((x) => x.status === "pendente");
    if (p) p.status = "cancelado";
    return !!p;
  },
  async pausarBot(_c, motivo) {
    contato.bot_pausado = true;
    console.log(`   \x1b[2m[pausa] ${motivo}\x1b[0m`);
  },
};

const client = new Anthropic();
const agenda = new AgendaMemoria();
const historico: Anthropic.Beta.BetaMessageParam[] = [];
const rl = createInterface({ input: process.stdin, output: process.stdout });

console.log(`Simulando o WhatsApp de ${escritorio.nome}. Digite como se fosse um cliente (Ctrl+C para sair).\n`);
while (true) {
  const entrada = (await rl.question("você> ")).trim();
  if (!entrada) continue;
  if (contato.bot_pausado) {
    console.log("   (conversa transferida para o advogado: a assistente não responde mais)\n");
    continue;
  }
  historico.push({ role: "user", content: entrada });
  const r = await responder({
    client, escritorio, contato, historico, conversaNova: historico.length === 1, agora: new Date(), agenda, repo,
    efeitos: {
      alertarAdvogado: async (t) => console.log(`   \x1b[33m[alerta ao advogado] ${t}\x1b[0m`),
      avisarPedido: async (a) => console.log(`   \x1b[33m[push ao advogado] ${a.titulo}: ${a.corpo}\x1b[0m`),
    },
  });
  if (r.texto) {
    historico.push({ role: "assistant", content: r.texto });
    for (const parte of dividirEmMensagens(r.texto)) console.log(`assistente> ${parte}`);
  }
  console.log();
}
