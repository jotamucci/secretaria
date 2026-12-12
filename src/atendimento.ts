// Orquestra uma mensagem recebida: grava, aplica regras fixas (opt-out, pausa,
// áudio, advogado respondendo pelo celular), agrupa mensagens em sequência e chama o agente.

import type Anthropic from "@anthropic-ai/sdk";
import { responder } from "./agente.js";
import { HORAS, type Banco, type MensagemHistorico } from "./db.js";
import type { Push } from "./push.js";
import type { Agenda, Escritorio } from "./tipos.js";
import { dividirEmMensagens, type Canal, type MensagemRecebida } from "./uazapi.js";

const ESPERA_AGRUPAR_MS = 4000; // pessoas mandam várias mensagens seguidas; responde uma vez só
const PALAVRAS_SAIR = /^\s*(sair|parar|pare|stop|n[aã]o quero mais( mensagens)?|cancelar mensagens)\s*[.!]*\s*$/i;

export interface Dependencias {
  banco: Banco;
  anthropic: Anthropic;
  canalPara: (e: Escritorio) => Canal;
  agendaPara: (e: Escritorio) => Agenda;
  /** Push para o painel instalado no celular (avisa o advogado dos pedidos de consulta). */
  push?: Pick<Push, "enviarParaTodos"> | null;
  /** Endereço público, para o link do painel no WhatsApp do advogado. */
  urlPublica?: string;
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

export async function alertarAdvogado(deps: Pick<Dependencias, "canalPara">, e: Escritorio, texto: string) {
  console.log(`[alerta ${e.nome}] ${texto}`);
  if (!e.advogado_whatsapp) return;
  try {
    await deps.canalPara(e).enviarTexto(e.advogado_whatsapp, `🔔 Assistente virtual: ${texto}`);
  } catch (err) {
    console.error("[alerta] falha ao avisar o advogado:", err);
  }
}

/** Pedido de consulta para aprovar: push em todos os aparelhos; sem nenhum, WhatsApp pessoal do advogado. */
export async function avisarPedido(
  deps: Pick<Dependencias, "canalPara" | "push" | "urlPublica">,
  e: Escritorio,
  aviso: { titulo: string; corpo: string; validadeSeg: number },
) {
  const url = "/painel/agenda";
  const porPush = deps.push
    ? await deps.push.enviarParaTodos({ titulo: aviso.titulo, corpo: aviso.corpo, url, tag: `pedido-${aviso.titulo}`, validadeSeg: aviso.validadeSeg }).catch(() => 0)
    : 0;
  if (porPush > 0) return;
  await alertarAdvogado(deps, e, `${aviso.titulo}. ${aviso.corpo}${deps.urlPublica ? `\n${deps.urlPublica}${url}` : ""}`);
}

export class Atendimento {
  private timers = new Map<number, NodeJS.Timeout>();
  private filas = new Map<number, Promise<void>>();

  constructor(private deps: Dependencias, private esperaAgruparMs = ESPERA_AGRUPAR_MS) {}

  /** Aguarda o processamento pendente (usado nos testes). */
  async ocioso(): Promise<void> {
    while (this.timers.size || this.filas.size) await new Promise((r) => setTimeout(r, 10));
  }

  async receber(escritorio: Escritorio, msg: MensagemRecebida): Promise<void> {
    const { banco } = this.deps;
    if (msg.grupo || msg.enviadaPelaApi) return; // grupos não são atendidos; ecos do próprio sistema são ignorados
    if (escritorio.advogado_whatsapp && msg.chatId === escritorio.advogado_whatsapp) return; // conversa com o próprio advogado

    const contato = await banco.obterOuCriarContato(escritorio.id, msg.chatId);

    // O advogado respondeu pelo celular: registra e a assistente sai de cena nessa conversa.
    if (msg.doProprioNumero) {
      if (msg.texto) await banco.registrarMensagemHumano(contato.id, msg.texto, msg.waMessageId, msg.timestamp);
      else await banco.registrarMensagemHumano(contato.id, `[enviou ${msg.tipoOriginal || "mídia"}]`, msg.waMessageId, msg.timestamp);
      return;
    }

    const texto = msg.texto ?? (msg.tipo === "midia" ? `[enviou ${msg.tipoOriginal}]` : null);
    if (!texto) return; // reações, figurinhas soltas, chamadas etc.

    const nova = await banco.registrarMensagemCliente(contato.id, texto, msg.waMessageId, msg.timestamp);
    if (!nova) return; // reenvio do mesmo webhook

    const canal = this.deps.canalPara(escritorio);
    const enviar = async (t: string) => {
      const id = await canal.enviarTexto(contato.wa_id, t);
      await banco.registrarMensagemSaida(contato.id, "bot", t, id);
    };

    if (msg.texto && PALAVRAS_SAIR.test(msg.texto)) {
      await banco.definirOptOut(contato.id, true);
      return enviar("Tudo bem, não vou mais enviar mensagens de acompanhamento. Se precisar do escritório, é só escrever aqui.");
    }
    if (contato.opt_out && msg.texto) await banco.definirOptOut(contato.id, false); // voltou a falar por conta própria

    if (contato.bot_pausado) {
      // Pausa por resposta do advogado expira depois de um tempo sem ele escrever.
      const limite = Date.now() - escritorio.retomar_bot_horas * HORAS;
      const pausaDoAdvogado = contato.ultima_msg_humano_em != null;
      if (!pausaDoAdvogado || contato.ultima_msg_humano_em!.getTime() > limite) return;
      await banco.retomarBot(contato.id);
    }

    if (msg.tipo === "midia") {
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
          .then(() => this.processar(escritorio, contato.id))
          .catch((err) => console.error("[atendimento] erro:", err))
          .finally(() => {
            if (this.filas.get(contato.id) === atual) this.filas.delete(contato.id);
          });
        this.filas.set(contato.id, atual);
      }, this.esperaAgruparMs),
    );
  }

  private async processar(escritorio: Escritorio, contatoId: number) {
    const { banco, anthropic } = this.deps;
    const contato = await banco.contato(contatoId);
    if (contato.bot_pausado) return; // o advogado pode ter assumido enquanto esperávamos

    const canal = this.deps.canalPara(escritorio);
    await canal.digitando(contato.wa_id);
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
      efeitos: {
        alertarAdvogado: (t) => alertarAdvogado(this.deps, escritorio, t),
        avisarPedido: (a) => avisarPedido(this.deps, escritorio, a),
      },
    });

    // Se o advogado escreveu enquanto a resposta era gerada, ela é descartada.
    if ((await banco.contato(contatoId)).bot_pausado && !transferido) return;

    if (texto) {
      for (const parte of dividirEmMensagens(texto)) {
        const id = await canal.enviarTexto(contato.wa_id, parte);
        await banco.registrarMensagemSaida(contatoId, "bot", parte, id);
      }
    }

    // Lead que ainda não agendou: um retorno no dia seguinte.
    const atualizado = await banco.contato(contatoId);
    // Quem já pediu consulta (aguardando o advogado) não recebe cobrança de retorno.
    if (!transferido && !atualizado.opt_out && (atualizado.status === "novo" || atualizado.status === "qualificado")
      && (await banco.ultimoPedido(contatoId))?.status !== "pendente") {
      await banco.agendarRetornoLead(escritorio.id, contatoId, new Date(Date.now() + 22 * HORAS));
    }
  }
}
