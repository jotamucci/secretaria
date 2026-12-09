// Envio dos follow-ups agendados (lembretes, pós-consulta e retorno de leads).
// Roda a cada minuto a partir do servidor.

import { alertarAdvogado, TEMPLATES, type Dependencias } from "./atendimento.js";
import { HORAS } from "./db.js";
import { formatarDataHora } from "./horarios.js";
import { dentroDaJanela24h } from "./whatsapp.js";

const MAX_RETORNOS_LEAD = 2; // depois disso, para de insistir (Código de Ética da OAB e qualidade do número)

export async function processarFollowups(deps: Pick<Dependencias, "banco" | "whatsapp">, agora = new Date()) {
  const { banco, whatsapp } = deps;
  for (const f of await banco.reservarFollowupsVencidos()) {
    try {
      const contato = await banco.contato(f.contato_id);
      const e = await banco.escritorioPorId(f.escritorio_id);
      const nome = contato.nome?.split(" ")[0] ?? "tudo bem";
      const enviarTexto = async (t: string) => {
        const id = await whatsapp.enviarTexto(e.wa_phone_number_id, contato.wa_id, t);
        await banco.registrarMensagemSaida(contato.id, "bot", t, id);
      };
      const enviarTemplate = async (nomeTemplate: string, params: string[], registro: string) => {
        const id = await whatsapp.enviarTemplate(e.wa_phone_number_id, contato.wa_id, nomeTemplate, params);
        await banco.registrarMensagemSaida(contato.id, "bot", registro, id);
      };

      if (f.tipo === "lembrete_consulta" || f.tipo === "pos_consulta") {
        const ag = f.agendamento_id ? await banco.agendamento(f.agendamento_id) : null;
        const valido = f.tipo === "lembrete_consulta" ? ag?.status === "agendado" : ag && ag.status !== "cancelado" && ag.status !== "faltou";
        if (!ag || !valido || (f.tipo === "pos_consulta" && contato.opt_out)) {
          await banco.marcarFollowup(f.id, "cancelado");
          continue;
        }
        if (f.tipo === "lembrete_consulta") {
          const quando = formatarDataHora(ag.inicio, e.fuso_offset);
          const onde = ag.modalidade === "presencial" ? (e.endereco ?? "presencial") : "online, por videochamada";
          await enviarTemplate(TEMPLATES.lembrete, [nome, e.advogado_nome, quando, onde],
            `Lembrete: consulta com ${e.advogado_nome} ${quando} (${onde}).`);
        } else {
          await enviarTemplate(TEMPLATES.posConsulta, [nome, e.advogado_nome],
            `Mensagem pós-consulta enviada (dúvidas ou documentos podem ser enviados por aqui).`);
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
      if (dentroDaJanela24h(contato.ultima_msg_cliente_em, agora)) {
        await enviarTexto(
          `Oi, ${nome}! Passando para saber se você ainda quer marcar a consulta com ${e.advogado_nome}. Se quiser, me diga um dia que funciona para você.`,
        );
      } else {
        await enviarTemplate(TEMPLATES.retomar, [nome, e.advogado_nome],
          `Retomada de contato enviada (template ${TEMPLATES.retomar}).`);
      }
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
