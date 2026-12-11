// Peças de HTML do painel. Renderizado no servidor, sem build de front-end.

/** Escapa texto para HTML. Todo valor vindo do banco ou do usuário passa por aqui. */
export function h(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const CSS = `
:root{--fundo:#f6f7f9;--cartao:#fff;--texto:#1d2430;--suave:#667085;--borda:#e4e7ec;--primaria:#1f5eff;--ok:#12805c;--alerta:#b54708;--erro:#c01048}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--fundo);color:var(--texto)}
a{color:var(--primaria);text-decoration:none}a:hover{text-decoration:underline}
header{background:#111827;color:#fff;padding:0 24px;display:flex;align-items:center;gap:24px;height:56px}
header strong{font-size:16px}header nav{display:flex;gap:4px;flex:1}header nav a{color:#cbd5e1;padding:8px 12px;border-radius:8px}
header nav a.ativo,header nav a:hover{background:#1f2937;color:#fff;text-decoration:none}
header form button{background:none;border:1px solid #374151;color:#cbd5e1}
main{max-width:1100px;margin:24px auto;padding:0 24px}
h1{font-size:22px;margin:0 0 16px}h2{font-size:17px;margin:24px 0 12px}
.cartao{background:var(--cartao);border:1px solid var(--borda);border-radius:12px;padding:20px;margin-bottom:16px}
table{width:100%;border-collapse:collapse;background:var(--cartao);border:1px solid var(--borda);border-radius:12px;overflow:hidden}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--borda);vertical-align:top}th{font-size:13px;color:var(--suave);font-weight:600;background:#fafbfc}
tr:last-child td{border-bottom:none}
.selo{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;background:#eef2f6;color:#344054}
.selo.ok{background:#e7f6ef;color:var(--ok)}.selo.alerta{background:#fff4e5;color:var(--alerta)}.selo.erro{background:#fde8ee;color:var(--erro)}
.suave{color:var(--suave);font-size:13px}
.check{display:flex;gap:12px;align-items:flex-start;padding:12px 0;border-bottom:1px solid var(--borda)}.check:last-child{border-bottom:none}
.check .icone{font-size:18px;line-height:1.3}
label{display:block;font-weight:600;font-size:13px;margin:14px 0 4px}
input,textarea,select{width:100%;padding:9px 10px;border:1px solid #d0d5dd;border-radius:8px;font:inherit;background:#fff}
textarea{min-height:80px}input[type=checkbox]{width:auto;margin-right:6px}
.grade{display:grid;grid-template-columns:1fr 1fr;gap:0 20px}@media(max-width:700px){.grade{grid-template-columns:1fr}}
button,.botao{display:inline-block;background:var(--primaria);color:#fff;border:none;border-radius:8px;padding:9px 16px;font:inherit;font-weight:600;cursor:pointer}
button.secundario,.botao.secundario{background:#fff;color:var(--texto);border:1px solid #d0d5dd}
button.perigo{background:var(--erro)}
.acoes{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:16px}
.aviso{padding:12px 16px;border-radius:10px;margin-bottom:16px;background:#e7f6ef;color:var(--ok);border:1px solid #b7e4cf}
.aviso.erro{background:#fde8ee;color:var(--erro);border-color:#f7c1d0}
.conversa{display:flex;flex-direction:column;gap:8px;background:#efeae2;padding:16px;border-radius:12px;max-height:65vh;overflow-y:auto}
.bolha{max-width:75%;padding:8px 12px;border-radius:10px;background:#fff;white-space:pre-wrap;word-wrap:break-word}
.bolha.saida{align-self:flex-end;background:#d9fdd3}.bolha.humano{align-self:flex-end;background:#cfe3ff}
.bolha .meta{display:block;font-size:11px;color:var(--suave);margin-top:4px}
.filtros{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px}.filtros a{padding:6px 12px;border-radius:999px;border:1px solid var(--borda);background:#fff;color:var(--texto);font-size:13px}
.filtros a.ativo{background:var(--texto);color:#fff;border-color:var(--texto)}
.login{max-width:380px;margin:12vh auto}
`;

export function pagina(params: { titulo: string; ativo?: string; corpo: string; aviso?: { texto: string; erro?: boolean } | null; semMenu?: boolean }) {
  const itens: Array<[string, string]> = [
    ["inicio", "Início"],
    ["conversas", "Conversas"],
    ["leads", "Leads"],
    ["agenda", "Agenda"],
    ["escritorios", "Escritórios"],
  ];
  const menu = params.semMenu
    ? ""
    : `<header><strong>Secretária</strong><nav>${itens
        .map(([id, nome]) => `<a href="/painel${id === "inicio" ? "" : "/" + id}" class="${params.ativo === id ? "ativo" : ""}">${nome}</a>`)
        .join("")}</nav><form method="post" action="/painel/sair"><button class="secundario">Sair</button></form></header>`;
  const aviso = params.aviso ? `<div class="aviso ${params.aviso.erro ? "erro" : ""}">${h(params.aviso.texto)}</div>` : "";
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${h(params.titulo)} · Secretária</title><style>${CSS}</style></head><body>${menu}<main>${aviso}${params.corpo}</main></body></html>`;
}

const ROTULO_STATUS: Record<string, [string, string]> = {
  novo: ["Novo", ""],
  qualificado: ["Qualificado", "alerta"],
  agendado: ["Agendado", "ok"],
  cliente: ["Cliente", "ok"],
  perdido: ["Perdido", "erro"],
};

export function seloStatus(status: string) {
  const [nome, classe] = ROTULO_STATUS[status] ?? [status, ""];
  return `<span class="selo ${classe}">${h(nome)}</span>`;
}

export const STATUS_CONTATO = Object.keys(ROTULO_STATUS);
export const nomeStatus = (s: string) => ROTULO_STATUS[s]?.[0] ?? s;

/** "15/12/2026 14:30" no fuso do escritório (padrão: Brasília). */
export function dataHora(d: Date | string | null | undefined, offsetMin = -180): string {
  if (!d) return "-";
  const t = new Date(new Date(d).getTime() + offsetMin * 60_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(t.getUTCDate())}/${p(t.getUTCMonth() + 1)}/${t.getUTCFullYear()} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`;
}
