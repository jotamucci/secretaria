import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assinaturaValida, dentroDaJanela24h, dividirEmMensagens, extrairMensagens } from "../src/whatsapp.js";

describe("assinaturaValida", () => {
  const corpo = Buffer.from('{"a":1}');
  const assinatura = "sha256=" + createHmac("sha256", "segredo").update(corpo).digest("hex");
  it("aceita assinatura correta", () => expect(assinaturaValida(corpo, assinatura, "segredo")).toBe(true));
  it("recusa segredo errado", () => expect(assinaturaValida(corpo, assinatura, "outro")).toBe(false));
  it("recusa sem cabeçalho", () => expect(assinaturaValida(corpo, undefined, "segredo")).toBe(false));
  it("recusa cabeçalho malformado", () => expect(assinaturaValida(corpo, "sha256=zz", "segredo")).toBe(false));
});

describe("extrairMensagens", () => {
  it("lê texto e mídia e ignora status de entrega", () => {
    const payload = {
      entry: [{ changes: [
        { value: { metadata: { phone_number_id: "PN1" }, contacts: [{ wa_id: "5511", profile: { name: "Maria" } }],
          messages: [
            { from: "5511", id: "wamid.1", timestamp: "1765800000", type: "text", text: { body: "Oi" } },
            { from: "5511", id: "wamid.2", timestamp: "1765800001", type: "audio", audio: {} },
          ] } },
        { value: { metadata: { phone_number_id: "PN1" }, statuses: [{ id: "x", status: "read" }] } },
      ] }],
    };
    const msgs = extrairMensagens(payload);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({ phoneNumberId: "PN1", de: "5511", nomePerfil: "Maria", texto: "Oi", tipo: "text" });
    expect(msgs[1]).toMatchObject({ tipo: "audio", texto: null });
  });
});

describe("dentroDaJanela24h", () => {
  const agora = new Date("2026-12-15T12:00:00Z");
  it("dentro", () => expect(dentroDaJanela24h(new Date("2026-12-14T12:30:00Z"), agora)).toBe(true));
  it("fora", () => expect(dentroDaJanela24h(new Date("2026-12-14T11:59:00Z"), agora)).toBe(false));
  it("sem mensagem do cliente", () => expect(dentroDaJanela24h(null, agora)).toBe(false));
});

describe("dividirEmMensagens", () => {
  it("um parágrafo por mensagem, juntando o excesso na última", () => {
    expect(dividirEmMensagens("a\n\nb\n\n\nc\n\nd\n\ne")).toEqual(["a", "b", "c", "d\n\ne"]);
  });
});
