// Integração com a WhatsApp Cloud API (oficial, da Meta).

import { createHmac, timingSafeEqual } from "node:crypto";

export interface MensagemRecebida {
  phoneNumberId: string; // qual número do escritório recebeu
  de: string; // wa_id do cliente
  nomePerfil: string | null;
  waMessageId: string;
  timestamp: Date;
  tipo: string; // text, audio, image, document, ...
  texto: string | null; // null quando não é texto (áudio, imagem...)
}

/** Confere se o webhook veio mesmo da Meta (cabeçalho X-Hub-Signature-256). */
export function assinaturaValida(corpoBruto: Buffer, cabecalho: string | undefined, appSecret: string): boolean {
  if (!cabecalho?.startsWith("sha256=")) return false;
  const esperado = createHmac("sha256", appSecret).update(corpoBruto).digest();
  const recebido = Buffer.from(cabecalho.slice(7), "hex");
  return recebido.length === esperado.length && timingSafeEqual(recebido, esperado);
}

/** Extrai as mensagens de clientes de um payload de webhook. Ignora status de entrega. */
export function extrairMensagens(payload: any): MensagemRecebida[] {
  const saida: MensagemRecebida[] = [];
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const v = change?.value;
      if (!v?.messages) continue;
      const nomes = new Map<string, string>((v.contacts ?? []).map((c: any) => [c.wa_id, c.profile?.name]));
      for (const m of v.messages) {
        const texto =
          m.type === "text" ? m.text?.body :
          m.type === "button" ? m.button?.text :
          m.type === "interactive" ? (m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title) :
          null;
        saida.push({
          phoneNumberId: v.metadata?.phone_number_id,
          de: m.from,
          nomePerfil: nomes.get(m.from) ?? null,
          waMessageId: m.id,
          timestamp: new Date(Number(m.timestamp) * 1000),
          tipo: m.type,
          texto: texto ?? null,
        });
      }
    }
  }
  return saida;
}

/** Texto livre só pode ser enviado até 24h depois da última mensagem do cliente. */
export function dentroDaJanela24h(ultimaMsgCliente: Date | null, agora: Date): boolean {
  return !!ultimaMsgCliente && agora.getTime() - ultimaMsgCliente.getTime() < 24 * 3_600_000;
}

export class WhatsApp {
  constructor(private token: string, private versao = "v23.0") {}

  private async post(phoneNumberId: string, corpo: object): Promise<any> {
    const r = await fetch(`https://graph.facebook.com/${this.versao}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", ...corpo }),
    });
    const json = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`WhatsApp API ${r.status}: ${JSON.stringify(json)}`);
    return json;
  }

  async enviarTexto(phoneNumberId: string, para: string, texto: string): Promise<string | undefined> {
    const r = await this.post(phoneNumberId, { to: para, type: "text", text: { body: texto, preview_url: false } });
    return r?.messages?.[0]?.id;
  }

  /** Mensagem de modelo (template) aprovado pela Meta: única forma de falar fora da janela de 24h. */
  async enviarTemplate(phoneNumberId: string, para: string, nome: string, parametros: string[]): Promise<string | undefined> {
    const r = await this.post(phoneNumberId, {
      to: para,
      type: "template",
      template: {
        name: nome,
        language: { code: "pt_BR" },
        components: parametros.length ? [{ type: "body", parameters: parametros.map((text) => ({ type: "text", text })) }] : [],
      },
    });
    return r?.messages?.[0]?.id;
  }

  /** Marca como lida e mostra "digitando..." enquanto a resposta é gerada. */
  async marcarLidaDigitando(phoneNumberId: string, waMessageId: string): Promise<void> {
    await this.post(phoneNumberId, { status: "read", message_id: waMessageId, typing_indicator: { type: "text" } }).catch((e) =>
      console.warn("[whatsapp] falha ao marcar como lida:", e.message),
    );
  }
}

/** Divide a resposta em mensagens curtas (um parágrafo por mensagem), como uma pessoa faria. */
export function dividirEmMensagens(texto: string, maxPartes = 4): string[] {
  const partes = texto.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (partes.length <= maxPartes) return partes;
  return [...partes.slice(0, maxPartes - 1), partes.slice(maxPartes - 1).join("\n\n")];
}
