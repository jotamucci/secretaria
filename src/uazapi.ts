// Integração com a Uazapi (API não oficial de WhatsApp).
// Contrato conferido com os tipos do OpenAPI oficial da Uazapi (v3).
//
// RISCO: APIs não oficiais violam os termos do WhatsApp e o número pode ser banido.
// O escritório precisa ser informado disso por escrito antes de conectar o número.

export interface MensagemRecebida {
  chatId: string; // destino para responder (número ou JID)
  waMessageId: string;
  timestamp: Date;
  tipo: "texto" | "midia" | "outro";
  tipoOriginal: string; // messageType da Uazapi (ex.: Conversation, AudioMessage)
  texto: string | null;
  doProprioNumero: boolean; // fromMe: enviada pelo celular do escritório
  enviadaPelaApi: boolean; // wasSentByApi: enviada por este sistema
  grupo: boolean;
}

const MIDIA = /audio|ptt|image|video|document|sticker/i;
const TEXTO = /^(conversation|extendedtextmessage|text)$/i;

/** "5511999999999@s.whatsapp.net" -> "5511999999999". Outros formatos (ex.: @lid) ficam como estão. */
export function normalizarChatId(chatid: string): string {
  return chatid.endsWith("@s.whatsapp.net") ? chatid.slice(0, -"@s.whatsapp.net".length) : chatid;
}

/** Lê o evento "messages" do webhook. Devolve null para qualquer outro evento. */
export function extrairMensagem(payload: any): MensagemRecebida | null {
  if (payload?.EventType !== "messages" || !payload.message) return null;
  const m = payload.message;
  if (!m.chatid || !m.messageid) return null;
  const tipoOriginal = String(m.messageType ?? "");
  const texto = typeof m.text === "string" && m.text.trim() ? m.text.trim() : null;
  const tipo = MIDIA.test(tipoOriginal) ? "midia" : TEXTO.test(tipoOriginal) || (texto && !tipoOriginal) ? "texto" : "outro";
  const ts = Number(m.messageTimestamp);
  return {
    chatId: normalizarChatId(m.chatid),
    waMessageId: String(m.messageid),
    timestamp: Number.isFinite(ts) && ts > 0 ? new Date(ts) : new Date(), // milissegundos
    tipo,
    tipoOriginal,
    texto: tipo === "texto" ? texto : null,
    doProprioNumero: m.fromMe === true,
    enviadaPelaApi: m.wasSentByApi === true,
    grupo: m.isGroup === true || String(m.chatid).endsWith("@g.us"),
  };
}

/** Canal de envio. Interface pequena para poder trocar de provedor no futuro. */
export interface Canal {
  enviarTexto(destino: string, texto: string): Promise<string | undefined>;
  digitando(destino: string): Promise<void>;
}

export class Uazapi implements Canal {
  constructor(private baseUrl: string, private token: string) {}

  private async post(caminho: string, corpo: object): Promise<any> {
    const r = await fetch(`${this.baseUrl.replace(/\/+$/, "")}${caminho}`, {
      method: "POST",
      headers: { token: this.token, "Content-Type": "application/json" },
      body: JSON.stringify(corpo),
      signal: AbortSignal.timeout(30_000),
    });
    const json = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Uazapi ${caminho} ${r.status}: ${json?.message_ptbr ?? json?.error ?? JSON.stringify(json)}`);
    return json;
  }

  async enviarTexto(destino: string, texto: string): Promise<string | undefined> {
    // delay: mostra "digitando..." por um tempo proporcional ao texto, como uma pessoa.
    const delay = Math.min(1000 + texto.length * 25, 6000);
    const r = await this.post("/send/text", { number: destino, text: texto, delay, readchat: true, linkPreview: false });
    return r?.messageid ?? r?.id;
  }

  async digitando(destino: string): Promise<void> {
    await this.post("/message/presence", { number: destino, presence: "composing", delay: 30_000 }).catch((e) =>
      console.warn("[uazapi] falha ao mostrar digitando:", e.message),
    );
  }

  private async get(caminho: string): Promise<any> {
    const r = await fetch(`${this.baseUrl.replace(/\/+$/, "")}${caminho}`, {
      headers: { token: this.token },
      signal: AbortSignal.timeout(15_000),
    });
    const json = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Uazapi ${caminho} ${r.status}: ${json?.message_ptbr ?? json?.error ?? JSON.stringify(json)}`);
    return json;
  }

  /** Situação da conexão do número (GET /instance/status). */
  async status(): Promise<{ conectado: boolean; estado: string; nomePerfil: string | null }> {
    const r = await this.get("/instance/status");
    return {
      conectado: r?.status?.connected === true && r?.status?.loggedIn !== false,
      estado: String(r?.instance?.status ?? (r?.status?.connected ? "connected" : "desconhecido")),
      nomePerfil: r?.instance?.profileName ?? null,
    };
  }

  /** Webhooks configurados na instância (GET /webhook). */
  async webhooks(): Promise<Array<{ id?: string; enabled?: boolean; url?: string }>> {
    const r = await this.get("/webhook");
    return Array.isArray(r) ? r : [];
  }

  /** Configura o webhook da instância para apontar para este servidor (atualiza o nosso, se já existir). */
  async configurarWebhook(url: string): Promise<unknown> {
    const existentes = await this.webhooks().catch(() => []);
    const nosso = existentes.find((w) => w.url?.includes("/webhook/uazapi/"));
    return this.post("/webhook", {
      ...(nosso?.id ? { id: nosso.id, action: "update" } : { action: "add" }),
      enabled: true,
      url,
      events: ["messages"],
      // Não recebe de volta o que o próprio sistema enviou, nem mensagens de grupos.
      excludeMessages: ["wasSentByApi", "isGroupYes"],
    });
  }
}

/** Divide a resposta em mensagens curtas (um parágrafo por mensagem), como uma pessoa faria. */
export function dividirEmMensagens(texto: string, maxPartes = 4): string[] {
  const partes = texto.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (partes.length <= maxPartes) return partes;
  return [...partes.slice(0, maxPartes - 1), partes.slice(maxPartes - 1).join("\n\n")];
}
