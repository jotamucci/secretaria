// O "cérebro": Claude com um conjunto pequeno e fechado de ferramentas.
// O modelo nunca acessa banco ou agenda diretamente; só pelas ferramentas abaixo,
// que validam tudo (ex.: só agenda em horário que está livre de verdade).

import Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { calcularHorariosLivres, dataLocal, formatarDataHora, isoLocal, prazoAprovacao } from "./horarios.js";
import { avisoPedido } from "./pedidos.js";
import { contextoAtual, promptDoEscritorio } from "./prompt.js";
import type { Agenda, Contato, Efeitos, Escritorio, Repositorio } from "./tipos.js";

export const MODELO = "claude-opus-5-5";

export interface EntradaAgente {
  client: Anthropic;
  escritorio: Escritorio;
  contato: Contato;
  /** Conversa até agora, começando por uma mensagem do cliente. */
  historico: Anthropic.Beta.BetaMessageParam[];
  conversaNova: boolean;
  agora: Date;
  agenda: Agenda;
  repo: Repositorio;
  efeitos: Efeitos;
}

export interface SaidaAgente {
  texto: string | null;
  transferido: boolean;
}

const MSG_FALHA =
  "Desculpe, tive um problema para concluir seu atendimento agora. Já avisei a equipe do escritório e alguém vai falar com você em breve.";

export async function responder(ent: EntradaAgente): Promise<SaidaAgente> {
  const { client, escritorio: e, contato, agenda, repo, efeitos } = ent;
  let transferido = false;
  const ficha = { ...contato }; // cópia local, atualizada conforme o modelo registra dados

  async function horariosLivres(aPartirDe: Date, dias: number, limite = 12) {
    const ate = new Date(aPartirDe.getTime() + (dias + 1) * 86_400_000);
    const ocupados = await agenda.ocupados(new Date(aPartirDe.getTime() - 86_400_000), ate);
    return calcularHorariosLivres({ escritorio: e, ocupados, agora: ent.agora, aPartirDe, dias, limite });
  }

  // Envolve cada ferramenta: um erro vira resposta de erro para o modelo,
  // em vez de derrubar o atendimento.
  const seguro =
    <T>(fn: (args: T) => Promise<string>) =>
    async (args: T) => {
      try {
        return await fn(args);
      } catch (err) {
        console.error("[ferramenta] erro:", err);
        return `ERRO: ${err instanceof Error ? err.message : String(err)}`;
      }
    };

  const ferramentas = [
    betaZodTool({
      name: "registrar_lead",
      description:
        "Salva na ficha do contato o que você já sabe: nome, área do direito e um resumo curto do assunto. Chame sempre que descobrir algo novo.",
      inputSchema: z.object({
        nome: z.string().optional().describe("Nome da pessoa"),
        area_direito: z.string().optional().describe("Ex.: trabalhista, família, previdenciário"),
        resumo_caso: z.string().optional().describe("Uma ou duas frases, sem dados sensíveis"),
      }),
      run: seguro(async (a) => {
        const status = ficha.status === "novo" ? "qualificado" : ficha.status;
        await repo.atualizarLead(contato.id, { ...a, status });
        Object.assign(ficha, a, { status });
        return "Ficha atualizada.";
      }),
    }),

    betaZodTool({
      name: "consultar_horarios",
      description: "Lista horários livres para consulta. Só ofereça ao cliente horários que vierem daqui.",
      inputSchema: z.object({
        a_partir_de: z.string().optional().describe("Data inicial no formato AAAA-MM-DD. Padrão: hoje."),
        dias: z.number().int().min(1).max(21).optional().describe("Quantos dias olhar. Padrão: 7."),
      }),
      run: seguro(async (a) => {
        const inicio = a.a_partir_de ? dataLocal(a.a_partir_de, e.fuso_offset) : ent.agora;
        const livres = await horariosLivres(inicio, a.dias ?? 7);
        if (!livres.length) return "Nenhum horário livre nesse período. Tente um período posterior.";
        return livres.map((d) => `${isoLocal(d, e.fuso_offset)} = ${formatarDataHora(d, e.fuso_offset)}`).join("\n");
      }),
    }),

    betaZodTool({
      name: "pedir_consulta",
      description:
        `Envia o pedido de consulta para ${e.advogado_nome} aprovar. A consulta NÃO fica marcada: só depois da aprovação. Use só depois que o cliente escolher o horário e a modalidade.`,
      inputSchema: z.object({
        inicio: z.string().describe("Horário exatamente como veio de consultar_horarios, ex. 2026-12-15T14:00:00-03:00"),
        modalidade: z.enum(["presencial", "online"]),
        nome_cliente: z.string(),
      }),
      run: seguro(async (a) => {
        const inicio = new Date(a.inicio);
        if (Number.isNaN(inicio.getTime())) return "ERRO: horário inválido. Use o formato devolvido por consultar_horarios.";
        if (a.modalidade === "online" && !e.atende_online) return "ERRO: o escritório não atende online.";
        if (a.modalidade === "presencial" && !e.endereco) return "ERRO: o escritório não atende presencialmente.";

        // Revalida na agenda real: o horário pode ter sido ocupado desde a consulta.
        const livres = await horariosLivres(dataLocal(isoLocal(inicio, e.fuso_offset).slice(0, 10), e.fuso_offset), 1, 100);
        if (!livres.some((d) => d.getTime() === inicio.getTime()))
          return "ERRO: esse horário não está mais disponível. Consulte os horários de novo e ofereça outras opções.";

        const fim = new Date(inicio.getTime() + e.duracao_consulta_min * 60_000);
        const expiraEm = prazoAprovacao({ escritorio: e, agora: ent.agora, inicio });
        const status = ficha.status === "novo" ? "qualificado" : ficha.status;
        await repo.atualizarLead(contato.id, { nome: a.nome_cliente, status });
        Object.assign(ficha, { nome: a.nome_cliente, status });
        const pedido = await repo.criarPedido({
          escritorioId: e.id, contatoId: contato.id, inicio, fim, modalidade: a.modalidade, nomeCliente: a.nome_cliente, expiraEm,
        });
        await efeitos
          .avisarPedido(avisoPedido({
            nome: a.nome_cliente, waId: contato.wa_id, inicio, modalidade: a.modalidade, area: ficha.area_direito ?? null,
            resumo: ficha.resumo_caso ?? null, expiraEm, fuso: e.fuso_offset, agora: ent.agora,
          }))
          .catch((err) => console.error("[pedido] falha ao avisar o advogado:", err));
        return `Pedido #${pedido.id} enviado para ${e.advogado_nome}: ${formatarDataHora(inicio, e.fuso_offset)}, ${a.modalidade}. ` +
          `A consulta AINDA NÃO está marcada. Diga ao cliente que vai confirmar com ${e.advogado_nome} e que a confirmação chega por aqui. ` +
          "Não diga que está agendada ou confirmada.";
      }),
    }),

    betaZodTool({
      name: "cancelar_pedido",
      description: "Desiste do pedido de consulta que ainda aguarda a aprovação do advogado (por exemplo, se o cliente quiser outro horário antes da resposta).",
      inputSchema: z.object({}),
      run: seguro(async () => ((await repo.cancelarPedido(contato.id)) ? "Pedido cancelado." : "Não há pedido aguardando aprovação.")),
    }),

    betaZodTool({
      name: "listar_agendamentos",
      description: "Lista as consultas futuras deste cliente.",
      inputSchema: z.object({}),
      run: seguro(async () => {
        const ags = await repo.agendamentosFuturos(contato.id);
        if (!ags.length) return "Nenhuma consulta futura.";
        return ags.map((a) => `#${a.id}: ${formatarDataHora(a.inicio, e.fuso_offset)} (${a.modalidade})`).join("\n");
      }),
    }),

    betaZodTool({
      name: "cancelar_consulta",
      description: "Cancela uma consulta deste cliente (também usada para remarcar: cancele e agende de novo).",
      inputSchema: z.object({ agendamento_id: z.number().int() }),
      run: seguro(async (a) => {
        const r = await repo.cancelarAgendamento(contato.id, a.agendamento_id);
        if (!r) return "ERRO: agendamento não encontrado para este cliente.";
        if (r.googleEventId) {
          try {
            await agenda.removerEvento(r.googleEventId);
          } catch {
            await efeitos
              .alertarAdvogado(`A consulta #${a.agendamento_id} de +${contato.wa_id} foi cancelada, mas não consegui apagá-la do Google Agenda. Apague manualmente.`)
              .catch(() => {});
          }
        }
        return "Consulta cancelada.";
      }),
    }),

    betaZodTool({
      name: "transferir_para_advogado",
      description:
        "Passa a conversa para o advogado e pausa a assistente. Use em urgências, clientes com processo em andamento, pedidos para falar com uma pessoa ou quando não souber resolver.",
      inputSchema: z.object({
        motivo: z.string().describe("Uma frase explicando o motivo, para o advogado ler"),
        urgente: z.boolean(),
      }),
      run: seguro(async (a) => {
        transferido = true;
        await repo.pausarBot(contato.id, a.motivo);
        if (a.urgente) await repo.atualizarLead(contato.id, { urgente: true });
        await efeitos.alertarAdvogado(
          `${a.urgente ? "URGENTE - " : ""}${ficha.nome ?? "Contato"} (+${contato.wa_id}) precisa de você: ${a.motivo}`,
        );
        return "Conversa transferida. Avise o cliente e encerre sua participação.";
      }),
    }),
  ];

  const messages: Anthropic.Beta.BetaMessageParam[] = [
    ...ent.historico,
    {
      role: "system",
      content: contextoAtual({
        escritorio: e, contato, agendamentos: await repo.agendamentosFuturos(contato.id), pedido: await repo.ultimoPedido(contato.id),
        agora: ent.agora, conversaNova: ent.conversaNova,
      }),
    },
  ];

  let final: Anthropic.Beta.BetaMessage;
  try {
    final = await client.beta.messages
      .toolRunner({
        model: MODELO,
        max_tokens: 16000,
        max_iterations: 8,
        output_config: { effort: "medium" },
        // Se o modelo principal recusar, a API tenta automaticamente outro modelo.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: [{ type: "text", text: promptDoEscritorio(e), cache_control: { type: "ephemeral" } }],
        tools: ferramentas,
        messages,
      })
      .runUntilDone();
  } catch (err) {
    console.error("[agente] falha na API:", err);
    await repo.pausarBot(contato.id, "Falha técnica no atendimento automático");
    await efeitos.alertarAdvogado(`Falha técnica ao atender +${contato.wa_id}. A assistente foi pausada nessa conversa.`);
    return { texto: MSG_FALHA, transferido: true };
  }

  if (final.stop_reason === "refusal" || final.stop_reason === "tool_use") {
    // Recusa de toda a cadeia, ou estourou o limite de iterações: um humano assume.
    await repo.pausarBot(contato.id, `Atendimento automático interrompido (${final.stop_reason})`);
    await efeitos.alertarAdvogado(`A assistente não conseguiu concluir o atendimento de +${contato.wa_id}. Por favor, assuma.`);
    return { texto: MSG_FALHA, transferido: true };
  }

  const texto = final.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n\n")
    .trim();
  return { texto: texto || null, transferido };
}
