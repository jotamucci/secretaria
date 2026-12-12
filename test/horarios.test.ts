import { describe, expect, it } from "vitest";
import { calcularHorariosLivres, formatarDataHora, isoLocal, prazoAprovacao } from "../src/horarios.js";

const escritorio = {
  horarios: { "2": [["09:00", "12:00"]] as Array<[string, string]> }, // só terça de manhã
  duracao_consulta_min: 60,
  antecedencia_min_horas: 2,
  fuso_offset: "-03:00",
};

describe("calcularHorariosLivres", () => {
  // Segunda, 14/12/2026, 10:00 em Brasília
  const agora = new Date("2026-12-14T10:00:00-03:00");

  it("gera horários dentro do expediente, no fuso do escritório", () => {
    const livres = calcularHorariosLivres({ escritorio, ocupados: [], agora, aPartirDe: agora, dias: 7 });
    expect(livres.map((d) => isoLocal(d, "-03:00"))).toEqual([
      "2026-12-15T09:00:00-03:00",
      "2026-12-15T10:00:00-03:00",
      "2026-12-15T11:00:00-03:00",
    ]);
  });

  it("remove horários ocupados, inclusive sobreposição parcial", () => {
    const ocupados = [{ inicio: new Date("2026-12-15T09:30:00-03:00"), fim: new Date("2026-12-15T10:15:00-03:00") }];
    const livres = calcularHorariosLivres({ escritorio, ocupados, agora, aPartirDe: agora, dias: 7 });
    expect(livres.map((d) => isoLocal(d, "-03:00"))).toEqual(["2026-12-15T11:00:00-03:00"]);
  });

  it("respeita a antecedência mínima", () => {
    const tercaCedo = new Date("2026-12-15T08:30:00-03:00");
    const livres = calcularHorariosLivres({ escritorio, ocupados: [], agora: tercaCedo, aPartirDe: tercaCedo, dias: 1 });
    expect(livres.map((d) => isoLocal(d, "-03:00"))).toEqual(["2026-12-15T11:00:00-03:00"]);
  });

  it("atravessa virada de mês", () => {
    const fimDoMes = new Date("2026-12-28T10:00:00-03:00"); // segunda
    const livres = calcularHorariosLivres({ escritorio, ocupados: [], agora: fimDoMes, aPartirDe: fimDoMes, dias: 10, limite: 6 });
    expect(livres.map((d) => isoLocal(d, "-03:00").slice(0, 10))).toEqual([
      "2026-12-29", "2026-12-29", "2026-12-29", "2027-01-05", "2027-01-05", "2027-01-05",
    ]);
  });
});

describe("formatarDataHora", () => {
  it("formata em português no fuso do escritório", () => {
    expect(formatarDataHora(new Date("2026-12-15T17:00:00Z"), "-03:00")).toBe("terça-feira, 15/12 às 14:00");
  });
});

describe("prazoAprovacao (30 min contados só no expediente)", () => {
  const esc = { horarios: { "1": [["09:00", "12:00"], ["14:00", "18:00"]], "2": [["09:00", "18:00"]] } as any, fuso_offset: "-03:00" };
  const longe = new Date("2026-12-22T15:00:00-03:00");
  const iso = (d: Date) => isoLocal(d, "-03:00");
  const prazo = (agora: string, inicio = longe) => iso(prazoAprovacao({ escritorio: esc, agora: new Date(agora), inicio }));

  it("no expediente: 30 min corridos", () => {
    expect(prazo("2026-12-14T10:00:00-03:00")).toBe("2026-12-14T10:30:00-03:00");
  });
  it("atravessa o intervalo do almoço", () => {
    expect(prazo("2026-12-14T11:50:00-03:00")).toBe("2026-12-14T14:20:00-03:00");
  });
  it("pedido à noite espera a manhã seguinte", () => {
    expect(prazo("2026-12-14T22:00:00-03:00")).toBe("2026-12-15T09:30:00-03:00");
  });
  it("fim de semana (sem expediente) pula para o próximo dia útil", () => {
    expect(prazo("2026-12-19T10:00:00-03:00")).toBe("2026-12-21T09:30:00-03:00"); // sábado -> segunda
  });
  it("nunca passa de 30 min antes da consulta, mas dá ao menos 15 min", () => {
    expect(prazo("2026-12-14T22:00:00-03:00", new Date("2026-12-15T09:00:00-03:00"))).toBe("2026-12-15T08:30:00-03:00");
    expect(prazo("2026-12-14T10:00:00-03:00", new Date("2026-12-14T10:40:00-03:00"))).toBe("2026-12-14T10:15:00-03:00");
    expect(prazo("2026-12-14T10:00:00-03:00", new Date("2026-12-14T10:10:00-03:00"))).toBe("2026-12-14T10:10:00-03:00");
  });
});
