// Cálculo de horários livres. Funções puras (sem banco, sem rede): fáceis de testar.
//
// Limitação consciente: usamos um deslocamento fixo de fuso (ex.: "-03:00").
// O Brasil não tem horário de verão desde 2019, então isso basta para o MVP.

import type { Escritorio, Intervalo } from "./tipos.js";

const DIAS = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];

export function offsetEmMinutos(offset: string): number {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(offset);
  if (!m) throw new Error(`Fuso inválido: ${offset}`);
  const total = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === "-" ? -total : total;
}

/** Converte um instante para os campos de data/hora locais do escritório. */
function local(instante: Date, offsetMin: number) {
  const d = new Date(instante.getTime() + offsetMin * 60_000);
  return { ano: d.getUTCFullYear(), mes: d.getUTCMonth(), dia: d.getUTCDate(), semana: d.getUTCDay(), hora: d.getUTCHours(), min: d.getUTCMinutes() };
}

/** Cria o instante correspondente a uma data/hora local do escritório. */
function instanteLocal(ano: number, mes: number, dia: number, hhmm: string, offsetMin: number): Date {
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(Date.UTC(ano, mes, dia, h, m) - offsetMin * 60_000);
}

function sobrepoe(a: Intervalo, b: Intervalo): boolean {
  return a.inicio < b.fim && b.inicio < a.fim;
}

export function calcularHorariosLivres(params: {
  escritorio: Pick<Escritorio, "horarios" | "duracao_consulta_min" | "antecedencia_min_horas" | "fuso_offset">;
  ocupados: Intervalo[];
  agora: Date;
  aPartirDe: Date; // primeiro dia a considerar
  dias: number;
  limite?: number;
}): Date[] {
  const { escritorio, ocupados, agora, aPartirDe, dias } = params;
  const limite = params.limite ?? 12;
  const off = offsetEmMinutos(escritorio.fuso_offset);
  const duracaoMs = escritorio.duracao_consulta_min * 60_000;
  const minimo = new Date(agora.getTime() + escritorio.antecedencia_min_horas * 3_600_000);
  const base = local(aPartirDe, off);
  const livres: Date[] = [];

  for (let i = 0; i < dias && livres.length < limite; i++) {
    // Date.UTC normaliza dia 32 -> dia 1 do mês seguinte etc.
    const ref = local(new Date(Date.UTC(base.ano, base.mes, base.dia + i, 12) - off * 60_000), off);
    const janelas = escritorio.horarios[String(ref.semana)] ?? [];
    for (const [ini, fim] of janelas) {
      const fimJanela = instanteLocal(ref.ano, ref.mes, ref.dia, fim, off);
      for (
        let t = instanteLocal(ref.ano, ref.mes, ref.dia, ini, off);
        t.getTime() + duracaoMs <= fimJanela.getTime();
        t = new Date(t.getTime() + duracaoMs)
      ) {
        const slot = { inicio: t, fim: new Date(t.getTime() + duracaoMs) };
        if (slot.inicio < minimo) continue;
        if (ocupados.some((o) => sobrepoe(slot, o))) continue;
        livres.push(slot.inicio);
        if (livres.length >= limite) break;
      }
    }
  }
  return livres;
}

/** "terça-feira, 15/12 às 14:00" */
export function formatarDataHora(instante: Date, offset: string): string {
  const l = local(instante, offsetEmMinutos(offset));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${DIAS[l.semana]}, ${p(l.dia)}/${p(l.mes + 1)} às ${p(l.hora)}:${p(l.min)}`;
}

/** "14:00" no fuso do escritório. */
export function formatarHora(instante: Date, offset: string): string {
  const l = local(instante, offsetEmMinutos(offset));
  return `${String(l.hora).padStart(2, "0")}:${String(l.min).padStart(2, "0")}`;
}

/** ISO com o fuso do escritório: "2026-12-15T14:00:00-03:00" (o que o modelo vê e devolve). */
export function isoLocal(instante: Date, offset: string): string {
  const l = local(instante, offsetEmMinutos(offset));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${l.ano}-${p(l.mes + 1)}-${p(l.dia)}T${p(l.hora)}:${p(l.min)}:00${offset}`;
}

/** "2026-12-15" -> instante do meio-dia local desse dia. */
export function dataLocal(yyyyMmDd: string, offset: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(yyyyMmDd);
  if (!m) throw new Error(`Data inválida: ${yyyyMmDd}`);
  return instanteLocal(Number(m[1]), Number(m[2]) - 1, Number(m[3]), "12:00", offsetEmMinutos(offset));
}

/** "2026-12-15" + "14:30" no fuso do escritório -> instante. Recusa data ou hora inválida. */
export function instanteDeDataHora(yyyyMmDd: string, hhmm: string, offset: string): Date {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(yyyyMmDd ?? "");
  const t = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm ?? "");
  if (!d) throw new Error("Data inválida.");
  if (!t) throw new Error("Hora inválida.");
  const [ano, mes, dia] = [Number(d[1]), Number(d[2]) - 1, Number(d[3])];
  const r = instanteLocal(ano, mes, dia, hhmm, offsetEmMinutos(offset));
  // Recusa 31/02 e afins (Date.UTC normalizaria para março).
  if (local(r, offsetEmMinutos(offset)).dia !== dia) throw new Error("Data inválida.");
  return r;
}

/**
 * Prazo para o advogado aprovar um pedido de consulta: `minutos` contados só dentro do
 * expediente do escritório (pedido às 22h espera até a manhã seguinte). Nunca passa de
 * 30 min antes da consulta, para o cliente não ficar sem resposta até a hora marcada,
 * e dá pelo menos 15 min (ou até o início, se for antes).
 */
export function prazoAprovacao(params: {
  escritorio: Pick<Escritorio, "horarios" | "fuso_offset">;
  agora: Date;
  inicio: Date;
  minutos?: number;
}): Date {
  const { escritorio, agora, inicio } = params;
  const off = offsetEmMinutos(escritorio.fuso_offset);
  let restanteMs = (params.minutos ?? 30) * 60_000;
  const base = local(agora, off);
  let prazo: Date | null = null;
  for (let i = 0; i < 15 && !prazo; i++) {
    const ref = local(new Date(Date.UTC(base.ano, base.mes, base.dia + i, 12) - off * 60_000), off);
    for (const [ini, fim] of escritorio.horarios[String(ref.semana)] ?? []) {
      const a = Math.max(instanteLocal(ref.ano, ref.mes, ref.dia, ini, off).getTime(), agora.getTime());
      const b = instanteLocal(ref.ano, ref.mes, ref.dia, fim, off).getTime();
      if (a >= b) continue;
      if (restanteMs <= b - a) {
        prazo = new Date(a + restanteMs);
        break;
      }
      restanteMs -= b - a;
    }
  }
  const limite = inicio.getTime() - 30 * 60_000;
  const piso = Math.min(agora.getTime() + 15 * 60_000, inicio.getTime());
  return new Date(Math.max(Math.min(prazo?.getTime() ?? limite, limite), piso));
}
