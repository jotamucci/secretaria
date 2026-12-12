// Pedidos de consulta feitos pela assistente: só viram consulta quando o advogado aprova no painel.
// Enquanto isso o horário NÃO fica reservado; na aprovação ele é conferido de novo.
// Recusa ou falta de resposta no prazo: o cliente recebe a mensagem configurada no escritório.

import type { Banco, LinhaPedido } from "./db.js";
import { formatarDataHora, formatarHora } from "./horarios.js";
import type { Agenda, Contato, Escritorio, Intervalo } from "./tipos.js";

export const MSG_NAO_CONFIRMADO_PADRAO =
  "Olá, {nome}! Infelizmente {advogado} não conseguiu confirmar a consulta de {data}. Agradecemos o contato.";

type Canal = { enviarTexto(para: string, texto: string): Promise<string | undefined | void> };
type BancoPedidos = Pick<Banco, "pedido" | "mudarStatusPedido" | "contato" | "criarAgendamento" | "atualizarLead" | "registrarMensagemSaida" | "pedidosVencidos">;

export interface DepsPedido {
  banco: BancoPedidos;
  canal: Canal;
}
export interface DepsAprovar extends DepsPedido {
  /** Agenda do escritório (Google + banco, ou só banco). */
  agenda: Agenda;
  /** Só as consultas do sistema: usada se o Google não responder na hora de conferir o horário. */
  agendaSistema: Agenda;
}

const primeiroNome = (c: Pick<Contato, "nome">, p: Pick<LinhaPedido, "nome_cliente">) => (c.nome ?? p.nome_cliente).trim().split(/\s+/)[0] || "tudo bem";

/** Texto ao cliente quando o pedido não é confirmado. Aceita {nome}, {data} e {advogado}. */
export function textoNaoConfirmado(e: Pick<Escritorio, "msg_pedido_nao_confirmado" | "advogado_nome" | "fuso_offset">, nome: string, inicio: Date) {
  const modelo = e.msg_pedido_nao_confirmado?.trim() || MSG_NAO_CONFIRMADO_PADRAO;
  return modelo
    .replaceAll("{nome}", nome)
    .replaceAll("{data}", formatarDataHora(inicio, e.fuso_offset))
    .replaceAll("{advogado}", e.advogado_nome);
}

export function textoConfirmacao(e: Pick<Escritorio, "advogado_nome" | "fuso_offset" | "endereco">, nome: string, p: Pick<LinhaPedido, "inicio" | "modalidade">) {
  const onde = p.modalidade === "presencial" ? `presencial, no endereço ${e.endereco ?? "do escritório"}` : "online (o link da videochamada será enviado pelo escritório)";
  return `Olá, ${nome}! Sua consulta com ${e.advogado_nome} está confirmada: ${formatarDataHora(p.inicio, e.fuso_offset)}, ${onde}. Se precisar remarcar, é só me avisar por aqui.`;
}

/** Notificação ao advogado no momento do pedido. */
export function avisoPedido(p: {
  nome: string; waId: string; inicio: Date; modalidade: "presencial" | "online"; area: string | null; resumo: string | null;
  expiraEm: Date; fuso: string; agora: Date;
}) {
  const resumo = p.resumo ? ` Caso: ${p.resumo.length > 120 ? p.resumo.slice(0, 117) + "..." : p.resumo}` : "";
  return {
    titulo: `Aprovar consulta: ${p.nome}`,
    corpo: `${formatarDataHora(p.inicio, p.fuso)} · ${p.modalidade === "online" ? "Online" : "Presencial"}${p.area ? ` · ${p.area}` : ""}. Responda até ${formatarDataHora(p.expiraEm, p.fuso)}.${resumo}`,
    validadeSeg: Math.max(60, (p.expiraEm.getTime() - p.agora.getTime()) / 1000),
  };
}

const ROTULO: Record<string, string> = { aprovado: "aprovado", recusado: "recusado", expirado: "expirado (passou do prazo)", cancelado: "cancelado pelo cliente" };
const sobrepoe = (a: Intervalo, b: Intervalo) => a.inicio < b.fim && b.inicio < a.fim;

async function enviarAoCliente(deps: DepsPedido, contato: Contato, texto: string) {
  const id = await deps.canal.enviarTexto(contato.wa_id, texto);
  await deps.banco.registrarMensagemSaida(contato.id, "bot", texto, id || undefined);
}

/** Aprova: confere o horário, cria a consulta (Google + lembretes) e confirma ao cliente. Lança Error com mensagem para o painel. */
export async function aprovarPedido(deps: DepsAprovar, e: Escritorio, pedidoId: number, agora = new Date()) {
  const p = await deps.banco.pedido(pedidoId);
  if (!p || p.escritorio_id !== e.id) throw new Error("Pedido não encontrado.");
  if (p.status !== "pendente") throw new Error(`Esse pedido já foi ${ROTULO[p.status] ?? p.status}.`);
  if (new Date(p.inicio) <= agora) throw new Error("O horário desse pedido já passou. Recuse-o e combine outro com o cliente.");

  const avisos: string[] = [];
  const intervalo = { inicio: new Date(p.inicio), fim: new Date(p.fim) };
  let ocupados: Intervalo[];
  try {
    ocupados = await deps.agenda.ocupados(intervalo.inicio, intervalo.fim);
  } catch (err) {
    ocupados = await deps.agendaSistema.ocupados(intervalo.inicio, intervalo.fim);
    avisos.push(`não consegui conferir o Google Agenda (${(err as Error).message.slice(0, 120)})`);
  }
  const choque = ocupados.find((o) => sobrepoe(intervalo, { inicio: new Date(o.inicio), fim: new Date(o.fim) }));
  if (choque)
    throw new Error(
      `Esse horário foi ocupado depois do pedido (compromisso das ${formatarHora(new Date(choque.inicio), e.fuso_offset)} às ${formatarHora(new Date(choque.fim), e.fuso_offset)}). ` +
        "Recuse o pedido ou combine outro horário com o cliente.",
    );

  // Reserva a decisão: dois cliques (ou dois aparelhos) não criam duas consultas.
  if (!(await deps.banco.mudarStatusPedido(p.id, "pendente", "aprovado"))) throw new Error("Esse pedido acabou de ser decidido.");

  const contato = await deps.banco.contato(p.contato_id);
  let eventoId: string | null = null;
  let ag;
  try {
    try {
      eventoId = await deps.agenda.criarEvento({
        inicio: intervalo.inicio,
        fim: intervalo.fim,
        titulo: `Consulta (${p.modalidade}) - ${p.nome_cliente}`,
        descricao: `WhatsApp: +${contato.wa_id}\nÁrea: ${contato.area_direito ?? "-"}\nResumo: ${contato.resumo_caso ?? "-"}\n(pedida pela assistente virtual, aprovada no painel)`,
      });
    } catch (err) {
      avisos.push(`não consegui colocá-la no Google Agenda (${(err as Error).message.slice(0, 120)}); anote na sua agenda`);
    }
    ag = await deps.banco.criarAgendamento({
      escritorioId: e.id, contatoId: contato.id, inicio: intervalo.inicio, fim: intervalo.fim, modalidade: p.modalidade, googleEventId: eventoId,
    });
  } catch (err) {
    if (eventoId) await deps.agenda.removerEvento(eventoId).catch(() => {});
    await deps.banco.mudarStatusPedido(p.id, "aprovado", "pendente");
    throw err;
  }
  await deps.banco.mudarStatusPedido(p.id, "aprovado", "aprovado", ag.id);
  await deps.banco.atualizarLead(contato.id, { nome: contato.nome ?? p.nome_cliente, status: "agendado" });
  try {
    await enviarAoCliente(deps, contato, textoConfirmacao(e, primeiroNome(contato, p), p));
  } catch (err) {
    avisos.push(`não consegui avisar o cliente pelo WhatsApp (${(err as Error).message.slice(0, 120)}); avise-o você`);
  }
  return { agendamentoId: ag.id, resumo: `Consulta de ${p.nome_cliente} confirmada para ${formatarDataHora(intervalo.inicio, e.fuso_offset)}.`, avisos };
}

/**
 * Recusa (advogado) ou expira (prazo): fecha o pedido e manda a mensagem do escritório ao cliente.
 * Retorna null se o pedido já não estava em aberto.
 */
export async function encerrarPedido(deps: DepsPedido, e: Escritorio, pedidoId: number, motivo: "recusado" | "expirado") {
  const p = await deps.banco.mudarStatusPedido(pedidoId, "pendente", motivo);
  if (!p) return null;
  const contato = await deps.banco.contato(p.contato_id);
  // Recusado pelo advogado: o contato sai do funil (a assistente não volta a oferecer horários).
  if (motivo === "recusado") await deps.banco.atualizarLead(contato.id, { status: "perdido" });
  let aviso: string | null = null;
  // Expirou enquanto o advogado já conversa pessoalmente com o cliente: a mensagem automática atrapalharia.
  if (motivo === "expirado" && contato.bot_pausado) return { pedido: p, aviso };
  try {
    await enviarAoCliente(deps, contato, textoNaoConfirmado(e, primeiroNome(contato, p), new Date(p.inicio)));
  } catch (err) {
    aviso = `não consegui avisar o cliente pelo WhatsApp (${(err as Error).message.slice(0, 120)})`;
  }
  return { pedido: p, aviso };
}

/** Expira os pedidos cujo prazo passou. Chamado junto com os follow-ups. */
export async function expirarPedidos(
  deps: { banco: BancoPedidos & Pick<Banco, "escritorioPorId">; canalPara: (e: Escritorio) => Canal },
) {
  for (const id of await deps.banco.pedidosVencidos()) {
    try {
      const p = await deps.banco.pedido(id);
      if (!p) continue;
      const e = await deps.banco.escritorioPorId(p.escritorio_id);
      const r = await encerrarPedido({ banco: deps.banco, canal: deps.canalPara(e) }, e, id, "expirado");
      if (r?.aviso) console.error(`[pedido ${id}] ${r.aviso}`);
    } catch (err) {
      console.error(`[pedido ${id}] falha ao expirar:`, err);
    }
  }
}
