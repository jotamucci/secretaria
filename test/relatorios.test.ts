import { describe, expect, it } from "vitest";
import { dentroDoExpediente, escala, graficoFunil, inicioDaSemana, resumir } from "../src/painel/relatorios.js";

const horarios = { "1": [["09:00", "12:00"], ["14:00", "18:00"]] } as Record<string, Array<[string, string]>>;

describe("relatórios", () => {
  it("expediente no fuso do escritório", () => {
    // segunda-feira, 15/12/2026, 10:00 em Brasília = 13:00 UTC
    expect(dentroDoExpediente(new Date("2026-12-14T13:00:00Z"), horarios, "-03:00")).toBe(true);
    expect(dentroDoExpediente(new Date("2026-12-14T15:30:00Z"), horarios, "-03:00")).toBe(false); // 12:30, almoço
    expect(dentroDoExpediente(new Date("2026-12-14T21:00:00Z"), horarios, "-03:00")).toBe(false); // 18:00, fechou
    expect(dentroDoExpediente(new Date("2026-12-13T13:00:00Z"), horarios, "-03:00")).toBe(false); // domingo
  });

  it("semana começa na segunda 00:00 local", () => {
    // domingo 20/12/2026 23:30 em Brasília pertence à semana de 14/12
    expect(inicioDaSemana(new Date("2026-12-21T02:30:00Z"), "-03:00").toISOString()).toBe("2026-12-14T03:00:00.000Z");
    expect(inicioDaSemana(new Date("2026-12-21T03:00:00Z"), "-03:00").toISOString()).toBe("2026-12-21T03:00:00.000Z");
  });

  it("eixo com números redondos", () => {
    expect(escala(0)).toEqual({ teto: 4, passo: 1 });
    expect(escala(16)).toEqual({ teto: 20, passo: 5 });
    expect(escala(3)).toEqual({ teto: 3, passo: 1 });
    expect(escala(137)).toEqual({ teto: 150, passo: 50 });
  });

  it("resume contatos, funil e horário de chegada", () => {
    const base = { fuso_offset: "-03:00", horarios, marcou: false, compareceu: false, entendido: false, status: "novo" };
    const semana = inicioDaSemana(new Date("2026-12-14T13:00:00Z"), "-03:00");
    const r = resumir(
      [
        { ...base, criado_em: new Date("2026-12-14T13:00:00Z"), primeira: new Date("2026-12-14T13:00:00Z") },
        { ...base, criado_em: new Date("2026-12-15T01:00:00Z"), primeira: new Date("2026-12-15T01:00:00Z"), entendido: true, marcou: true, status: "agendado" },
      ],
      [{ criado_em: new Date("2026-12-15T01:05:00Z") }],
      [semana],
      "-03:00",
    );
    expect(r.porSemana).toEqual([{ semana, contatos: 2, consultas: 1 }]);
    expect(r.fora).toBe(1);
    expect(r.porHora[10]).toEqual({ hora: 10, dentro: 1, fora: 0 });
    expect(r.porHora[22]).toEqual({ hora: 22, dentro: 0, fora: 1 });
    expect(r.funil.map((f) => f.n)).toEqual([2, 1, 1, 0, 0]);
  });

  it("escapa nomes nos gráficos", () => {
    expect(graficoFunil([{ etapa: "<b>x</b>", n: 1 }])).not.toContain("<b>x</b>");
  });
});
