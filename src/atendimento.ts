// Orquestra uma mensagem recebida: grava, aplica regras fixas (opt-out, pausa,
// áudio), agrupa mensagens em sequência e chama o agente.

import type Anthropic from "@anthropic-ai/sdk";
import { responder } from "./agente.js";
import { HORAS, type Banco, type MensagemHistorico } from "./db.js";
import type { Agenda, Escritorio } from "./tipos.js";
import { dividirEmMensagens, type MensagemRecebida, type WhatsApp } from "./whatsapp.js";

const ESPERA_AGRUPAR_MS = 4000; // pessoas mandam várias mensagens seguidas; responde uma vez só
const PALAVRAS_SAIR = /^\s*(sair|parar|pare|stop|n[aã]o quero mais( mensagens)?|cancelar mensagens)\s*[.!]*\s*$/i;
const TIPOS_MIDIA = new Set(["audio", "voice", "image", "video", "document"]);

export const TEMPLATES = {
  lembrete: "lembrete_consulta", // {{1}} nome, {{2}} advogado, {{3}} data/hora, {{4}} local
  posConsulta: "pos_consulta", // {{1}} nome, {{2}} advogado
  retomar: "retomar_contato", // {{1}} nome, {{2}} advogado
  alerta: "alerta_advogado", // {{1}} texto do alerta
};

export interface Dependencias {
  banco: Banco;
  whatsapp: WhatsApp;
  anthropic: Anthropic;
  agendaPara: (e: Escritorio) => Agenda;
}

/** Converte o histórico salvo no formato de mensagens da API. */
export function montarHistorico(hist: MensagemHistorico[]): Anthropic.Beta.BetaMessageParam[] {
  const msgs: Anthropic.Beta.BetaMessageParam[] = hist.map((m) => ({
    role: m.autor === "cliente" ? "user" : "assistant",
    content: m.autor === "humano" ? `[resposta enviada pelo advogado] ${m.texto}` : m.texto,
  }));
  if (msgs[0]?.role !== "user") msgs.unshift({ role: "user", content: "[início do histórico: o escritório enviou a primeira mensagem]" });
  return msgs;
}

export async function alertarAdvogado(deps: Pick<Dependencias, "whatsapp">, e: Escritorio, texto: string) {
  console.log(`[alerta ${e.nome}] ${texto}`);
  if (!e.advogado_whatsapp) return;
  try {
    // Template: o número pessoal do advogado quase nunca está dentro da janela de 24h.
    await deps.whatsapp.enviarTemplate(e.wa_phone_number_id, e.advogado_whatsapp, TEMPLATES.alerta, [texto.replace(/\s+/g, " ")]);
  } catch (err) {
    console.error("[alerta] falha ao avisar o advogado:", err);
  }
}

export class Atendimento {
  private timers = new Map<number, NodeJS.Timeout>();
  private filas = new Map<number, Promise<void>>();

  constructor(private deps: Dependencias, private esperaAgruparMs = ESPERA_AGRUPAR_MS) {}

  /** Aguarda o processamento pendente de um contato (usado nos testes). */
  async ocioso(): Promise<void> {
    while (this.timers.size || this.filas.size) await new Promise((r) => setTimeout(r, 10));
  }

  async receber(msg: MensagemRecebida): Promise<void> {
    const { banco, whatsapp } = this.deps;
    const escritorio = await banco.escritorioPorNumero(msg.phoneNumberId);
    if (!escritorio) return console.warn(`[webhook] número ${msg.phoneNumberId} sem escritório cadastrado`);

    const contato = await banco.obterOuCriarContato(escritorio.id, msg.de);
    const midia = TIPOS_MIDIA.has(msg.tipo);
    const texto = msg.texto ?? (midia ? `[enviou ${msg.tipo}]` : null);
    if (!texto) return; // figurinhas, reações etc.

    const nova = await banco.registrarMensagemCliente(contato.id, texto, msg.waMessageId, msg.timestamp);
    if (!nova) return; // reenvio do mesmo webhook

    const enviar = async (t: string) => {
      const id = await whatsapp.enviarTexto(escritorio.wa_phone_number_id, contato.wa_id, t);
      await banco.registrarMensagemSaida(contato.id, "bot", t, id);
    };

    if (msg.texto && PALAVRAS_SAIR.test(msg.texto)) {
      await banco.definirOptOut(contato.id, true);
      return enviar("Tudo bem, não vou mais enviar mensagens de acompanhamento. Se precisar do escritório, é só escrever aqui.");
    }
    if (contato.opt_out && msg.texto) await banco.definirOptOut(contato.id, false); // voltou a falar por conta própria

    if (contato.bot_pausado) return; // o advogado assumiu esta conversa

    if (midia) {
      return enviar("Por aqui eu ainda não consigo ouvir áudios nem abrir arquivos. Pode me escrever em texto, por favor?");
    }

    // Agrupa mensagens em sequência e processa uma conversa por vez.
    clearTimeout(this.timers.get(contato.id));
    this.timers.set(
      contato.id,
      setTimeout(() => {
        this.timers.delete(contato.id);
        const anterior = this.filas.get(contato.id) ?? Promise.resolve();
        const atual = anterior
          .then(() => this.processar(escritorio, contato.id, msg.waMessageId))
          .catch((err) => console.error("[atendimento] erro:", err))
          .finally(() => {
            if (this.filas.get(contato.id) === atual) this.filas.delete(contato.id);
          });
        this.filas.set(contato.id, atual);
      }, this.esperaAgruparMs),
    );
  }

  private async processar(escritorio: Escritorio, contatoId: number, ultimaWaMessageId: string) {
    const { banco, whatsapp, anthropic } = this.deps;
    const contato = await banco.contato(contatoId);
    if (contato.bot_pausado) return;

    await whatsapp.marcarLidaDigitando(escritorio.wa_phone_number_id, ultimaWaMessageId);
    const hist = await banco.historico(contatoId);
    const agora = new Date();
    const conversaNova = !hist.some((m) => m.autor === "bot" && agora.getTime() - m.criado_em.getTime() < 12 * HORAS);

    const { texto, transferido } = await responder({
      client: anthropic,
      escritorio,
      contato,
      historico: montarHistorico(hist),
      conversaNova,
      agora,
      agenda: this.deps.agendaPara(escritorio),
      repo: banco,
      efeitos: { alertarAdvogado: (t) => alertarAdvogado(this.deps, escritorio, t) },
    });

    if (texto) {
      for (const parte of dividirEmMensagens(texto)) {
        const id = await whatsapp.enviarTexto(escritorio.wa_phone_number_id, contato.wa_id, parte);
        await banco.registrarMensagemSaida(contatoId, "bot", parte, id);
      }
    }

    // Lead que ainda não agendou: um retorno em ~22h (ainda dentro da janela de 24h, texto livre e sem custo de template).
    const atualizado = await banco.contato(contatoId);
    if (!transferido && !atualizado.opt_out && (atualizado.status === "novo" || atualizado.status === "qualificado")) {
      await banco.agendarRetornoLead(escritorio.id, contatoId, new Date(Date.now() + 22 * HORAS));
    }
  }
}
