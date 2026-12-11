// Cliente e consulta criados à mão no painel (sem passar pelo WhatsApp).
// Mesmas garantias das consultas da assistente: sem choque de horário, evento no Google Agenda,
// lembrete ao cliente, mensagem pós-consulta e lembrete ao advogado.

import type { Banco } from "./db.js";
import { formatarDataHora, formatarHora, instanteDeDataHora } from "./horarios.js";
import type { Agenda, Escritorio, Intervalo } from "./tipos.js";

/** Telefone digitado -> formato do WhatsApp (só dígitos, com DDI). Aceita "(11) 98888-7777", "+55 11 ...". */
export function normalizarTelefone(texto: string | undefined): string | null {
  let n = (texto ?? "").replace(/\D/g, "").replace(/^0+/, "");
  if (n.length === 10 || n.length === 11) n = "55" + n; // DDD + número, sem o 55
  return n.length >= 12 && n.length <= 15 ? n : null;
}

export interface DadosContatoManual {
  escritorioId: number;
  contatoId: number | null; // contato já existente; null = criar pelo telefone
  nome: string | null;
  telefone: string | null;
  area_direito: string | null;
  resumo_caso: string | null;
}

export interface DadosConsultaManual extends DadosContatoManual {
  inicio: Date;
  fim: Date;
  modalidade: "presencial" | "online";
  /** O advogado já colocou esse compromisso no Google Agenda: não cria outro evento lá. */
  jaNoGoogle: boolean;
  /** Envia ao cliente, pelo WhatsApp, o lembrete da consulta e a mensagem pós-consulta. */
  avisarCliente: boolean;
}

const texto = (v: string | undefined) => (v ?? "").trim() || null;

/** Lê o formulário do painel. Lança Error com mensagem para mostrar ao usuário. */
export function lerFormularioContato(f: Record<string, string>): DadosContatoManual {
  const escritorioId = Number(f.escritorio_id);
  if (!Number.isInteger(escritorioId) || escritorioId <= 0) throw new Error("Escolha o escritório.");
  const contatoId = f.contato_id && f.contato_id !== "novo" ? Number(f.contato_id) : null;
  if (contatoId !== null && (!Number.isInteger(contatoId) || contatoId <= 0)) throw new Error("Cliente inválido.");
  const nome = texto(f.nome);
  let telefone: string | null = null;
  if (contatoId === null) {
    if (!nome) throw new Error("Informe o nome do cliente.");
    telefone = normalizarTelefone(f.telefone);
    if (!telefone) throw new Error("Telefone inválido. Use DDD + número, ex.: (11) 98888-7777.");
  }
  return { escritorioId, contatoId, nome, telefone, area_direito: texto(f.area_direito), resumo_caso: texto(f.resumo_caso) };
}

export function lerFormularioConsulta(f: Record<string, string>, escritorio: Pick<Escritorio, "fuso_offset" | "duracao_consulta_min">, agora = new Date()): DadosConsultaManual {
  const contato = lerFormularioContato(f);
  const inicio = instanteDeDataHora(f.data, f.hora, escritorio.fuso_offset);
  if (inicio.getTime() <= agora.getTime()) throw new Error("Escolha um horário no futuro.");
  const duracao = f.duracao ? Number(f.duracao) : escritorio.duracao_consulta_min;
  if (!Number.isInteger(duracao) || duracao < 5 || duracao > 600) throw new Error("Duração inválida (de 5 a 600 minutos).");
  if (f.modalidade !== "presencial" && f.modalidade !== "online") throw new Error("Escolha presencial ou online.");
  return {
    ...contato,
    inicio,
    fim: new Date(inicio.getTime() + duracao * 60_000),
    modalidade: f.modalidade,
    jaNoGoogle: f.ja_no_google === "on",
    avisarCliente: f.avisar_cliente === "on",
  };
}

type Deps = {
  banco: Pick<Banco, "obterOuCriarContato" | "contato" | "atualizarLead" | "criarAgendamento" | "cancelarFollowupsAoCliente">;
  /** Agenda do escritório (Google + banco, ou só banco). */
  agenda: Agenda;
  /** Só as consultas do próprio sistema (para conferir choque quando o compromisso já está no Google). */
  agendaSistema: Agenda;
};

/** Cria o contato (ou atualiza o existente com o que foi digitado). */
export async function salvarContatoManual(banco: Deps["banco"], dados: DadosContatoManual) {
  let contato;
  if (dados.contatoId !== null) {
    contato = await banco.contato(dados.contatoId);
    if (!contato || contato.escritorio_id !== dados.escritorioId) throw new Error("Esse cliente não é deste escritório.");
  } else {
    contato = await banco.obterOuCriarContato(dados.escritorioId, dados.telefone!);
  }
  const novos = {
    nome: dados.nome ?? undefined,
    area_direito: dados.area_direito ?? undefined,
    resumo_caso: dados.resumo_caso ?? undefined,
    // Contato novo cadastrado à mão já é alguém com quem o escritório falou.
    status: contato.status === "novo" ? ("qualificado" as const) : undefined,
  };
  await banco.atualizarLead(contato.id, novos);
  return { ...contato, ...Object.fromEntries(Object.entries(novos).filter(([, v]) => v !== undefined)) };
}

const sobrepoe = (a: Intervalo, b: Intervalo) => a.inicio < b.fim && b.inicio < a.fim;

export async function marcarConsultaManual(deps: Deps, escritorio: Escritorio, dados: DadosConsultaManual) {
  const intervalo = { inicio: dados.inicio, fim: dados.fim };
  const avisos: string[] = [];

  // Choque de horário. Consultas do sistema bloqueiam sempre. O Google só não é conferido
  // quando o advogado diz que o compromisso já está lá (senão ele chocaria consigo mesmo).
  let ocupados: Intervalo[];
  if (dados.jaNoGoogle) {
    ocupados = await deps.agendaSistema.ocupados(dados.inicio, dados.fim);
  } else {
    try {
      ocupados = await deps.agenda.ocupados(dados.inicio, dados.fim);
    } catch (err) {
      ocupados = await deps.agendaSistema.ocupados(dados.inicio, dados.fim);
      avisos.push(`não consegui conferir o Google Agenda (${(err as Error).message.slice(0, 120)})`);
    }
  }
  const choque = ocupados.find((o) => sobrepoe(intervalo, o));
  if (choque)
    throw new Error(
      `Horário ocupado: já há um compromisso das ${formatarHora(new Date(choque.inicio), escritorio.fuso_offset)} às ${formatarHora(new Date(choque.fim), escritorio.fuso_offset)}. ` +
        "Se esse compromisso é esta mesma reunião, marque a opção \"já está no meu Google Agenda\".",
    );

  const contato = await salvarContatoManual(deps.banco, dados);
  const nome = contato.nome ?? `+${contato.wa_id}`;

  let eventoId: string | null = null;
  if (!dados.jaNoGoogle) {
    try {
      eventoId = await deps.agenda.criarEvento({
        inicio: dados.inicio,
        fim: dados.fim,
        titulo: `Consulta (${dados.modalidade}) - ${nome}`,
        descricao: `WhatsApp: +${contato.wa_id}\nÁrea: ${contato.area_direito ?? "-"}\nResumo: ${contato.resumo_caso ?? "-"}\n(marcada pelo painel)`,
      });
    } catch (err) {
      avisos.push(`não consegui colocá-la no Google Agenda (${(err as Error).message.slice(0, 120)}); anote na sua agenda`);
    }
  }

  let ag;
  try {
    ag = await deps.banco.criarAgendamento({
      escritorioId: escritorio.id, contatoId: contato.id, inicio: dados.inicio, fim: dados.fim, modalidade: dados.modalidade, googleEventId: eventoId,
    });
  } catch (err) {
    if (eventoId) await deps.agenda.removerEvento(eventoId).catch(() => {});
    throw err;
  }
  if (!dados.avisarCliente) await deps.banco.cancelarFollowupsAoCliente(ag.id);
  await deps.banco.atualizarLead(contato.id, { status: "agendado" });

  return {
    agendamentoId: ag.id,
    contatoId: contato.id,
    resumo: `Consulta com ${nome} marcada para ${formatarDataHora(dados.inicio, escritorio.fuso_offset)}.`,
    avisos,
  };
}
