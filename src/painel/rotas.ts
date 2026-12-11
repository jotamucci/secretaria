// Rotas do painel administrativo (/painel). Acesso único com a senha ADMIN_TOKEN.

import type Anthropic from "@anthropic-ai/sdk";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { MODELO } from "../agente.js";
import type { Banco, Pool } from "../db.js";
import { offsetEmMinutos } from "../horarios.js";
import type { Escritorio } from "../tipos.js";
import type { Uazapi } from "../uazapi.js";
import { DIAS_SEMANA, horariosParaTexto, lerFormularioEscritorio } from "./formulario.js";
import { dataHora, h, nomeStatus, pagina, seloStatus, STATUS_CONTATO } from "./html.js";
import { cookieSaida, criarCookie, LimiteTentativas, senhaConfere, sessaoValida } from "./sessao.js";

export interface DepsPainel {
  pool: Pool;
  banco: Banco;
  anthropic: Anthropic;
  adminToken: string;
  urlPublica: string;
  canalPara: (e: Escritorio) => Uazapi;
  /** Quando o agendador externo chamou /tarefas/followups pela última vez (desde que o servidor subiu). */
  ultimaChamadaAgendador: () => number | null;
}

type Req = FastifyRequest;
type Rep = FastifyReply;
const corpo = (req: Req) => (req.body ?? {}) as Record<string, string>;
const consulta = (req: Req) => (req.query ?? {}) as Record<string, string>;
const idParam = (req: Req) => Number((req.params as { id: string }).id);

function redirecionar(rep: Rep, url: string, aviso?: string, erro = false) {
  const sep = url.includes("?") ? "&" : "?";
  return rep.redirect(aviso ? `${url}${sep}${erro ? "erro" : "ok"}=${encodeURIComponent(aviso)}` : url, 303);
}
const avisoDe = (req: Req) => {
  const q = consulta(req);
  return q.erro ? { texto: q.erro, erro: true } : q.ok ? { texto: q.ok } : null;
};

export function registrarPainel(app: FastifyInstance, d: DepsPainel) {
  const seguro = d.urlPublica.startsWith("https://");
  const limite = new LimiteTentativas();
  const offsetDe = (e?: { fuso_offset?: string } | null) => offsetEmMinutos(e?.fuso_offset ?? "-03:00");

  // Formulários HTML chegam como application/x-www-form-urlencoded.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, texto, feito) =>
    feito(null, Object.fromEntries(new URLSearchParams(texto as string))),
  );

  // Exige login em tudo sob /painel, menos a tela de login.
  // Em POST, confere também a origem (proteção contra formulários de outros sites).
  app.addHook("onRequest", async (req, rep) => {
    if (!req.url.startsWith("/painel") || req.url.startsWith("/painel/login")) return;
    if (!sessaoValida(d.adminToken, req.headers.cookie)) return rep.redirect("/painel/login", 303);
    if (req.method === "POST") {
      const origem = req.headers.origin;
      if (origem && d.urlPublica && origem !== d.urlPublica) return rep.code(403).send("Origem não permitida");
    }
  });

  app.get("/", async (_req, rep) => rep.redirect("/painel", 303));

  // ---------------- Login ----------------
  app.get("/painel/login", async (req, rep) => {
    rep.type("text/html");
    return pagina({
      titulo: "Entrar",
      semMenu: true,
      aviso: avisoDe(req),
      corpo: `<div class="login cartao"><h1>Secretária · Painel</h1>
<form method="post" action="/painel/login"><label for="senha">Senha</label>
<input id="senha" name="senha" type="password" autofocus required>
<p class="suave">É o mesmo valor do ADMIN_TOKEN cadastrado no Render.</p>
<div class="acoes"><button>Entrar</button></div></form></div>`,
    });
  });

  app.post("/painel/login", async (req, rep) => {
    if (limite.bloqueado(req.ip)) return redirecionar(rep, "/painel/login", "Muitas tentativas. Espere 15 minutos.", true);
    if (!senhaConfere(corpo(req).senha ?? "", d.adminToken)) {
      limite.falhou(req.ip);
      return redirecionar(rep, "/painel/login", "Senha incorreta.", true);
    }
    limite.limpar(req.ip);
    rep.header("Set-Cookie", criarCookie(d.adminToken, seguro));
    return rep.redirect("/painel", 303);
  });

  app.post("/painel/sair", async (_req, rep) => {
    rep.header("Set-Cookie", cookieSaida(seguro));
    return rep.redirect("/painel/login", 303);
  });

  // ---------------- Início: checklist ----------------
  app.get("/painel", async (req, rep) => {
    type Item = { ok: boolean | null; titulo: string; detalhe: string };
    const itens: Item[] = [];

    try {
      await d.pool.query("SELECT 1");
      itens.push({ ok: true, titulo: "Banco de dados", detalhe: "Conectado." });
    } catch (e) {
      itens.push({ ok: false, titulo: "Banco de dados", detalhe: `Sem conexão: ${h((e as Error).message)}` });
    }

    const chave = process.env.ANTHROPIC_API_KEY ?? "";
    if (!chave || chave === "pendente") {
      itens.push({ ok: false, titulo: "Claude (Anthropic)", detalhe: "ANTHROPIC_API_KEY não cadastrada no Render." });
    } else {
      try {
        await d.anthropic.models.retrieve(MODELO);
        itens.push({ ok: true, titulo: "Claude (Anthropic)", detalhe: `Chave válida. Modelo: ${MODELO}.` });
      } catch (e) {
        const msg = (e as Error).message;
        const dica = /workspace/i.test(msg)
          ? " <b>Como resolver:</b> cadastre no Render a variável ANTHROPIC_WORKSPACE_ID com o ID do workspace (Console da Anthropic → Settings → Workspaces), ou crie uma chave nova escolhendo um workspace."
          : "";
        itens.push({ ok: false, titulo: "Claude (Anthropic)", detalhe: `A chave não funcionou: ${h(msg.slice(0, 300))}${dica}` });
      }
    }

    itens.push(
      d.urlPublica
        ? { ok: true, titulo: "Endereço público", detalhe: h(d.urlPublica) }
        : { ok: false, titulo: "Endereço público", detalhe: "Defina PUBLIC_URL no Render." },
    );

    const ultima = d.ultimaChamadaAgendador();
    itens.push(
      ultima && Date.now() - ultima < 30 * 60_000
        ? { ok: true, titulo: "Agendador (cron-job.org)", detalhe: `Última chamada: ${dataHora(new Date(ultima))}.` }
        : {
            ok: null,
            titulo: "Agendador (cron-job.org)",
            detalhe: ultima
              ? `Última chamada: ${dataHora(new Date(ultima))}. Há mais de 30 minutos: confira a tarefa no cron-job.org.`
              : "Nenhuma chamada desde que o servidor ligou. Se você acabou de abrir o painel, espere até 10 minutos.",
          },
    );

    const escritorios: Escritorio[] = (await d.pool.query("SELECT * FROM escritorios ORDER BY id").catch(() => ({ rows: [] }))).rows;
    if (!escritorios.length) {
      itens.push({ ok: false, titulo: "Escritório", detalhe: `Nenhum cadastrado. <a href="/painel/escritorios/novo">Cadastrar agora</a>.` });
    }
    for (const e of escritorios) {
      const titulo = `WhatsApp · ${h(e.nome)}`;
      if (!e.uazapi_url || !e.uazapi_token) {
        itens.push({ ok: false, titulo, detalhe: `Faltam a URL e o token da Uazapi. <a href="/painel/escritorios/${e.id}">Preencher</a>.` });
        continue;
      }
      try {
        const canal = d.canalPara(e);
        const st = await canal.status();
        const whs = await canal.webhooks().catch(() => []);
        const nosso = whs.find((w) => w.enabled !== false && e.webhook_segredo && w.url?.includes(e.webhook_segredo));
        if (!st.conectado) {
          itens.push({ ok: false, titulo, detalhe: `Número desconectado (${h(st.estado)}). Reconecte pelo QR code no painel da Uazapi.` });
        } else if (!nosso) {
          itens.push({ ok: false, titulo, detalhe: `Número conectado${st.nomePerfil ? ` (${h(st.nomePerfil)})` : ""}, mas o webhook não aponta para este sistema. <a href="/painel/escritorios/${e.id}">Abrir e clicar em Conectar WhatsApp</a>.` });
        } else {
          itens.push({ ok: true, titulo, detalhe: `Conectado${st.nomePerfil ? ` (${h(st.nomePerfil)})` : ""} e recebendo mensagens.${e.ativo ? "" : " <b>Atenção: escritório desativado.</b>"}` });
        }
      } catch (err) {
        itens.push({ ok: false, titulo, detalhe: `Não consegui falar com a Uazapi: ${h((err as Error).message.slice(0, 200))}` });
      }
    }

    const icone = (ok: boolean | null) => (ok === true ? "✅" : ok === false ? "❌" : "⚠️");
    // Todo "detalhe" já é HTML: as partes dinâmicas são escapadas com h() ao montar cada item.
    const linhas = itens
      .map((i) => `<div class="check"><span class="icone">${icone(i.ok)}</span><div><strong>${i.titulo}</strong><div class="suave">${i.detalhe}</div></div></div>`)
      .join("");

    const n = (await d.pool
      .query(`SELECT
        (SELECT count(*) FROM contatos)::int contatos,
        (SELECT count(*) FROM contatos WHERE status IN ('novo','qualificado'))::int leads,
        (SELECT count(*) FROM agendamentos WHERE status='agendado' AND inicio > now())::int consultas,
        (SELECT count(*) FROM contatos WHERE bot_pausado)::int pausados`)
      .catch(() => ({ rows: [{}] }))).rows[0] as Record<string, number>;

    rep.type("text/html");
    return pagina({
      titulo: "Início",
      ativo: "inicio",
      aviso: avisoDe(req),
      corpo: `<h1>Início</h1>
<div class="cartao"><h2 style="margin-top:0">Situação do sistema</h2>${linhas}</div>
<div class="cartao"><h2 style="margin-top:0">Resumo</h2>
<p>${n.contatos ?? 0} contatos · <a href="/painel/leads">${n.leads ?? 0} leads em aberto</a> · <a href="/painel/agenda">${n.consultas ?? 0} consultas marcadas</a> · <a href="/painel/conversas?filtro=pausadas">${n.pausados ?? 0} conversas com a assistente pausada</a></p></div>`,
    });
  });

  // ---------------- Conversas e Leads ----------------
  async function listaContatos(req: Req, rep: Rep, modo: "conversas" | "leads") {
    const q = consulta(req);
    const filtro = q.filtro ?? (modo === "leads" ? "abertos" : "todas");
    const onde: string[] = [];
    if (modo === "leads") {
      if (filtro === "abertos") onde.push("c.status IN ('novo','qualificado')");
      else if (STATUS_CONTATO.includes(filtro)) onde.push(`c.status = '${filtro}'`); // valor validado contra a lista fixa
    } else if (filtro === "pausadas") onde.push("c.bot_pausado");
    else if (filtro === "urgentes") onde.push("c.urgente");

    const r = await d.pool.query(`
      SELECT c.*, e.nome AS escritorio, e.fuso_offset,
             u.texto AS ultimo_texto, u.autor AS ultimo_autor, u.criado_em AS ultimo_em
      FROM contatos c JOIN escritorios e ON e.id = c.escritorio_id
      LEFT JOIN LATERAL (SELECT texto, autor, criado_em FROM mensagens m WHERE m.contato_id = c.id ORDER BY criado_em DESC, id DESC LIMIT 1) u ON TRUE
      ${onde.length ? "WHERE " + onde.join(" AND ") : ""}
      ORDER BY u.criado_em DESC NULLS LAST LIMIT 300`);

    const opcoes: Array<[string, string]> =
      modo === "leads"
        ? [["abertos", "Em aberto"], ...STATUS_CONTATO.map((s) => [s, nomeStatus(s)] as [string, string]), ["todos", "Todos"]]
        : [["todas", "Todas"], ["pausadas", "Assistente pausada"], ["urgentes", "Urgentes"]];
    const filtros = opcoes.map(([v, n]) => `<a href="/painel/${modo}?filtro=${v}" class="${filtro === v ? "ativo" : ""}">${h(n)}</a>`).join("");
    const autor: Record<string, string> = { cliente: "Cliente", bot: "Assistente", humano: "Advogado", sistema: "Sistema" };

    const linhas = r.rows.length
      ? r.rows
          .map(
            (c) => `<tr>
  <td><a href="/painel/conversas/${c.id}"><strong>${h(c.nome ?? "Sem nome")}</strong></a><div class="suave">+${h(c.wa_id)}</div></td>
  <td>${seloStatus(c.status)}${c.urgente ? ' <span class="selo erro">Urgente</span>' : ""}${c.bot_pausado ? ' <span class="selo alerta">Pausada</span>' : ""}${c.opt_out ? ' <span class="selo">Não quer mensagens</span>' : ""}</td>
  <td>${modo === "leads" ? `${h(c.area_direito ?? "-")}<div class="suave">${h(c.resumo_caso ?? "")}</div>` : `<span class="suave">${h(autor[c.ultimo_autor] ?? "")}:</span> ${h((c.ultimo_texto ?? "").slice(0, 90))}`}</td>
  <td class="suave">${dataHora(c.ultimo_em, offsetDe(c))}<div>${h(c.escritorio)}</div></td></tr>`,
          )
          .join("")
      : `<tr><td colspan="4" class="suave">Nada por aqui ainda.</td></tr>`;

    rep.type("text/html");
    return pagina({
      titulo: modo === "leads" ? "Leads" : "Conversas",
      ativo: modo,
      aviso: avisoDe(req),
      corpo: `<h1>${modo === "leads" ? "Leads" : "Conversas"}</h1><div class="filtros">${filtros}</div>
<table><thead><tr><th>Contato</th><th>Situação</th><th>${modo === "leads" ? "Área e resumo" : "Última mensagem"}</th><th>Quando</th></tr></thead><tbody>${linhas}</tbody></table>`,
    });
  }
  app.get("/painel/conversas", (req, rep) => listaContatos(req, rep, "conversas"));
  app.get("/painel/leads", (req, rep) => listaContatos(req, rep, "leads"));

  app.get("/painel/conversas/:id", async (req, rep) => {
    const id = idParam(req);
    const c = (await d.pool.query("SELECT c.*, e.nome AS escritorio, e.fuso_offset FROM contatos c JOIN escritorios e ON e.id = c.escritorio_id WHERE c.id = $1", [id])).rows[0];
    if (!c) return redirecionar(rep, "/painel/conversas", "Contato não encontrado.", true);
    const off = offsetDe(c);
    const msgs = (await d.pool.query("SELECT autor, texto, criado_em FROM mensagens WHERE contato_id = $1 ORDER BY criado_em, id LIMIT 500", [id])).rows;
    const ags = (await d.pool.query("SELECT * FROM agendamentos WHERE contato_id = $1 ORDER BY inicio DESC LIMIT 20", [id])).rows;
    const nomes: Record<string, string> = { cliente: "Cliente", bot: "Assistente", humano: "Advogado", sistema: "Sistema" };
    const bolhas = msgs.length
      ? msgs
          .map((m) => `<div class="bolha ${m.autor === "cliente" ? "" : m.autor === "humano" ? "humano" : "saida"}">${h(m.texto)}<span class="meta">${nomes[m.autor] ?? m.autor} · ${dataHora(m.criado_em, off)}</span></div>`)
          .join("")
      : `<p class="suave">Sem mensagens.</p>`;
    const opcoesStatus = STATUS_CONTATO.map((s) => `<option value="${s}" ${c.status === s ? "selected" : ""}>${h(nomeStatus(s))}</option>`).join("");

    rep.type("text/html");
    return pagina({
      titulo: c.nome ?? "Conversa",
      ativo: "conversas",
      aviso: avisoDe(req),
      corpo: `<p><a href="/painel/conversas">← Conversas</a></p>
<h1>${h(c.nome ?? "Sem nome")} <span class="suave">+${h(c.wa_id)} · ${h(c.escritorio)}</span></h1>
<div class="grade">
  <div><div class="conversa" id="conversa">${bolhas}</div>
    <p class="suave">Para responder, use o WhatsApp do escritório no celular. Assim que o advogado escreve, a assistente para de responder nesta conversa.</p></div>
  <div>
    <div class="cartao"><h2 style="margin-top:0">Assistente nesta conversa</h2>
      ${c.bot_pausado
        ? `<p><span class="selo alerta">Pausada</span> ${h(c.motivo_pausa ?? "")}</p><form method="post" action="/painel/conversas/${c.id}/retomar"><button>Retomar assistente</button></form>`
        : `<p><span class="selo ok">Respondendo</span></p><form method="post" action="/painel/conversas/${c.id}/pausar"><button class="secundario">Pausar assistente</button></form>`}
    </div>
    <div class="cartao"><h2 style="margin-top:0">Ficha</h2>
      <form method="post" action="/painel/conversas/${c.id}/ficha">
        <label>Nome</label><input name="nome" value="${h(c.nome ?? "")}">
        <label>Situação</label><select name="status">${opcoesStatus}</select>
        <label>Área do direito</label><input name="area_direito" value="${h(c.area_direito ?? "")}">
        <label>Resumo</label><textarea name="resumo_caso">${h(c.resumo_caso ?? "")}</textarea>
        <label><input type="checkbox" name="urgente" ${c.urgente ? "checked" : ""}>Urgente</label>
        <p class="suave">${c.opt_out ? "Pediu para não receber mensagens de acompanhamento." : ""}</p>
        <div class="acoes"><button>Salvar ficha</button></div>
      </form></div>
    <div class="cartao"><h2 style="margin-top:0">Consultas</h2>${ags.length
      ? ags.map((a) => `<p>${dataHora(a.inicio, off)} · ${h(a.modalidade)} · <span class="selo ${a.status === "agendado" ? "ok" : ""}">${h(a.status)}</span></p>`).join("")
      : `<p class="suave">Nenhuma.</p>`}</div>
  </div>
</div>
<script>var c=document.getElementById('conversa');if(c)c.scrollTop=c.scrollHeight;</script>`,
    });
  });

  app.post("/painel/conversas/:id/pausar", async (req, rep) => {
    await d.banco.pausarBot(idParam(req), "pausada pelo painel");
    return redirecionar(rep, `/painel/conversas/${idParam(req)}`, "Assistente pausada nesta conversa.");
  });
  app.post("/painel/conversas/:id/retomar", async (req, rep) => {
    await d.banco.retomarBot(idParam(req));
    return redirecionar(rep, `/painel/conversas/${idParam(req)}`, "Assistente voltou a responder nesta conversa.");
  });
  app.post("/painel/conversas/:id/ficha", async (req, rep) => {
    const f = corpo(req);
    const status = STATUS_CONTATO.includes(f.status) ? (f.status as any) : undefined;
    await d.banco.atualizarLead(idParam(req), {
      nome: f.nome?.trim() || null,
      area_direito: f.area_direito?.trim() || null,
      resumo_caso: f.resumo_caso?.trim() || null,
      urgente: f.urgente === "on",
      status,
    } as any);
    return redirecionar(rep, `/painel/conversas/${idParam(req)}`, "Ficha salva.");
  });

  // ---------------- Agenda ----------------
  app.get("/painel/agenda", async (req, rep) => {
    const ags = (await d.pool.query(`
      SELECT a.*, c.nome, c.wa_id, c.id AS contato_id, e.nome AS escritorio, e.fuso_offset
      FROM agendamentos a JOIN contatos c ON c.id = a.contato_id JOIN escritorios e ON e.id = a.escritorio_id
      WHERE a.inicio > now() - interval '7 days' ORDER BY a.inicio LIMIT 300`)).rows;
    const fus = (await d.pool.query(`
      SELECT f.*, c.nome, c.wa_id, e.fuso_offset FROM followups f JOIN contatos c ON c.id = f.contato_id JOIN escritorios e ON e.id = f.escritorio_id
      WHERE f.status = 'pendente' ORDER BY f.executar_em LIMIT 100`)).rows;
    const tipos: Record<string, string> = { lembrete_consulta: "Lembrete de consulta", pos_consulta: "Pós-consulta", lead_sem_resposta: "Retorno de lead" };
    const passada = (a: any) => new Date(a.fim) < new Date();

    const linhasAg = ags.length
      ? ags.map((a) => `<tr><td>${dataHora(a.inicio, offsetDe(a))}</td>
  <td><a href="/painel/conversas/${a.contato_id}">${h(a.nome ?? "Sem nome")}</a><div class="suave">+${h(a.wa_id)} · ${h(a.escritorio)}</div></td>
  <td>${h(a.modalidade)}</td><td><span class="selo ${a.status === "agendado" ? "ok" : a.status === "faltou" ? "erro" : ""}">${h(a.status)}</span></td>
  <td>${a.status === "agendado" && passada(a)
    ? `<form method="post" action="/painel/agenda/${a.id}/status" style="display:flex;gap:6px"><button name="status" value="realizado" class="secundario">Compareceu</button><button name="status" value="faltou" class="secundario">Faltou</button></form>`
    : ""}</td></tr>`).join("")
      : `<tr><td colspan="5" class="suave">Nenhuma consulta nos últimos 7 dias nem marcada.</td></tr>`;
    const linhasFu = fus.length
      ? fus.map((f) => `<tr><td>${dataHora(f.executar_em, offsetDe(f))}</td><td>${h(tipos[f.tipo] ?? f.tipo)}</td><td><a href="/painel/conversas/${f.contato_id}">${h(f.nome ?? "+" + f.wa_id)}</a></td></tr>`).join("")
      : `<tr><td colspan="3" class="suave">Nenhuma mensagem programada.</td></tr>`;

    rep.type("text/html");
    return pagina({
      titulo: "Agenda",
      ativo: "agenda",
      aviso: avisoDe(req),
      corpo: `<h1>Agenda</h1>
<table><thead><tr><th>Quando</th><th>Cliente</th><th>Modalidade</th><th>Situação</th><th></th></tr></thead><tbody>${linhasAg}</tbody></table>
<h2>Mensagens programadas</h2>
<p class="suave">Lembretes e retornos que a assistente vai enviar. Podem sair até ~30 minutos depois do horário, por causa do plano gratuito.</p>
<table><thead><tr><th>Quando</th><th>Tipo</th><th>Para</th></tr></thead><tbody>${linhasFu}</tbody></table>`,
    });
  });

  app.post("/painel/agenda/:id/status", async (req, rep) => {
    const status = corpo(req).status;
    if (status !== "realizado" && status !== "faltou") return redirecionar(rep, "/painel/agenda", "Situação inválida.", true);
    await d.pool.query("UPDATE agendamentos SET status = $2 WHERE id = $1 AND status = 'agendado'", [idParam(req), status]);
    if (status === "faltou")
      await d.pool.query("UPDATE followups SET status = 'cancelado' WHERE agendamento_id = $1 AND status = 'pendente'", [idParam(req)]);
    return redirecionar(rep, "/painel/agenda", status === "faltou" ? "Marcado como falta (a mensagem pós-consulta foi cancelada)." : "Marcado como realizado.");
  });

  // ---------------- Escritórios ----------------
  app.get("/painel/escritorios", async (req, rep) => {
    const es: Escritorio[] = (await d.pool.query("SELECT * FROM escritorios ORDER BY id")).rows;
    const linhas = es.length
      ? es.map((e) => `<tr><td><a href="/painel/escritorios/${e.id}"><strong>${h(e.nome)}</strong></a><div class="suave">${h(e.advogado_nome)}</div></td>
  <td>${h(e.areas_atuacao)}</td><td>${e.ativo ? '<span class="selo ok">Ativo</span>' : '<span class="selo">Desativado</span>'}
  ${e.uazapi_url && e.uazapi_token ? "" : '<span class="selo erro">Sem WhatsApp</span>'}</td></tr>`).join("")
      : `<tr><td colspan="3" class="suave">Nenhum escritório cadastrado.</td></tr>`;
    rep.type("text/html");
    return pagina({
      titulo: "Escritórios",
      ativo: "escritorios",
      aviso: avisoDe(req),
      corpo: `<h1>Escritórios</h1><p><a class="botao" href="/painel/escritorios/novo">+ Novo escritório</a></p>
<table><thead><tr><th>Escritório</th><th>Áreas</th><th>Situação</th></tr></thead><tbody>${linhas}</tbody></table>`,
    });
  });

  function formularioEscritorio(e: Partial<Escritorio> | null, acao: string) {
    const v = (x: unknown) => h(x ?? "");
    const horarios = e?.horarios ?? { "1": [["09:00", "18:00"]], "2": [["09:00", "18:00"]], "3": [["09:00", "18:00"]], "4": [["09:00", "18:00"]], "5": [["09:00", "18:00"]] };
    const dias = DIAS_SEMANA.map(
      (nome, i) => `<div><label>${nome}</label><input name="dia_${i}" value="${v(horariosParaTexto(horarios as any, i))}" placeholder="fechado"></div>`,
    ).join("");
    return `<form method="post" action="${acao}">
<div class="cartao"><h2 style="margin-top:0">Escritório</h2><div class="grade">
  <div><label>Nome do escritório *</label><input name="nome" required value="${v(e?.nome)}" placeholder="Souza Advocacia"></div>
  <div><label>Nome do advogado (como a assistente vai chamar) *</label><input name="advogado_nome" required value="${v(e?.advogado_nome)}" placeholder="Dra. Ana Souza"></div>
  <div><label>Áreas de atuação *</label><input name="areas_atuacao" required value="${v(e?.areas_atuacao)}" placeholder="direito trabalhista e previdenciário"></div>
  <div><label>WhatsApp pessoal do advogado (recebe os alertas)</label><input name="advogado_whatsapp" value="${v(e?.advogado_whatsapp)}" placeholder="5511999999999"><div class="suave">Não use o mesmo número conectado na Uazapi.</div></div>
  <div><label>Endereço (deixe em branco se não atende presencial)</label><input name="endereco" value="${v(e?.endereco)}"></div>
  <div><label>&nbsp;</label><label style="font-weight:400"><input type="checkbox" name="atende_online" ${e?.atende_online !== false ? "checked" : ""}>Atende online (videochamada)</label></div>
</div></div>
<div class="cartao"><h2 style="margin-top:0">Agenda</h2>
  <p class="suave">Horários em que a assistente pode marcar consultas. Formato <b>09:00-12:00, 14:00-18:00</b>. Deixe em branco nos dias fechados.</p>
  <div class="grade">${dias}</div>
  <div class="grade">
    <div><label>Duração da consulta (minutos)</label><input name="duracao_consulta_min" type="number" value="${v(e?.duracao_consulta_min ?? 60)}"></div>
    <div><label>Antecedência mínima para marcar (horas)</label><input name="antecedencia_min_horas" type="number" value="${v(e?.antecedencia_min_horas ?? 2)}"></div>
    <div><label>Google Agenda (opcional: e-mail da agenda)</label><input name="google_calendar_id" value="${v(e?.google_calendar_id)}" placeholder="agenda-da-ana@gmail.com"></div>
  </div>
</div>
<div class="cartao"><h2 style="margin-top:0">Assistente</h2>
  <label>Instruções específicas deste escritório (opcional)</label>
  <textarea name="instrucoes_extras" placeholder="Ex.: A primeira consulta é gratuita. Não atendemos aos sábados em dezembro.">${v(e?.instrucoes_extras)}</textarea>
  <div class="grade"><div><label>Retomar assistente depois que o advogado parar de responder (horas)</label><input name="retomar_bot_horas" type="number" value="${v(e?.retomar_bot_horas ?? 12)}"></div>
  <div><label>&nbsp;</label><label style="font-weight:400"><input type="checkbox" name="ativo" ${e?.ativo !== false ? "checked" : ""}>Escritório ativo (a assistente responde)</label></div></div>
</div>
<div class="cartao"><h2 style="margin-top:0">WhatsApp (Uazapi)</h2><div class="grade">
  <div><label>URL do servidor da Uazapi</label><input name="uazapi_url" value="${v(e?.uazapi_url)}" placeholder="https://seuservidor.uazapi.com"></div>
  <div><label>Token da instância</label><input name="uazapi_token" type="password" autocomplete="off" placeholder="${e?.uazapi_token ? "já cadastrado (deixe em branco para manter)" : "cole o token da instância"}"></div>
</div></div>
<div class="acoes"><button>Salvar</button><a class="botao secundario" href="/painel/escritorios">Cancelar</a></div>
</form>`;
  }

  app.get("/painel/escritorios/novo", async (req, rep) => {
    rep.type("text/html");
    return pagina({ titulo: "Novo escritório", ativo: "escritorios", aviso: avisoDe(req), corpo: `<h1>Novo escritório</h1>${formularioEscritorio(null, "/painel/escritorios/novo")}` });
  });

  app.post("/painel/escritorios/novo", async (req, rep) => {
    let dados;
    try {
      dados = lerFormularioEscritorio(corpo(req));
    } catch (err) {
      rep.type("text/html");
      return pagina({ titulo: "Novo escritório", ativo: "escritorios", aviso: { texto: (err as Error).message, erro: true }, corpo: `<h1>Novo escritório</h1>${formularioEscritorio(formParaEscritorio(corpo(req)), "/painel/escritorios/novo")}` });
    }
    const r = await d.pool.query(
      `INSERT INTO escritorios (nome, advogado_nome, advogado_whatsapp, areas_atuacao, endereco, atende_online, duracao_consulta_min,
         antecedencia_min_horas, horarios, instrucoes_extras, uazapi_url, uazapi_token, google_calendar_id, retomar_bot_horas, ativo, webhook_segredo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [dados.nome, dados.advogado_nome, dados.advogado_whatsapp, dados.areas_atuacao, dados.endereco, dados.atende_online, dados.duracao_consulta_min,
       dados.antecedencia_min_horas, JSON.stringify(dados.horarios), dados.instrucoes_extras, dados.uazapi_url, dados.uazapi_token ?? null,
       dados.google_calendar_id, dados.retomar_bot_horas, dados.ativo, randomBytes(24).toString("hex")],
    );
    return redirecionar(rep, `/painel/escritorios/${r.rows[0].id}`, "Escritório cadastrado. Agora clique em Conectar WhatsApp.");
  });

  app.get("/painel/escritorios/:id", async (req, rep) => {
    const e: Escritorio | undefined = (await d.pool.query("SELECT * FROM escritorios WHERE id = $1", [idParam(req)])).rows[0];
    if (!e) return redirecionar(rep, "/painel/escritorios", "Escritório não encontrado.", true);
    const podeConectar = !!(e.uazapi_url && e.uazapi_token);
    rep.type("text/html");
    return pagina({
      titulo: e.nome,
      ativo: "escritorios",
      aviso: avisoDe(req),
      corpo: `<p><a href="/painel/escritorios">← Escritórios</a></p><h1>${h(e.nome)}</h1>
<div class="cartao"><h2 style="margin-top:0">Conectar WhatsApp</h2>
<p class="suave">Faz a Uazapi enviar as mensagens deste número para o sistema. Use depois de conectar o número pelo QR code no painel da Uazapi, e sempre que trocar a URL ou o token.</p>
${podeConectar
  ? `<form method="post" action="/painel/escritorios/${e.id}/conectar"><button>Conectar WhatsApp</button></form>`
  : `<p><span class="selo erro">Preencha a URL e o token da Uazapi abaixo e salve primeiro.</span></p>`}</div>
${formularioEscritorio(e, `/painel/escritorios/${e.id}`)}`,
    });
  });

  app.post("/painel/escritorios/:id", async (req, rep) => {
    const id = idParam(req);
    let dados;
    try {
      dados = lerFormularioEscritorio(corpo(req));
    } catch (err) {
      return redirecionar(rep, `/painel/escritorios/${id}`, (err as Error).message, true);
    }
    await d.pool.query(
      `UPDATE escritorios SET nome=$2, advogado_nome=$3, advogado_whatsapp=$4, areas_atuacao=$5, endereco=$6, atende_online=$7,
         duracao_consulta_min=$8, antecedencia_min_horas=$9, horarios=$10, instrucoes_extras=$11, uazapi_url=$12,
         uazapi_token=COALESCE($13, uazapi_token), google_calendar_id=$14, retomar_bot_horas=$15, ativo=$16,
         webhook_segredo=COALESCE(webhook_segredo, $17)
       WHERE id=$1`,
      [id, dados.nome, dados.advogado_nome, dados.advogado_whatsapp, dados.areas_atuacao, dados.endereco, dados.atende_online,
       dados.duracao_consulta_min, dados.antecedencia_min_horas, JSON.stringify(dados.horarios), dados.instrucoes_extras, dados.uazapi_url,
       dados.uazapi_token ?? null, dados.google_calendar_id, dados.retomar_bot_horas, dados.ativo, randomBytes(24).toString("hex")],
    );
    return redirecionar(rep, `/painel/escritorios/${id}`, "Alterações salvas.");
  });

  app.post("/painel/escritorios/:id/conectar", async (req, rep) => {
    const id = idParam(req);
    if (!d.urlPublica) return redirecionar(rep, `/painel/escritorios/${id}`, "Defina PUBLIC_URL no Render antes de conectar.", true);
    await d.pool.query("UPDATE escritorios SET webhook_segredo = COALESCE(webhook_segredo, $2) WHERE id = $1", [id, randomBytes(24).toString("hex")]);
    const e: Escritorio = (await d.pool.query("SELECT * FROM escritorios WHERE id = $1", [id])).rows[0];
    try {
      const canal = d.canalPara(e);
      await canal.configurarWebhook(`${d.urlPublica}/webhook/uazapi/${e.webhook_segredo}`);
      const st = await canal.status().catch(() => null);
      const extra = st && !st.conectado ? " Atenção: o número aparece desconectado na Uazapi; conecte pelo QR code." : "";
      return redirecionar(rep, `/painel/escritorios/${id}`, `WhatsApp conectado ao sistema. Mande uma mensagem de teste de outro celular.${extra}`);
    } catch (err) {
      return redirecionar(rep, `/painel/escritorios/${id}`, `Não consegui configurar: ${(err as Error).message.slice(0, 300)}`, true);
    }
  });
}

/** Reconstrói os valores digitados para reexibir o formulário após um erro. */
function formParaEscritorio(f: Record<string, string>): Partial<Escritorio> {
  const horarios: Record<string, Array<[string, string]>> = {};
  DIAS_SEMANA.forEach((_, i) => {
    const t = (f[`dia_${i}`] ?? "").trim();
    if (t) horarios[String(i)] = t.split(",").map((p) => p.trim().split("-") as [string, string]);
  });
  return {
    nome: f.nome, advogado_nome: f.advogado_nome, advogado_whatsapp: f.advogado_whatsapp, areas_atuacao: f.areas_atuacao,
    endereco: f.endereco, atende_online: f.atende_online === "on", duracao_consulta_min: Number(f.duracao_consulta_min) || 60,
    antecedencia_min_horas: Number(f.antecedencia_min_horas) || 2, horarios, instrucoes_extras: f.instrucoes_extras,
    uazapi_url: f.uazapi_url, google_calendar_id: f.google_calendar_id, retomar_bot_horas: Number(f.retomar_bot_horas) || 12,
    ativo: f.ativo === "on",
  };
}
