import { describe, expect, it } from "vitest";
import { dividirEmMensagens, extrairMensagem, normalizarChatId } from "../src/uazapi.js";

const evento = (message: object) => ({ EventType: "messages", message, chat: {} });

describe("extrairMensagem", () => {
  it("lê mensagem de texto de cliente", () => {
    const m = extrairMensagem(evento({
      messageid: "3EB0A1", chatid: "5511988887777@s.whatsapp.net", fromMe: false, isGroup: false,
      messageType: "Conversation", text: " Oi, fui demitida ", messageTimestamp: 1765800000000,
    }));
    expect(m).toMatchObject({
      chatId: "5511988887777", waMessageId: "3EB0A1", tipo: "texto", texto: "Oi, fui demitida",
      doProprioNumero: false, enviadaPelaApi: false, grupo: false,
    });
    expect(m!.timestamp.toISOString()).toBe("2025-12-15T12:00:00.000Z"); // timestamp em milissegundos
  });

  it("áudio vira mídia sem texto", () => {
    const m = extrairMensagem(evento({ messageid: "x", chatid: "55119@s.whatsapp.net", messageType: "AudioMessage", text: "" }));
    expect(m).toMatchObject({ tipo: "midia", texto: null, tipoOriginal: "AudioMessage" });
  });

  it("marca mensagem do próprio número, eco da API e grupo", () => {
    expect(extrairMensagem(evento({ messageid: "1", chatid: "55@s.whatsapp.net", fromMe: true, text: "ok", messageType: "Conversation" })))
      .toMatchObject({ doProprioNumero: true, enviadaPelaApi: false });
    expect(extrairMensagem(evento({ messageid: "2", chatid: "55@s.whatsapp.net", fromMe: true, wasSentByApi: true, text: "ok" })))
      .toMatchObject({ enviadaPelaApi: true });
    expect(extrairMensagem(evento({ messageid: "3", chatid: "1203630@g.us", text: "oi" }))).toMatchObject({ grupo: true });
  });

  it("ignora outros eventos e payloads incompletos", () => {
    expect(extrairMensagem({ EventType: "connection", instance: {} })).toBeNull();
    expect(extrairMensagem({ EventType: "messages", message: { text: "sem ids" } })).toBeNull();
    expect(extrairMensagem(null)).toBeNull();
  });
});

describe("normalizarChatId", () => {
  it("tira o sufixo de contato e mantém outros formatos", () => {
    expect(normalizarChatId("5511999999999@s.whatsapp.net")).toBe("5511999999999");
    expect(normalizarChatId("123456789@lid")).toBe("123456789@lid");
  });
});

describe("dividirEmMensagens", () => {
  it("um parágrafo por mensagem, juntando o excesso na última", () => {
    expect(dividirEmMensagens("a\n\nb\n\n\nc\n\nd\n\ne")).toEqual(["a", "b", "c", "d\n\ne"]);
  });
});
