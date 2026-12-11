// Peças de HTML do painel. Renderizado no servidor, sem build de front-end.

import { headPwa } from "./pwa.js";
import { CSS_RELATORIOS } from "./relatorios.js";

/** Nome do produto exibido no painel. Para trocar a marca, mude só aqui. */
export const MARCA = { nome: "Data Vênia", sigla: "DV" };

/** Escapa texto para HTML. Todo valor vindo do banco ou do usuário passa por aqui. */
export function h(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Ícones de traço (24x24), desenhados para o painel.
const ICONES: Record<string, string> = {
  inicio: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/>',
  conversas: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
  leads: '<path d="M16 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1"/><circle cx="9" cy="7" r="3.5"/><path d="M22 19v-1a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>',
  agenda: '<rect x="3" y="4.5" width="18" height="16.5" rx="2"/><path d="M3 9.5h18M8 2.5v4M16 2.5v4"/>',
  escritorios: '<path d="M3 21h18M5 21V8l7-5 7 5v13M9 21v-6h6v6"/>',
  relatorios: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  sair: '<path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H3"/>',
  relogio: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  local: '<path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  video: '<rect x="2.5" y="6" width="13" height="12" rx="2"/><path d="m15.5 10.5 6-3.5v10l-6-3.5"/>',
  mais: '<path d="M12 5v14M5 12h14"/>',
  seta: '<path d="M15 18l-6-6 6-6"/>',
  envio: '<path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"/>',
};
export function icone(nome: string, tamanho = 18): string {
  return `<svg class="ic" width="${tamanho}" height="${tamanho}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONES[nome] ?? ""}</svg>`;
}

const CSS = `
:root{
  --tinta:#14213d;--tinta-2:#1d2d50;--bronze:#a8834a;--bronze-claro:#f4ecdf;
  --fundo:#f5f6f8;--cartao:#fff;--texto:#1a2233;--suave:#6b7385;--borda:#e6e8ee;--borda-forte:#d3d7e0;
  --ok:#0f7a55;--ok-f:#e6f4ee;--alerta:#a15c07;--alerta-f:#fdf3e3;--erro:#b42344;--erro-f:#fbe9ed;--info:#2f4f9e;--info-f:#e9eefb;
  --raio:14px;--sombra:0 1px 2px rgba(20,33,61,.05),0 4px 16px rgba(20,33,61,.05)}
*{box-sizing:border-box}html,body{height:100%}
body{margin:0;font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--fundo);color:var(--texto);-webkit-font-smoothing:antialiased}
a{color:var(--info);text-decoration:none}a:hover{text-decoration:underline}
.ic{flex:none}
.marca{display:flex;align-items:center;gap:10px;color:#fff}
.marca .selo-marca{width:34px;height:34px;border-radius:9px;background:linear-gradient(145deg,var(--bronze),#8a6a36);display:grid;place-items:center;font:600 14px Georgia,"Times New Roman",serif;letter-spacing:.5px;color:#fff}
.marca .nome{font:600 17px Georgia,"Times New Roman",serif;letter-spacing:.2px}
/* Estrutura */
.app{display:grid;grid-template-columns:236px minmax(0,1fr);min-height:100vh}
aside{background:var(--tinta);color:#c9d1e3;padding:22px 14px;display:flex;flex-direction:column;gap:24px;position:sticky;top:0;height:100vh}
aside nav{display:flex;flex-direction:column;gap:2px}
aside nav a{display:flex;align-items:center;gap:11px;padding:9px 12px;border-radius:10px;color:#c9d1e3;font-weight:500}
aside nav a:hover{background:var(--tinta-2);color:#fff;text-decoration:none}
aside nav a.ativo{background:#fff;color:var(--tinta)}
aside nav a.ativo .ic{color:var(--bronze)}
aside .rodape{margin-top:auto}
aside .rodape button{width:100%;display:flex;align-items:center;gap:11px;background:none;border:1px solid #2c3d63;color:#c9d1e3;padding:9px 12px;border-radius:10px;font:inherit;cursor:pointer}
aside .rodape button:hover{background:var(--tinta-2);color:#fff}
main{padding:28px 36px 48px;max-width:1280px;width:100%;min-width:0}
.topo{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;margin-bottom:22px;flex-wrap:wrap}
.topo h1{font:600 26px/1.2 Georgia,"Times New Roman",serif;margin:0;color:var(--tinta)}
.topo p{margin:4px 0 0;color:var(--suave)}
h1{font:600 24px/1.25 Georgia,"Times New Roman",serif;margin:0 0 18px;color:var(--tinta)}
h2{font-size:16px;margin:0 0 14px;color:var(--tinta)}
@media(max-width:860px){.app{grid-template-columns:minmax(0,1fr)}aside{position:static;height:auto;flex-direction:row;align-items:center;overflow-x:auto;padding:12px}aside nav{flex-direction:row}aside .rodape{margin:0}aside .marca .nome{display:none}main{padding:20px}}
/* Componentes */
.cartao{background:var(--cartao);border:1px solid var(--borda);border-radius:var(--raio);padding:22px;margin-bottom:18px;box-shadow:var(--sombra)}
.cartao h2:first-child{margin-top:0}
.numeros{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-bottom:18px}@media(max-width:900px){.numeros{grid-template-columns:repeat(2,1fr)}}
.numero{background:#fff;border:1px solid var(--borda);border-radius:var(--raio);padding:16px 18px;box-shadow:var(--sombra);color:var(--texto)}
.numero:hover{text-decoration:none;border-color:var(--borda-forte)}
.numero b{display:block;font:600 28px/1.1 Georgia,serif;color:var(--tinta)}.numero span{color:var(--suave);font-size:13px}
table{width:100%;border-collapse:separate;border-spacing:0;background:var(--cartao);border:1px solid var(--borda);border-radius:var(--raio);overflow:hidden;box-shadow:var(--sombra)}
th,td{text-align:left;padding:12px 14px;border-bottom:1px solid var(--borda);vertical-align:middle}
th{font-size:12px;letter-spacing:.04em;text-transform:uppercase;color:var(--suave);font-weight:600;background:#fafbfc}
tr:last-child td{border-bottom:none}tbody tr:hover td{background:#fbfcfd}
.selo{display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:999px;font-size:12px;font-weight:600;background:#eef0f4;color:#3b4456;white-space:nowrap}
.selo::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.7}
.selo.ok{background:var(--ok-f);color:var(--ok)}.selo.alerta{background:var(--alerta-f);color:var(--alerta)}.selo.erro{background:var(--erro-f);color:var(--erro)}.selo.info{background:var(--info-f);color:var(--info)}
.suave{color:var(--suave);font-size:13px}
.pessoa{display:flex;align-items:center;gap:11px;min-width:0}.pessoa div{min-width:0}
.avatar{width:36px;height:36px;border-radius:50%;display:grid;place-items:center;font-weight:600;font-size:13px;flex:none;color:#fff}
.check{display:flex;gap:14px;align-items:flex-start;padding:14px 0;border-bottom:1px solid var(--borda)}.check:last-child{border-bottom:none}
.check .marcador{width:26px;height:26px;border-radius:50%;display:grid;place-items:center;flex:none;font-size:14px;font-weight:700}
.check .marcador.ok{background:var(--ok-f);color:var(--ok)}.check .marcador.erro{background:var(--erro-f);color:var(--erro)}.check .marcador.alerta{background:var(--alerta-f);color:var(--alerta)}
/* Formulários */
label{display:block;font-weight:600;font-size:13px;margin:14px 0 6px;color:#2b3446}
input,textarea,select{width:100%;padding:10px 12px;border:1px solid var(--borda-forte);border-radius:10px;font:inherit;background:#fff;color:var(--texto);transition:border-color .15s,box-shadow .15s}
input:focus,textarea:focus,select:focus{outline:none;border-color:var(--tinta);box-shadow:0 0 0 3px rgba(20,33,61,.12)}
input::placeholder,textarea::placeholder{color:#a0a7b6}
input.segredo:not(:placeholder-shown){-webkit-text-security:disc}
textarea{min-height:90px;resize:vertical}
.caixa{display:flex;align-items:center;gap:9px;font-weight:500;margin:14px 0 0;cursor:pointer}.caixa input{width:18px;height:18px;margin:0;accent-color:var(--tinta)}
.ajuda{color:var(--suave);font-size:12.5px;margin-top:5px}
.grade{display:grid;grid-template-columns:1fr 1fr;gap:0 22px}@media(max-width:760px){.grade{grid-template-columns:1fr}}
.grade.larga{grid-template-columns:1.4fr 1fr}@media(max-width:960px){.grade.larga{grid-template-columns:1fr}}
.secao{display:grid;grid-template-columns:240px 1fr;gap:28px;padding:26px 0;border-bottom:1px solid var(--borda)}.secao:first-child{padding-top:4px}.secao:last-of-type{border-bottom:none}
.secao .titulo{display:flex;gap:12px}.secao .n{width:28px;height:28px;border-radius:50%;background:var(--bronze-claro);color:var(--bronze);display:grid;place-items:center;font-weight:700;font-size:13px;flex:none}
.secao .titulo h2{margin:2px 0 4px}.secao .titulo p{margin:0;color:var(--suave);font-size:13px}
.secao .campos label:first-child{margin-top:0}
@media(max-width:860px){.secao{grid-template-columns:1fr;gap:12px}}
.dias{border:1px solid var(--borda);border-radius:12px;overflow:hidden}
.dia{display:grid;grid-template-columns:110px 1fr;align-items:center;border-bottom:1px solid var(--borda);margin:0;font-weight:400}.dia:last-child{border-bottom:none}
.dia span{padding:0 14px;font-weight:600;font-size:13.5px;color:#2b3446}
.dia input{font-weight:400;border:none;border-left:1px solid var(--borda);border-radius:0;padding:12px 14px}
.dia input:focus{box-shadow:inset 0 0 0 2px var(--tinta)}
.dia input:placeholder-shown{background:#fafbfc}
/* Botões */
button,.botao{display:inline-flex;align-items:center;gap:8px;background:var(--tinta);color:#fff;border:1px solid var(--tinta);border-radius:10px;padding:10px 18px;font:inherit;font-weight:600;cursor:pointer;line-height:1.2}
button:hover,.botao:hover{background:var(--tinta-2);text-decoration:none}
button.secundario,.botao.secundario{background:#fff;color:var(--texto);border-color:var(--borda-forte)}
button.secundario:hover,.botao.secundario:hover{background:#f5f6f8}
button.pequeno,.botao.pequeno{padding:6px 11px;font-size:13px;border-radius:8px}
.acoes{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:18px}
.barra-salvar{position:sticky;bottom:0;background:linear-gradient(transparent,var(--fundo) 30%);padding:22px 0 6px;display:flex;gap:10px}
.aviso{display:flex;gap:10px;align-items:center;padding:12px 16px;border-radius:12px;margin-bottom:18px;background:var(--ok-f);color:var(--ok);border:1px solid #bfe3d2;font-weight:500}
.aviso.erro{background:var(--erro-f);color:var(--erro);border-color:#f2c3cf}
/* Conversa */
.conversa{display:flex;flex-direction:column;gap:8px;background:#efeae2;padding:18px;border-radius:var(--raio);max-height:68vh;overflow-y:auto;border:1px solid var(--borda)}
.bolha{max-width:78%;padding:8px 12px;border-radius:12px;background:#fff;white-space:pre-wrap;word-wrap:break-word;box-shadow:0 1px 1px rgba(0,0,0,.06)}
.bolha.saida{align-self:flex-end;background:#d9fdd3}.bolha.humano{align-self:flex-end;background:#dbe7ff}
.bolha .meta{display:block;font-size:11px;color:var(--suave);margin-top:3px;text-align:right}
.filtros{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:18px}
.filtros a{padding:7px 14px;border-radius:999px;border:1px solid var(--borda);background:#fff;color:var(--texto);font-size:13px;font-weight:500}
.filtros a:hover{text-decoration:none;border-color:var(--borda-forte)}.filtros a.ativo{background:var(--tinta);color:#fff;border-color:var(--tinta)}
/* Quadro de leads */
.quadro{display:grid;grid-template-columns:repeat(5,minmax(205px,1fr));gap:14px;overflow-x:auto;padding-bottom:6px}
.coluna{background:#eceef3;border-radius:var(--raio);padding:12px;min-height:200px}
.coluna header{display:flex;align-items:center;justify-content:space-between;padding:2px 4px 12px}
.coluna header strong{font-size:13.5px;color:var(--tinta)}.coluna header .qtd{font-size:12px;font-weight:700;background:#fff;color:var(--suave);border-radius:999px;padding:1px 9px}
.coluna .faixa{height:3px;border-radius:3px;margin:-2px 4px 12px}
.ficha{display:block;background:#fff;border:1px solid var(--borda);border-radius:12px;padding:12px 13px;margin-bottom:10px;color:var(--texto);box-shadow:0 1px 2px rgba(20,33,61,.04);transition:transform .12s,box-shadow .12s}
.ficha:hover{text-decoration:none;transform:translateY(-1px);box-shadow:0 6px 16px rgba(20,33,61,.08)}
.ficha .area{display:inline-block;margin-top:8px;font-size:12px;font-weight:600;color:var(--bronze);background:var(--bronze-claro);padding:2px 8px;border-radius:6px}
.ficha p{margin:8px 0 0;font-size:13px;color:#4a5263;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.ficha .rodape-ficha{display:flex;justify-content:space-between;align-items:flex-end;margin-top:10px;gap:6px}.ficha .rodape-ficha > span:first-child{display:flex;flex-wrap:wrap;gap:4px}.ficha .rodape-ficha .suave{white-space:nowrap;margin-left:auto}
.vazio{text-align:center;color:var(--suave);padding:28px 12px;font-size:13px}
.vazio .ic{color:#b4bac7;margin-bottom:6px}
/* Agenda */
.agenda{display:grid;grid-template-columns:1fr 330px;gap:22px;align-items:start}@media(max-width:1000px){.agenda{grid-template-columns:1fr}}
.dia-agenda{margin-bottom:22px}
.dia-agenda h3{font:600 13px/1 ui-sans-serif,system-ui,sans-serif;text-transform:uppercase;letter-spacing:.06em;color:var(--suave);margin:0 0 10px;display:flex;align-items:center;gap:8px}
.dia-agenda h3 .hoje{background:var(--bronze);color:#fff;padding:3px 8px;border-radius:6px;letter-spacing:.04em}
.consulta{display:grid;grid-template-columns:82px 1fr auto;gap:16px;align-items:center;background:#fff;border:1px solid var(--borda);border-left:4px solid var(--tinta);border-radius:12px;padding:14px 16px;margin-bottom:10px;box-shadow:var(--sombra)}
.consulta.passada{border-left-color:#c3c8d3;opacity:.85}.consulta.faltou{border-left-color:var(--erro)}.consulta.realizado{border-left-color:var(--ok)}
.consulta .hora{font:600 20px/1 Georgia,serif;color:var(--tinta)}.consulta .hora small{display:block;font:500 12px ui-sans-serif,system-ui;color:var(--suave);margin-top:4px}
.consulta .corpo{display:flex;flex-direction:column;gap:4px;min-width:0}
.consulta .detalhes{display:flex;gap:14px;color:var(--suave);font-size:13px;flex-wrap:wrap}.consulta .detalhes span{display:inline-flex;align-items:center;gap:5px}
.lista-lembretes .item{display:flex;gap:12px;padding:12px 0;border-bottom:1px solid var(--borda)}.lista-lembretes .item:last-child{border-bottom:none}
.lista-lembretes .quando{font-size:12px;color:var(--suave);white-space:nowrap;min-width:84px}
/* Login */
.login{display:grid;grid-template-columns:1.1fr 1fr;min-height:100vh}
.login .lado{background:var(--tinta);color:#c9d1e3;padding:48px;display:flex;flex-direction:column;justify-content:space-between;position:relative;overflow:hidden}
.login .lado::before,.login .lado::after{content:"";position:absolute;border-radius:50%;border:1px solid rgba(168,131,74,.22);pointer-events:none}.login .lado::after{right:-140px;bottom:-140px;width:420px;height:420px}.login .lado::before{right:-220px;bottom:-220px;width:580px;height:580px;border-color:rgba(168,131,74,.12)}
.login .lado h2{font:600 34px/1.2 Georgia,serif;color:#fff;max-width:440px;margin:0 0 16px}
.login .lado p{max-width:420px;margin:0;font-size:15.5px}
.login .lado ul{list-style:none;padding:0;margin:28px 0 0;display:grid;gap:12px}
.login .lado li{display:flex;gap:10px;align-items:center}.login .lado li .ic{color:var(--bronze)}
.login .form{display:grid;place-items:center;padding:32px}
.login .form > div{width:100%;max-width:360px}
.login .form h1{margin-bottom:6px}
@media(max-width:860px){.login{grid-template-columns:1fr}.login .lado{padding:28px;min-height:auto}.login .lado ul,.login .lado p{display:none}.login .lado h2{font-size:22px;margin:18px 0 0}}
`;

const ITENS_MENU: Array<[string, string]> = [
  ["inicio", "Início"],
  ["conversas", "Conversas"],
  ["leads", "Leads"],
  ["agenda", "Agenda"],
  ["relatorios", "Relatórios"],
  ["escritorios", "Escritórios"],
];

function marcaHtml() {
  return `<div class="marca"><div class="selo-marca">${h(MARCA.sigla)}</div><span class="nome">${h(MARCA.nome)}</span></div>`;
}

function documento(titulo: string, corpo: string) {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${h(titulo)} · ${h(MARCA.nome)}</title>${headPwa(MARCA.nome)}<style>${CSS}${CSS_RELATORIOS}</style></head><body>${corpo}</body></html>`;
}

export function pagina(params: { titulo: string; ativo?: string; corpo: string; aviso?: { texto: string; erro?: boolean } | null }) {
  const menu = ITENS_MENU.map(
    ([id, nome]) =>
      `<a href="/painel${id === "inicio" ? "" : "/" + id}" class="${params.ativo === id ? "ativo" : ""}">${icone(id)}<span>${nome}</span></a>`,
  ).join("");
  const aviso = params.aviso ? `<div class="aviso ${params.aviso.erro ? "erro" : ""}">${h(params.aviso.texto)}</div>` : "";
  return documento(
    params.titulo,
    `<div class="app"><aside>${marcaHtml()}<nav>${menu}</nav>
<form class="rodape" method="post" action="/painel/sair"><button>${icone("sair")}<span>Sair</span></button></form></aside>
<main>${aviso}${params.corpo}</main></div>`,
  );
}

/** Tela de login (sem menu). */
export function paginaLogin(aviso: { texto: string; erro?: boolean } | null) {
  return documento(
    "Entrar",
    `<div class="login">
  <div class="lado">${marcaHtml()}
    <div><h2>O atendimento do escritório, organizado do primeiro contato à consulta.</h2>
    <p>Acompanhe conversas, leads e consultas marcadas pela assistente virtual no WhatsApp.</p>
    <ul><li>${icone("conversas")}Conversas e transferências para o advogado</li><li>${icone("leads")}Leads organizados por situação</li><li>${icone("agenda")}Consultas e lembretes automáticos</li></ul></div>
    <span class="suave" style="color:#8792ab">Acesso restrito</span>
  </div>
  <div class="form"><div>
    <h1>Entrar</h1><p class="suave" style="margin:0 0 22px">Acesse o painel do escritório.</p>
    ${aviso ? `<div class="aviso ${aviso.erro ? "erro" : ""}">${h(aviso.texto)}</div>` : ""}
    <form method="post" action="/painel/login"><label for="senha">Senha</label>
    <input id="senha" name="senha" type="password" autofocus required autocomplete="current-password">
    <div class="ajuda">A senha é o valor de ADMIN_TOKEN cadastrado no servidor.</div>
    <div class="acoes"><button style="width:100%;justify-content:center">Entrar</button></div></form>
  </div></div>
</div>`,
  );
}

/** Cabeçalho de página com título, subtítulo e ações à direita. */
export function topo(titulo: string, subtitulo = "", acoes = "") {
  return `<div class="topo"><div><h1>${h(titulo)}</h1>${subtitulo ? `<p>${subtitulo}</p>` : ""}</div>${acoes ? `<div class="acoes" style="margin:0">${acoes}</div>` : ""}</div>`;
}

export function vazio(texto: string, ic = "conversas") {
  return `<div class="vazio">${icone(ic, 28)}<div>${h(texto)}</div></div>`;
}

const CORES_AVATAR = ["#14213d", "#2f4f9e", "#0f7a55", "#8a6a36", "#7a3b69", "#36606e", "#a15c07", "#4b5563"];
export function avatar(nome: string | null | undefined, semente: string | number = "", tamanho = 36) {
  const limpo = (nome ?? "").trim();
  const partes = limpo.split(/\s+/).filter(Boolean);
  const ini = partes.length ? (partes[0][0] + (partes.length > 1 ? partes[partes.length - 1][0] : "")).toUpperCase() : "?";
  const base = String(semente || limpo);
  let soma = 0;
  for (const c of base) soma = (soma * 31 + c.charCodeAt(0)) >>> 0;
  const extra = tamanho === 36 ? "" : `;width:${tamanho}px;height:${tamanho}px;font-size:${Math.round(tamanho / 2.9)}px`;
  return `<span class="avatar" style="background:${CORES_AVATAR[soma % CORES_AVATAR.length]}${extra}">${h(ini)}</span>`;
}

const ROTULO_STATUS: Record<string, [string, string, string]> = {
  novo: ["Novo", "info", "#2f4f9e"],
  qualificado: ["Qualificado", "alerta", "#a15c07"],
  agendado: ["Agendado", "ok", "#0f7a55"],
  cliente: ["Cliente", "ok", "#0f7a55"],
  perdido: ["Perdido", "erro", "#b42344"],
};

export function seloStatus(status: string) {
  const [nome, classe] = ROTULO_STATUS[status] ?? [status, ""];
  return `<span class="selo ${classe}">${h(nome)}</span>`;
}
export const corStatus = (s: string) => ROTULO_STATUS[s]?.[2] ?? "#6b7385";

export const STATUS_CONTATO = Object.keys(ROTULO_STATUS);
export const nomeStatus = (s: string) => ROTULO_STATUS[s]?.[0] ?? s;

function local(d: Date | string, offsetMin: number) {
  return new Date(new Date(d).getTime() + offsetMin * 60_000);
}
const p2 = (n: number) => String(n).padStart(2, "0");

/** "15/12/2026 14:30" no fuso do escritório (padrão: Brasília). */
export function dataHora(d: Date | string | null | undefined, offsetMin = -180): string {
  if (!d) return "-";
  const t = local(d, offsetMin);
  return `${p2(t.getUTCDate())}/${p2(t.getUTCMonth() + 1)}/${t.getUTCFullYear()} ${p2(t.getUTCHours())}:${p2(t.getUTCMinutes())}`;
}

/** "14:30" */
export function hora(d: Date | string, offsetMin = -180) {
  const t = local(d, offsetMin);
  return `${p2(t.getUTCHours())}:${p2(t.getUTCMinutes())}`;
}

/** Chave do dia local "2026-12-15" */
export function chaveDia(d: Date | string, offsetMin = -180) {
  const t = local(d, offsetMin);
  return `${t.getUTCFullYear()}-${p2(t.getUTCMonth() + 1)}-${p2(t.getUTCDate())}`;
}

const DIAS = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];
const MESES = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

/** "Hoje", "Amanhã", "Ontem" ou "quinta, 18 dez" */
export function rotuloDia(chave: string, agora = new Date(), offsetMin = -180) {
  const hoje = chaveDia(agora, offsetMin);
  const dia = (delta: number) => chaveDia(new Date(agora.getTime() + delta * 86_400_000), offsetMin);
  if (chave === hoje) return "Hoje";
  if (chave === dia(1)) return "Amanhã";
  if (chave === dia(-1)) return "Ontem";
  const [a, m, dd] = chave.split("-").map(Number);
  const sem = new Date(Date.UTC(a, m - 1, dd)).getUTCDay();
  return `${DIAS[sem]}, ${dd} ${MESES[m - 1]}`;
}

/** "há 5 min", "há 3 h", "ontem", "12/12" */
export function relativo(d: Date | string | null | undefined, agora = new Date(), offsetMin = -180) {
  if (!d) return "";
  const diff = agora.getTime() - new Date(d).getTime();
  if (diff < 60_000) return "agora";
  if (diff < 3_600_000) return `há ${Math.floor(diff / 60_000)} min`;
  if (diff < 86_400_000) return `há ${Math.floor(diff / 3_600_000)} h`;
  const t = local(d, offsetMin);
  return `${p2(t.getUTCDate())}/${p2(t.getUTCMonth() + 1)}`;
}
