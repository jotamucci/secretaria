// Relatórios do painel: números do atendimento e gráficos em SVG desenhados no servidor.
// Cores validadas para daltonismo e contraste (azul e bronze); o bronze fica abaixo de 3:1
// sobre o branco, por isso todo gráfico tem números visíveis e uma tabela com os valores.

import { h } from "./html.js";

export const COR = { azul: "#2f63c0", bronze: "#c9913f", grade: "#e6e8ee", eixo: "#6b7385", texto: "#1a2233" };

type Janelas = Record<string, Array<[string, string]>>;

export interface ContatoRelatorio {
  criado_em: Date;
  status: string;
  marcou: boolean;
  compareceu: boolean;
  entendido: boolean;
  /** Primeira mensagem do cliente (ou a criação do contato, se não houver). */
  primeira: Date;
  fuso_offset: string;
  horarios: Janelas;
}

const MIN = 60_000;
const p2 = (n: number) => String(n).padStart(2, "0");
function offsetMin(off: string) {
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(off ?? "-03:00");
  if (!m) return -180;
  return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}
const local = (d: Date, off: string) => new Date(d.getTime() + offsetMin(off) * MIN);

/** O instante cai dentro do expediente cadastrado do escritório? */
export function dentroDoExpediente(d: Date, horarios: Janelas, off: string) {
  const t = local(d, off);
  const hm = `${p2(t.getUTCHours())}:${p2(t.getUTCMinutes())}`;
  return (horarios?.[String(t.getUTCDay())] ?? []).some(([ini, fim]) => hm >= ini && hm < fim);
}

/** Segunda-feira 00:00 (no fuso dado) da semana do instante, como Date em UTC. */
export function inicioDaSemana(d: Date, off: string) {
  const t = local(d, off);
  const diasDesdeSegunda = (t.getUTCDay() + 6) % 7;
  const seg = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - diasDesdeSegunda);
  return new Date(seg - offsetMin(off) * MIN);
}

export function resumir(contatos: ContatoRelatorio[], consultas: Array<{ criado_em: Date }>, semanas: Date[], off: string) {
  const idx = (d: Date) => {
    const ini = inicioDaSemana(d, off).getTime();
    return semanas.findIndex((s) => s.getTime() === ini);
  };
  const porSemana = semanas.map((s) => ({ semana: s, contatos: 0, consultas: 0 }));
  for (const c of contatos) {
    const i = idx(c.criado_em);
    if (i >= 0) porSemana[i].contatos++;
  }
  for (const a of consultas) {
    const i = idx(a.criado_em);
    if (i >= 0) porSemana[i].consultas++;
  }
  const porHora = Array.from({ length: 24 }, (_, hora) => ({ hora, dentro: 0, fora: 0 }));
  let fora = 0;
  for (const c of contatos) {
    const dentro = dentroDoExpediente(c.primeira, c.horarios, c.fuso_offset);
    if (!dentro) fora++;
    const hora = local(c.primeira, c.fuso_offset).getUTCHours();
    porHora[hora][dentro ? "dentro" : "fora"]++;
  }
  const funil = [
    { etapa: "Entraram em contato", n: contatos.length },
    { etapa: "Caso entendido", n: contatos.filter((c) => c.entendido).length },
    { etapa: "Consulta marcada", n: contatos.filter((c) => c.marcou).length },
    { etapa: "Compareceram", n: contatos.filter((c) => c.compareceu).length },
    { etapa: "Viraram clientes", n: contatos.filter((c) => c.status === "cliente").length },
  ];
  return { porSemana, porHora, funil, fora, total: contatos.length, consultas: consultas.length };
}

// ---------------- Desenho ----------------

/** Teto "redondo" do eixo e o passo das marcas (1, 2, 5 × 10^n). */
export function escala(max: number, alvoMarcas = 4) {
  if (max <= 0) return { teto: 4, passo: 1 };
  const bruto = max / alvoMarcas;
  const mag = 10 ** Math.floor(Math.log10(bruto));
  const passo = [1, 2, 5, 10].map((m) => m * mag).find((p) => p >= bruto)!;
  const p = Math.max(1, passo);
  return { teto: Math.ceil(max / p) * p, passo: p };
}

/** Coluna com topo arredondado (4px) e base reta. */
function coluna(x: number, y: number, w: number, base: number, cor: string, titulo: string, raio = 4) {
  const alt = base - y;
  if (alt <= 0) return "";
  const r = Math.min(raio, w / 2, alt);
  const d = `M${x},${base} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${base} Z`;
  return `<path class="marca" d="${d}" fill="${cor}"><title>${h(titulo)}</title></path>`;
}

const fmt = (n: number) => n.toLocaleString("pt-BR");

function eixoY(teto: number, passo: number, y: (v: number) => number, x0: number, x1: number) {
  let s = "";
  for (let v = 0; v <= teto; v += passo) {
    s += `<line x1="${x0}" x2="${x1}" y1="${y(v)}" y2="${y(v)}" stroke="${COR.grade}" stroke-width="1"/>`;
    s += `<text x="${x0 - 8}" y="${y(v) + 4}" text-anchor="end" class="tick">${fmt(v)}</text>`;
  }
  return s;
}

function legenda(itens: Array<[string, string]>) {
  return `<div class="legenda">${itens.map(([cor, nome]) => `<span><i style="background:${cor}"></i>${h(nome)}</span>`).join("")}</div>`;
}

function tabela(cab: string[], linhas: Array<Array<string | number>>) {
  return `<details class="tabela-dados"><summary>Ver os números em tabela</summary><table><thead><tr>${cab.map((c) => `<th>${h(c)}</th>`).join("")}</tr></thead>
<tbody>${linhas.map((l) => `<tr>${l.map((v) => `<td>${typeof v === "number" ? fmt(v) : h(v)}</td>`).join("")}</tr>`).join("")}</tbody></table></details>`;
}

const rotuloSemana = (d: Date, off: string) => {
  const t = local(d, off);
  return `${p2(t.getUTCDate())}/${p2(t.getUTCMonth() + 1)}`;
};

/** Colunas agrupadas por semana: contatos novos e consultas marcadas. */
export function graficoSemanas(dados: Array<{ semana: Date; contatos: number; consultas: number }>, off: string) {
  const L = 1080, A = 280, esq = 40, dir = 12, topo = 18, base = A - 28;
  const max = Math.max(...dados.map((d) => Math.max(d.contatos, d.consultas)), 0);
  const { teto, passo } = escala(max);
  const y = (v: number) => base - (v / teto) * (base - topo);
  const faixa = (L - esq - dir) / dados.length;
  const larg = Math.min(24, (faixa - 12) / 2);
  const cada = Math.max(1, Math.ceil(dados.length / 13)); // rótulos do eixo sem amontoar
  let s = eixoY(teto, passo, y, esq, L - dir);
  dados.forEach((d, i) => {
    const cx = esq + faixa * i + faixa / 2;
    const rot = rotuloSemana(d.semana, off);
    s += coluna(cx - larg - 1, y(d.contatos), larg, base, COR.azul, `Semana de ${rot}: ${d.contatos} contatos novos`);
    s += coluna(cx + 1, y(d.consultas), larg, base, COR.bronze, `Semana de ${rot}: ${d.consultas} consultas marcadas`);
    if (i % cada === 0) s += `<text x="${cx}" y="${A - 8}" text-anchor="middle" class="tick">${rot}</text>`;
  });
  // destaca o valor da última semana (a que o leitor procura)
  const u = dados[dados.length - 1];
  if (u) {
    const cx = esq + faixa * (dados.length - 1) + faixa / 2;
    if (u.contatos) s += `<text x="${cx - larg / 2 - 1}" y="${y(u.contatos) - 6}" text-anchor="middle" class="valor">${u.contatos}</text>`;
    if (u.consultas) s += `<text x="${cx + larg / 2 + 1}" y="${y(u.consultas) - 6}" text-anchor="middle" class="valor">${u.consultas}</text>`;
  }
  return `${legenda([[COR.azul, "Contatos novos"], [COR.bronze, "Consultas marcadas pela assistente"]])}
<div class="rolagem"><svg viewBox="0 0 ${L} ${A}" class="grafico" role="img" aria-label="Contatos novos e consultas marcadas por semana">${s}</svg></div>
${tabela(["Semana (início)", "Contatos novos", "Consultas marcadas"], dados.map((d) => [rotuloSemana(d.semana, off), d.contatos, d.consultas]))}`;
}

/** Funil em barras horizontais, cada etapa com o número e o % de quem entrou em contato. */
export function graficoFunil(etapas: Array<{ etapa: string; n: number }>) {
  const total = etapas[0]?.n || 0;
  const L = 500, altBarra = 22, gap = 14, esq = 132, dir = 78;
  const A = etapas.length * (altBarra + gap);
  const max = Math.max(total, 1);
  let s = "";
  etapas.forEach((e, i) => {
    const y = i * (altBarra + gap) + 4;
    const w = ((L - esq - dir) * e.n) / max;
    const pct = total ? Math.round((e.n / total) * 100) : 0;
    s += `<text x="${esq - 10}" y="${y + 15}" text-anchor="end" class="rotulo">${h(e.etapa)}</text>`;
    s += `<rect x="${esq}" y="${y}" width="${L - esq - dir}" height="${altBarra}" rx="4" fill="#f1f3f7"/>`;
    if (w > 0) {
      const r = Math.min(4, w);
      s += `<path class="marca" d="M${esq},${y} H${esq + w - r} Q${esq + w},${y} ${esq + w},${y + r} V${y + altBarra - r} Q${esq + w},${y + altBarra} ${esq + w - r},${y + altBarra} H${esq} Z" fill="${COR.azul}"><title>${h(e.etapa)}: ${e.n} (${pct}%)</title></path>`;
    }
    s += `<text x="${L - dir + 8}" y="${y + 15}" class="valor">${fmt(e.n)}${i ? ` <tspan class="tick">· ${pct}%</tspan>` : ""}</text>`;
  });
  return `<svg viewBox="0 0 ${L} ${A}" class="grafico" role="img" aria-label="Funil do atendimento">${s}</svg>
${tabela(["Etapa", "Contatos", "% do total"], etapas.map((e) => [e.etapa, e.n, total ? `${Math.round((e.n / total) * 100)}%` : "-"]))}`;
}

/** Colunas empilhadas por hora do dia: dentro e fora do expediente. */
export function graficoHoras(dados: Array<{ hora: number; dentro: number; fora: number }>) {
  const L = 500, A = 230, esq = 30, dir = 6, topo = 12, base = A - 26;
  const max = Math.max(...dados.map((d) => d.dentro + d.fora), 0);
  const { teto, passo } = escala(max);
  const y = (v: number) => base - (v / teto) * (base - topo);
  const faixa = (L - esq - dir) / 24;
  const larg = Math.min(14, faixa - 4);
  let s = eixoY(teto, passo, y, esq, L - dir);
  dados.forEach((d, i) => {
    const x = esq + faixa * i + (faixa - larg) / 2;
    const rot = `${p2(d.hora)}h`;
    // parte de baixo (dentro) com base reta; parte de cima (fora) com o topo arredondado e 2px de respiro
    const yDentro = y(d.dentro);
    if (d.fora) s += coluna(x, y(d.dentro + d.fora), larg, d.dentro ? yDentro - 2 : base, COR.bronze, `${rot}: ${d.fora} fora do expediente`);
    if (d.dentro) s += coluna(x, yDentro, larg, base, COR.azul, `${rot}: ${d.dentro} dentro do expediente`, d.fora ? 0 : 4);
    if (i % 3 === 0) s += `<text x="${x + larg / 2}" y="${A - 8}" text-anchor="middle" class="tick">${rot}</text>`;
  });
  return `${legenda([[COR.azul, "Dentro do expediente"], [COR.bronze, "Fora do expediente"]])}
<svg viewBox="0 0 ${L} ${A}" class="grafico" role="img" aria-label="Horário da primeira mensagem de cada contato">${s}</svg>
${tabela(["Hora", "Dentro do expediente", "Fora do expediente"], dados.filter((d) => d.dentro + d.fora).map((d) => [`${p2(d.hora)}h`, d.dentro, d.fora]))}`;
}

export const CSS_RELATORIOS = `
.grafico{width:100%;height:auto;display:block;overflow:visible}
.grafico .tick{font-size:12px;fill:${COR.eixo};font-variant-numeric:tabular-nums}
.grafico .valor{font-size:13px;font-weight:600;fill:${COR.texto}}
.grafico .rotulo{font-size:13px;fill:${COR.texto}}
.grafico .marca{transition:opacity .12s}.grafico .marca:hover{opacity:.75}
.legenda{display:flex;gap:6px 18px;flex-wrap:wrap;font-size:13px;color:#4a5263;margin:-4px 0 10px}
.legenda span{display:inline-flex;align-items:center;gap:7px}.legenda i{width:12px;height:12px;border-radius:3px;display:inline-block}
.rolagem{overflow-x:auto}@media(max-width:700px){.rolagem .grafico{min-width:720px}}
.tabela-dados{margin-top:10px}.tabela-dados summary{cursor:pointer;color:var(--suave);font-size:13px}
.tabela-dados table{margin-top:10px;box-shadow:none}.tabela-dados th,.tabela-dados td{padding:7px 12px;font-variant-numeric:tabular-nums}
.indicadores{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-bottom:18px}@media(max-width:900px){.indicadores{grid-template-columns:repeat(2,1fr)}}
.indicador{background:#fff;border:1px solid var(--borda);border-radius:var(--raio);padding:16px 18px;box-shadow:var(--sombra)}
.indicador span{display:block;color:var(--suave);font-size:13px}
.indicador b{display:block;font-size:30px;line-height:1.15;font-weight:600;color:var(--tinta);margin:4px 0 2px}
.indicador small{font-size:12.5px;color:var(--suave)}.indicador small.sobe{color:var(--ok)}.indicador small.desce{color:var(--erro)}
.barra-filtros{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:18px}
.barra-filtros select{width:auto;padding:7px 10px}
.duas-colunas{display:grid;grid-template-columns:1fr 1fr;gap:18px}@media(max-width:1100px){.duas-colunas{grid-template-columns:1fr}}
`;
