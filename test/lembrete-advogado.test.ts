// Lembrete ao advogado antes da consulta: regras puras, push e arquivos do PWA (sem banco).

import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { deveRodarFollowups, textoLembreteAdvogado } from "../src/followups.js";
import { lerFormularioEscritorio } from "../src/painel/formulario.js";
import { caminhoPublicoPwa, iconePng, manifesto, serviceWorker } from "../src/painel/pwa.js";
import { lerInscricao, Push } from "../src/push.js";

const MIN = 60_000;

describe("deveRodarFollowups", () => {
  const t0 = 1_000_000_000_000;
  it("respeita o intervalo normal", () => {
    expect(deveRodarFollowups(t0 + 26 * MIN, t0, 25 * MIN, null)).toBe(true);
    expect(deveRodarFollowups(t0 + 10 * MIN, t0, 25 * MIN, null)).toBe(false);
  });
  it("antecipa só quando um lembrete ao advogado já venceu", () => {
    expect(deveRodarFollowups(t0 + 10 * MIN, t0, 25 * MIN, t0 + 9 * MIN)).toBe(true);
    expect(deveRodarFollowups(t0 + 10 * MIN, t0, 25 * MIN, t0 + 11 * MIN)).toBe(false);
  });
});

describe("textoLembreteAdvogado", () => {
  const inicio = new Date("2026-12-15T17:00:00Z"); // 14:00 em -03:00
  it("monta título e corpo", () => {
    const t = textoLembreteAdvogado({ minutos: 15, inicio, fuso: "-03:00", nome: "Maria", waId: "551199", area: "trabalhista", modalidade: "presencial", resumo: null });
    expect(t).toEqual({ titulo: "Consulta em 15 min (14:00): Maria", corpo: "Presencial · trabalhista." });
  });
  it("sem nome usa o telefone e corta resumo longo", () => {
    const t = textoLembreteAdvogado({ minutos: 5, inicio, fuso: "-03:00", nome: null, waId: "551199", area: null, modalidade: "online", resumo: "x".repeat(300) });
    expect(t.titulo).toBe("Consulta em 5 min (14:00): +551199");
    expect(t.corpo.length).toBeLessThan(200);
    expect(t.corpo.endsWith("...")).toBe(true);
  });
});

describe("formulário: antecedência do lembrete", () => {
  const base = {
    nome: "Souza", advogado_nome: "Dra. Ana", areas_atuacao: "trabalhista", atende_online: "on", duracao_consulta_min: "60",
    antecedencia_min_horas: "2", retomar_bot_horas: "12", dia_1: "09:00-18:00", ativo: "on",
  };
  it("padrão 15, aceita 0 (desligado), recusa fora do limite", () => {
    expect(lerFormularioEscritorio(base).lembrete_advogado_min).toBe(15);
    expect(lerFormularioEscritorio({ ...base, lembrete_advogado_min: "0" }).lembrete_advogado_min).toBe(0);
    expect(lerFormularioEscritorio({ ...base, lembrete_advogado_min: "30" }).lembrete_advogado_min).toBe(30);
    expect(() => lerFormularioEscritorio({ ...base, lembrete_advogado_min: "300" })).toThrow(/Lembrete ao advogado/);
    expect(() => lerFormularioEscritorio({ ...base, lembrete_advogado_min: "-1" })).toThrow(/Lembrete ao advogado/);
  });
});

describe("Push", () => {
  const sub = (n: number) => ({ endpoint: `https://push.example/${n}`, p256dh: "p", auth: "a" });
  function poolFalso(subs: Array<{ endpoint: string; p256dh: string; auth: string }>) {
    const removidos: string[] = [];
    const config = new Map<string, string>();
    const pool: any = {
      query: async (sql: string, params: any[] = []) => {
        if (sql.startsWith("SELECT endpoint")) return { rows: subs };
        if (sql.startsWith("DELETE FROM push_inscricoes")) { removidos.push(params[0]); return { rows: [] }; }
        if (sql.startsWith("INSERT INTO configuracoes")) { if (!config.has("vapid")) config.set("vapid", params[0]); return { rows: [] }; }
        if (sql.startsWith("SELECT valor")) return { rows: [{ valor: config.get("vapid") }] };
        throw new Error("sql inesperado: " + sql);
      },
    };
    return { pool, removidos, config };
  }

  it("conta os aceitos, apaga inscrições expiradas e manda urgência alta com validade", async () => {
    const { pool, removidos } = poolFalso([sub(1), sub(2), sub(3)]);
    const chamadas: any[] = [];
    const push = new Push(pool, "https://painel.x", async (s, payload, op) => {
      chamadas.push({ s, payload: JSON.parse(payload), op });
      if (s.endpoint.endsWith("/2")) throw Object.assign(new Error("gone"), { statusCode: 410 });
      if (s.endpoint.endsWith("/3")) throw Object.assign(new Error("boom"), { statusCode: 500 });
    });
    const aceitos = await push.enviarParaTodos({ titulo: "T", corpo: "C", url: "/painel/conversas/1", tag: "consulta-1", validadeSeg: 600 });
    expect(aceitos).toBe(1);
    expect(removidos).toEqual(["https://push.example/2"]);
    expect(chamadas[0].payload).toEqual({ titulo: "T", corpo: "C", url: "/painel/conversas/1", tag: "consulta-1" });
    expect(chamadas[0].op).toMatchObject({ TTL: 600, urgency: "high", vapidDetails: { subject: "https://painel.x" } });
    expect(chamadas[0].op.vapidDetails.publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/);
  });

  it("gera as chaves VAPID uma vez e reaproveita", async () => {
    const { pool, config } = poolFalso([]);
    const a = await new Push(pool, "https://x").chavesVapid();
    const b = await new Push(pool, "https://x").chavesVapid();
    expect(a).toEqual(b);
    expect(JSON.parse(config.get("vapid")!).publica).toBe(a.publica);
  });

  it("sem aparelhos não envia nada", async () => {
    const { pool } = poolFalso([]);
    let chamou = false;
    expect(await new Push(pool, "https://x", async () => { chamou = true; }).enviarParaTodos({ titulo: "T", corpo: "C" })).toBe(0);
    expect(chamou).toBe(false);
  });

  it("valida a inscrição enviada pelo navegador", () => {
    expect(lerInscricao({ endpoint: "https://web.push.apple.com/abc", keys: { p256dh: "x", auth: "y" } })).not.toBeNull();
    expect(lerInscricao({ endpoint: "http://inseguro", keys: { p256dh: "x", auth: "y" } })).toBeNull();
    expect(lerInscricao({ endpoint: "https://x", keys: {} })).toBeNull();
    expect(lerInscricao(null)).toBeNull();
  });
});

describe("PWA", () => {
  it("ícone é um PNG válido do tamanho pedido", () => {
    const png = iconePng(180);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.readUInt32BE(16)).toBe(180);
    const idatTam = png.readUInt32BE(33);
    expect(png.subarray(37, 41).toString()).toBe("IDAT");
    expect(inflateSync(png.subarray(41, 41 + idatTam)).length).toBe(180 * (1 + 180 * 3));
  });
  it("manifesto e service worker", () => {
    const m = JSON.parse(manifesto("Data Vênia"));
    expect(m).toMatchObject({ display: "standalone", start_url: "/painel", scope: "/painel" });
    const sw = serviceWorker("Data Vênia");
    expect(sw).toContain("showNotification");
    expect(sw).toContain("notificationclick");
  });
  it("só os arquivos do PWA ficam fora do login", () => {
    expect(caminhoPublicoPwa("/painel/sw.js")).toBe(true);
    expect(caminhoPublicoPwa("/painel/manifest.webmanifest")).toBe(true);
    expect(caminhoPublicoPwa("/painel/icone-192.png?v=1")).toBe(true);
    expect(caminhoPublicoPwa("/painel/push/inscrever")).toBe(false);
    expect(caminhoPublicoPwa("/painel/sw.js/../conversas")).toBe(false);
    expect(caminhoPublicoPwa("/painel")).toBe(false);
  });
});
