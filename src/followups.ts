// Envio dos follow-ups agendados (lembretes, pós-consulta e retorno de leads).
// Disparado pelo agendador externo (rota /tarefas/followups) ou por um timer interno.

import { alertarAdvogado, type Dependencias } from "./atendimento.js";
import { HORAS } from "./db.js";
import { formatarDataHora, formatarHora } from "./horarios.js";
import type { Push } from "./push.js";

const MAX_RETORNOS_LEAD = 2; // depois disso, para de insistir (Código de Ética da OAB e risco de bloqueio do número)
const PAUSA_ENTRE_ENVIOS_MS = 3000; // envios em rajada aumentam o risco de bloqueio do número

export type DepsFollowups = Pick<Dependencias, "banco" | "canalPara"> & {
  /** Push para o painel instalado no celular. Sem push (ou sem aparelho inscrito), o lembrete ao advogado vai por WhatsApp. */
  push?: Pick<Push, "enviarParaTodos"> | null;
  /** Endereço público, para o link da conversa no WhatsApp. */
  urlPublica?: string;
};

/**
 * Decide se a rota do agendador externo deve consultar o banco agora. Normalmente só a cada
 * intervaloMs (para o banco grátis poder hibernar), mas um lembrete ao advogado vencido não espera.
 */
export function deveRodarFollowups(agora: number, ultimaExecucao: number, intervaloMs: number, proximoLembreteAdvogado: number | null) {
  if (agora - ultimaExecucao >= intervaloMs) return true;
  return proximoLembreteAdvogado != null && proximoLembreteAdvogado <= agora;
}

/** Texto do lembrete ao advogado (push e WhatsApp). */
export function textoLembreteAdvogado(p: {
  minutos: number; inicio: Date; fuso: string; nome: string | null; waId: string; area: string | null;
  modalidade: "presencial" | "online"; resumo: string | null; escritorio?: string;
}) {
  const quem = p.nome ?? `+${p.waId}`;
  const titulo = `Consulta em ${p.minutos} min (${formatarHora(p.inicio, p.fuso)}): ${quem}`;
  const partes = [p.modalidade === "online" ? "Online" : "Presencial", p.area, p.escritorio].filter(Boolean).join(" · ");
  const resumo = p.resumo ? ` Caso: ${p.resumo.length > 160 ? p.resumo.slice(0, 157) + "..." : p.resumo}` : "";
  return { titulo, corpo: `${partes}.${resumo}` };
}

export async function processarFollowups(
  deps: DepsFollowups,
  agora = new Date(),
  pausaMs = PAUSA_ENTRE_ENVIOS_MS,
) {
  const { banco } = deps;
  for (const f of await banco.reservarFollowupsVencidos()) {
    try {
      const contato = await banco.contato(f.contato_id);
      const e = await banco.escritorioPorId(f.escritorio_id);
      const nome = contato.nome?.split(" ")[0];
      const ola = nome ? `Olá, ${nome}!` : "Olá!";
      const enviar = async (t: string) => {
        const id = await deps.canalPara(e).enviarTexto(contato.wa_id, t);
        await banco.registrarMensagemSaida(contato.id, "bot", t, id);
        await new Promise((r) => setTimeout(r, pausaMs));
      };

      if (f.tipo === "lembrete_advogado") {
        const ag = f.agendamento_id ? await banco.agendamento(f.agendamento_id) : null;
        if (!ag || ag.status !== "agendado") {
          await banco.marcarFollowup(f.id, "cancelado");
          continue;
        }
        const faltamMs = new Date(ag.inicio).getTime() - agora.getTime();
        if (faltamMs <= 0) {
          // O servidor estava dormindo: lembrar depois do início só atrapalha.
          await banco.marcarFollowup(f.id, "cancelado", "a consulta já tinha começado quando o lembrete foi processado");
          continue;
        }
        const { titulo, corpo } = textoLembreteAdvogado({
          minutos: Math.ceil(faltamMs / 60_000), inicio: new Date(ag.inicio), fuso: e.fuso_offset, nome: contato.nome, waId: contato.wa_id,
          area: contato.area_direito, modalidade: ag.modalidade, resumo: contato.resumo_caso,
        });
        const caminho = `/painel/conversas/${contato.id}`;
        const porPush = deps.push
          ? await deps.push.enviarParaTodos({ titulo, corpo, url: caminho, tag: `consulta-${ag.id}`, validadeSeg: faltamMs / 1000 })
          : 0;
        if (porPush > 0) continue;
        // Reserva: nenhum aparelho com push (ou todos falharam) -> WhatsApp pessoal do advogado.
        if (!e.advogado_whatsapp) {
          await banco.marcarFollowup(f.id, "cancelado", "sem aparelho com notificação ativada e sem WhatsApp do advogado");
          continue;
        }
        const link = deps.urlPublica ? `\n${deps.urlPublica}${caminho}` : "";
        await deps.canalPara(e).enviarTexto(e.advogado_whatsapp, `⏰ ${titulo}\n${corpo}${link}`);
        await new Promise((r) => setTimeout(r, pausaMs));
        continue;
      }

      if (f.tipo === "lembrete_consulta" || f.tipo === "pos_consulta") {
        const ag = f.agendamento_id ? await banco.agendamento(f.agendamento_id) : null;
        const valido = f.tipo === "lembrete_consulta" ? ag?.status === "agendado" : ag && ag.status !== "cancelado" && ag.status !== "faltou";
        if (!ag || !valido || (f.tipo === "pos_consulta" && contato.opt_out)) {
          await banco.marcarFollowup(f.id, "cancelado");
          continue;
        }
        if (f.tipo === "lembrete_consulta") {
          const quando = formatarDataHora(ag.inicio, e.fuso_offset);
          const onde = ag.modalidade === "presencial" ? `no endereço ${e.endereco ?? "do escritório"}` : "online, por videochamada";
          await enviar(`${ola} Passando para lembrar da sua consulta com ${e.advogado_nome}: ${quando}, ${onde}. Se precisar remarcar, é só me avisar por aqui.`);
        } else {
          await enviar(`${ola} Esperamos que a consulta com ${e.advogado_nome} tenha sido útil. Se ficou alguma dúvida ou se precisar enviar documentos, pode mandar por aqui.`);
        }
        continue;
      }

      // lead_sem_resposta
      if (contato.opt_out || contato.bot_pausado || !(contato.status === "novo" || contato.status === "qualificado")) {
        await banco.marcarFollowup(f.id, "cancelado");
        continue;
      }
      const enviados = await banco.retornosEnviadosDesdeUltimaMsg(contato.id); // inclui este
      if (enviados > MAX_RETORNOS_LEAD) {
        await banco.marcarFollowup(f.id, "cancelado");
        await banco.atualizarLead(contato.id, { status: "perdido" });
        continue;
      }
      await enviar(
        enviados === 1
          ? `${ola} Passando para saber se você ainda quer marcar a consulta com ${e.advogado_nome}. Se quiser, me diga um dia que funciona para você.`
          : `${ola} Só confirmando: ainda posso ajudar a marcar sua consulta? Se não for mais necessário, tudo bem, não vou insistir. Para não receber mais mensagens, responda SAIR.`,
      );
      if (enviados < MAX_RETORNOS_LEAD) {
        await banco.agendarRetornoLead(e.id, contato.id, new Date(agora.getTime() + 72 * HORAS));
      } else {
        await banco.atualizarLead(contato.id, { status: "perdido" });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[followup ${f.id}] falhou:`, msg);
      await banco.marcarFollowup(f.id, "falhou", msg);
      if (f.tipo === "lembrete_consulta") {
        const e = await banco.escritorioPorId(f.escritorio_id);
        await alertarAdvogado(deps, e, `Não consegui enviar o lembrete de consulta do contato #${f.contato_id}: ${msg.slice(0, 200)}`);
      }
    }
  }
}
