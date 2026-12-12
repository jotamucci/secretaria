// Rotas do painel administrativo (/painel). Acesso único com a senha ADMIN_TOKEN.

import type Anthropic from "@anthropic-ai/sdk";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { MODELO } from "../agente.js";
import type { Banco, Pool } from "../db.js";
import { offsetEmMinutos } from "../horarios.js";
import { AgendaBanco, type EventoExterno } from "../calendario.js";
import { lerFormularioConsulta, lerFormularioContato, marcarConsultaManual, salvarContatoManual } from "../consulta-manual.js";
import { aprovarPedido, encerrarPedido, MSG_NAO_CONFIRMADO_PADRAO } from "../pedidos.js";
import type { Agenda, Escritorio } from "../tipos.js";
import type { Uazapi } from "../uazapi.js";
import { DIAS_SEMANA, horariosParaTexto, lerFormularioEscritorio } from "./formulario.js";
import {
  avatar, chaveDia, corStatus, dataHora, h, hora, icone, MARCA, nomeStatus, pagina, paginaLogin, relativo, rotuloDia,
  seloStatus, STATUS_CONTATO, topo, vazio,
} from "./html.js";
import type { Push } from "../push.js";
import { lerInscricao } from "../push.js";
import { caminhoPublicoPwa, cartaoNotificacoes, iconePng, manifesto, serviceWorker, TAMANHOS_ICONE } from "./pwa.js";
import { graficoFunil, graficoHoras, graficoSemanas, inicioDaSemana, resumir } from "./relatorios.js";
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
  /** Situação da integração com o Google Agenda (conta de serviço). */
  google?: { email: string | null; erro: string | null; testar: (calendarId: string) => Promise<void> };
  /** Notificações push do painel instalado no celular (null sem PUBLIC_URL https). */
  push?: Push | null;
  /** Agenda de cada escritório (Google + banco). Sem ela, o painel usa só as consultas do banco. */
  agendaPara?: (e: Escritorio) => Agenda;
  /** Compromissos do Google Agenda do escritório, para mostrar na Agenda (null se o escritório não usa Google). */
  eventosGoogle?: (e: Escritorio, de: Date, ate: Date) => Promise<EventoExterno[]> | null;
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
  // O navegador pode preencher sozinho o campo do token com a senha salva do painel.
  // Esse valor nunca é um token da Uazapi: é descartado e o token atual é mantido.
  const semSenhaDoPainel = <T extends { uazapi_token?: string }>(dados: T): T => {
    if (dados.uazapi_token && senhaConfere(dados.uazapi_token, d.adminToken)) delete dados.uazapi_token;
    return dados;
  };
  const offsetDe = (e?: { fuso_offset?: string } | null) => offsetEmMinutos(e?.fuso_offset ?? "-03:00");

  // Formulários HTML chegam como application/x-www-form-urlencoded.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, texto, feito) =>
    feito(null, Object.fromEntries(new URLSearchParams(texto as string))),
  );

  // Exige login em tudo sob /painel, menos a tela de login.
  // Em POST, confere também a origem (proteção contra formulários de outros sites).
  app.addHook("onRequest", async (req, rep) => {
    if (!req.url.startsWith("/painel") || req.url.startsWith("/painel/login") || caminhoPublicoPwa(req.url)) return;
    if (!sessaoValida(d.adminToken, req.headers.cookie)) return rep.redirect("/painel/login", 303);
    if (req.method === "POST") {
      const origem = req.headers.origin;
      if (origem && d.urlPublica && origem !== d.urlPublica) return rep.code(403).send("Origem não permitida");
    }
  });

  app.get("/", async (_req, rep) => rep.redirect("/painel", 303));

  // ---------------- App na tela inicial (PWA) e push ----------------
  app.get("/painel/manifest.webmanifest", async (_req, rep) => rep.type("application/manifest+json").send(manifesto(MARCA.nome)));
  app.get("/painel/sw.js", async (_req, rep) =>
    rep
      .type("text/javascript")
      .header("Cache-Control", "no-cache")
      .header("Service-Worker-Allowed", "/painel") // escopo "/painel" inclui a própria página inicial do painel
      .send(serviceWorker(MARCA.nome)),
  );
  const icones = new Map<number, Buffer>();
  for (const lado of TAMANHOS_ICONE) {
    app.get(`/painel/icone-${lado}.png`, async (_req, rep) => {
      if (!icones.has(lado)) icones.set(lado, iconePng(lado));
      return rep.type("image/png").header("Cache-Control", "public, max-age=86400").send(icones.get(lado));
    });
  }
  app.post("/painel/push/inscrever", async (req, rep) => {
    if (!d.push) return rep.code(503).send({ erro: "push indisponível" });
    const sub = lerInscricao(req.body);
    if (!sub) return rep.code(400).send({ erro: "inscrição inválida" });
    await d.push.inscrever(sub, String(req.headers["user-agent"] ?? "") || null);
    return { ok: true };
  });
  app.post("/painel/push/teste", async (_req, rep) => {
    if (!d.push) return rep.code(503).send({ erro: "push indisponível" });
    const aceitos = await d.push.enviarParaTodos({ titulo: "Teste de lembrete", corpo: "As notificações do painel estão funcionando.", tag: "teste", validadeSeg: 300 });
    return { ok: true, aceitos };
  });

  // ---------------- Login ----------------
  app.get("/painel/login", async (req, rep) => {
    rep.type("text/html");
    return paginaLogin(avisoDe(req));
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

    // Google Agenda (opcional): mostra o e-mail com quem compartilhar e testa o acesso a cada agenda.
    const g = d.google;
    const comAgenda = escritorios.filter((e) => e.google_calendar_id);
    if (g?.erro) {
      itens.push({ ok: false, titulo: "Google Agenda", detalhe: `A variável GOOGLE_SERVICE_ACCOUNT_JSON no Render está inválida: ${h(g.erro)}` });
    } else if (!g?.email) {
      itens.push(
        comAgenda.length
          ? { ok: false, titulo: "Google Agenda", detalhe: "Há escritório com Google Agenda preenchido, mas falta a variável GOOGLE_SERVICE_ACCOUNT_JSON no Render. Por enquanto a assistente só enxerga as consultas marcadas por ela." }
          : { ok: null, titulo: "Google Agenda", detalhe: "Não ligado. A assistente só enxerga as consultas que ela mesma marcou, não os outros compromissos do advogado." },
      );
    } else {
      const compartilhar = `Compartilhe a agenda com <b>${h(g.email)}</b>, permissão "Fazer alterações nos eventos".`;
      if (!comAgenda.length)
        itens.push({ ok: null, titulo: "Google Agenda", detalhe: `Credencial instalada. ${compartilhar} Depois preencha o campo Google Agenda no cadastro do escritório.` });
      for (const e of comAgenda) {
        const titulo = `Google Agenda · ${h(e.nome)}`;
        try {
          await g.testar(e.google_calendar_id!);
          itens.push({ ok: true, titulo, detalhe: `Acessando a agenda ${h(e.google_calendar_id)}: a assistente evita os compromissos do advogado e cria as consultas lá.` });
        } catch (err) {
          const msg = (err as Error).message;
          const apiDesligada = msg.match(/has not been used in project (\d+)|SERVICE_DISABLED/i);
          const naoCompartilhada = /notFound|not found|forbidden|403|404/i.test(msg);
          const projeto = apiDesligada?.[1] ?? "";
          itens.push({
            ok: false,
            titulo,
            detalhe: apiDesligada
              ? `A Google Calendar API não está ativada no projeto do Google Cloud${projeto ? ` (nº ${h(projeto)})` : ""}. <a href="https://console.cloud.google.com/apis/library/calendar-json.googleapis.com${projeto ? `?project=${h(projeto)}` : ""}" target="_blank" rel="noopener">Abrir e clicar em Ativar</a>; depois espere uns 5 minutos e recarregue esta página.`
              : naoCompartilhada
              ? `Sem acesso à agenda ${h(e.google_calendar_id)}. ${compartilhar} Confira também se o e-mail da agenda está certo.`
              : `Erro ao acessar a agenda: ${h(msg.slice(0, 200))}`,
          });
        }
      }
    }

    const marca = (ok: boolean | null) =>
      ok === true ? '<span class="marcador ok">✓</span>' : ok === false ? '<span class="marcador erro">✕</span>' : '<span class="marcador alerta">!</span>';
    // Todo "detalhe" já é HTML: as partes dinâmicas são escapadas com h() ao montar cada item.
    const linhas = itens
      .map((i) => `<div class="check">${marca(i.ok)}<div><strong>${i.titulo}</strong><div class="suave">${i.detalhe}</div></div></div>`)
      .join("");
    const problemas = itens.filter((i) => i.ok === false).length;

    const n = (await d.pool
      .query(`SELECT
        (SELECT count(*) FROM contatos)::int contatos,
        (SELECT count(*) FROM contatos WHERE status IN ('novo','qualificado'))::int leads,
        (SELECT count(*) FROM agendamentos WHERE status='agendado' AND inicio > now())::int consultas,
        (SELECT count(*) FROM contatos WHERE bot_pausado)::int pausados`)
      .catch(() => ({ rows: [{}] }))).rows[0] as Record<string, number>;

    const cartaoNumero = (href: string, valor: number | undefined, rotulo: string) =>
      `<a class="numero" href="${href}"><b>${valor ?? 0}</b><span>${rotulo}</span></a>`;

    rep.type("text/html");
    return pagina({
      titulo: "Início",
      ativo: "inicio",
      aviso: avisoDe(req),
      corpo: `${topo("Início", "Visão geral do atendimento e da saúde do sistema.")}
<div class="numeros">
  ${cartaoNumero("/painel/leads", n.leads, "leads em aberto")}
  ${cartaoNumero("/painel/agenda", n.consultas, "consultas marcadas")}
  ${cartaoNumero("/painel/conversas?filtro=pausadas", n.pausados, "conversas com a assistente pausada")}
  ${cartaoNumero("/painel/conversas", n.contatos, "contatos no total")}
</div>
<div class="cartao"><div style="display:flex;justify-content:space-between;align-items:center;gap:10px"><h2 style="margin:0">Situação do sistema</h2>
${problemas ? `<span class="selo erro">${problemas} ${problemas === 1 ? "item precisa" : "itens precisam"} de atenção</span>` : '<span class="selo ok">Tudo funcionando</span>'}</div>
<div style="margin-top:6px">${linhas}</div></div>
${cartaoNotificacoes({
  disponivel: !!d.push,
  aparelhos: d.push ? await d.push.quantidade().catch(() => 0) : 0,
  chavePublica: d.push ? (await d.push.chavesVapid().catch(() => null))?.publica ?? null : null,
})}`,
    });
  });

  // ---------------- Conversas ----------------
  const NOME_AUTOR: Record<string, string> = { cliente: "Cliente", bot: "Assistente", humano: "Advogado", sistema: "Sistema" };
  const CONSULTA_CONTATOS = (onde: string) => `
      SELECT c.*, e.nome AS escritorio, e.fuso_offset,
             u.texto AS ultimo_texto, u.autor AS ultimo_autor, u.criado_em AS ultimo_em
      FROM contatos c JOIN escritorios e ON e.id = c.escritorio_id
      LEFT JOIN LATERAL (SELECT texto, autor, criado_em FROM mensagens m WHERE m.contato_id = c.id ORDER BY criado_em DESC, id DESC LIMIT 1) u ON TRUE
      ${onde ? "WHERE " + onde : ""}
      ORDER BY u.criado_em DESC NULLS LAST, c.id DESC LIMIT 400`;

  const selosExtras = (c: any) =>
    `${c.urgente ? ' <span class="selo erro">Urgente</span>' : ""}${c.bot_pausado ? ' <span class="selo alerta">Pausada</span>' : ""}${c.opt_out ? ' <span class="selo">Não quer mensagens</span>' : ""}`;

  app.get("/painel/conversas", async (req, rep) => {
    const q = consulta(req);
    const filtro = q.filtro ?? "todas";
    const onde = filtro === "pausadas" ? "c.bot_pausado" : filtro === "urgentes" ? "c.urgente" : "";
    const r = await d.pool.query(CONSULTA_CONTATOS(onde));
    const opcoes: Array<[string, string]> = [["todas", "Todas"], ["pausadas", "Assistente pausada"], ["urgentes", "Urgentes"]];
    const filtros = opcoes.map(([v, n]) => `<a href="/painel/conversas?filtro=${v}" class="${filtro === v ? "ativo" : ""}">${h(n)}</a>`).join("");

    const linhas = r.rows
      .map(
        (c) => `<tr>
  <td><a href="/painel/conversas/${c.id}" class="pessoa">${avatar(c.nome, c.id)}<div><strong style="color:var(--texto)">${h(c.nome ?? "Sem nome")}</strong><div class="suave">+${h(c.wa_id)}</div></div></a></td>
  <td>${seloStatus(c.status)}${selosExtras(c)}</td>
  <td style="max-width:420px"><span class="suave">${h(NOME_AUTOR[c.ultimo_autor] ?? "")}${c.ultimo_autor ? ":" : ""}</span> ${h((c.ultimo_texto ?? "").length > 110 ? (c.ultimo_texto as string).slice(0, 107).trimEnd() + "…" : (c.ultimo_texto ?? ""))}</td>
  <td class="suave" style="white-space:nowrap" title="${dataHora(c.ultimo_em, offsetDe(c))}">${relativo(c.ultimo_em, new Date(), offsetDe(c))}<div>${h(c.escritorio)}</div></td></tr>`,
      )
      .join("");

    rep.type("text/html");
    return pagina({
      titulo: "Conversas",
      ativo: "conversas",
      aviso: avisoDe(req),
      corpo: `${topo("Conversas", "Tudo o que chegou pelo WhatsApp, da mais recente para a mais antiga.", `<a class="botao" href="/painel/agenda/nova">${icone("mais", 16)}Novo cliente</a>`)}<div class="filtros">${filtros}</div>
${r.rows.length
  ? `<table><thead><tr><th>Contato</th><th>Situação</th><th>Última mensagem</th><th>Quando</th></tr></thead><tbody>${linhas}</tbody></table>`
  : `<div class="cartao">${vazio("Nenhuma conversa por aqui ainda.")}</div>`}`,
    });
  });

  // ---------------- Leads (quadro por situação) ----------------
  app.get("/painel/leads", async (req, rep) => {
    const r = await d.pool.query(CONSULTA_CONTATOS(""));
    const colunas: Array<[string, string]> = [
      ["novo", "Primeiro contato"],
      ["qualificado", "Caso entendido, sem consulta"],
      ["agendado", "Consulta marcada"],
      ["cliente", "Contratou o escritório"],
      ["perdido", "Desistiu ou não respondeu"],
    ];
    const MAX = 40;
    const html = colunas
      .map(([st, dica]) => {
        const todos = r.rows.filter((c) => c.status === st);
        const fichas = todos
          .slice(0, MAX)
          .map(
            (c) => `<a class="ficha" href="/painel/conversas/${c.id}">
  <div class="pessoa">${avatar(c.nome, c.id)}<div><strong>${h(c.nome ?? "Sem nome")}</strong><div class="suave">+${h(c.wa_id)}</div></div></div>
  ${c.area_direito ? `<span class="area">${h(c.area_direito)}</span>` : ""}
  ${c.resumo_caso ? `<p>${h(c.resumo_caso)}</p>` : ""}
  <div class="rodape-ficha"><span>${selosExtras(c).trim()}</span><span class="suave" title="${dataHora(c.ultimo_em, offsetDe(c))}">${relativo(c.ultimo_em, new Date(), offsetDe(c))}</span></div>
</a>`,
          )
          .join("");
        return `<section class="coluna"><header><strong>${h(nomeStatus(st))}</strong><span class="qtd">${todos.length}</span></header>
<div class="faixa" style="background:${corStatus(st)}"></div>
${fichas || vazio(dica, "leads")}${todos.length > MAX ? `<div class="suave" style="text-align:center">+ ${todos.length - MAX} mais antigos</div>` : ""}</section>`;
      })
      .join("");

    rep.type("text/html");
    return pagina({
      titulo: "Leads",
      ativo: "leads",
      aviso: avisoDe(req),
      corpo: `${topo("Leads", "A assistente move cada contato de coluna conforme a conversa avança. Para mudar à mão, abra o contato e altere a situação na ficha.")}
<div class="quadro">${html}</div>`,
    });
  });

  app.get("/painel/conversas/:id", async (req, rep) => {
    const id = idParam(req);
    const c = (await d.pool.query("SELECT c.*, e.nome AS escritorio, e.fuso_offset FROM contatos c JOIN escritorios e ON e.id = c.escritorio_id WHERE c.id = $1", [id])).rows[0];
    if (!c) return redirecionar(rep, "/painel/conversas", "Contato não encontrado.", true);
    const off = offsetDe(c);
    const msgs = (await d.pool.query("SELECT autor, texto, criado_em FROM mensagens WHERE contato_id = $1 ORDER BY criado_em, id LIMIT 500", [id])).rows;
    const ags = (await d.pool.query("SELECT * FROM agendamentos WHERE contato_id = $1 ORDER BY inicio DESC LIMIT 20", [id])).rows;
    const pedidoAberto = (await d.pool.query("SELECT * FROM pedidos_consulta WHERE contato_id = $1 AND status = 'pendente'", [id])).rows[0];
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
      corpo: `<p style="margin:0 0 14px"><a href="/painel/conversas" style="display:inline-flex;align-items:center;gap:4px">${icone("seta", 16)}Conversas</a></p>
<div class="topo"><div class="pessoa">${avatar(c.nome, c.id, 48)}<div><h1 style="margin:0">${h(c.nome ?? "Sem nome")}</h1>
<p style="margin:2px 0 0" class="suave">+${h(c.wa_id)} · ${h(c.escritorio)} · ${seloStatus(c.status)}${selosExtras(c)}</p></div></div></div>
<div class="grade larga">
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
        <label class="caixa"><input type="checkbox" name="urgente" ${c.urgente ? "checked" : ""}>Marcar como urgente</label>
        <p class="suave">${c.opt_out ? "Pediu para não receber mensagens de acompanhamento." : ""}</p>
        <div class="acoes"><button>Salvar ficha</button></div>
      </form></div>
    <div class="cartao"><h2 style="margin-top:0;display:flex;justify-content:space-between;align-items:center;gap:8px">Consultas <a class="botao secundario pequeno" href="/painel/agenda/nova?contato=${c.id}&escritorio=${c.escritorio_id}">Marcar consulta</a></h2>${pedidoAberto
      ? `<p style="display:flex;justify-content:space-between;gap:8px;margin:8px 0">${dataHora(pedidoAberto.inicio, off)} · ${pedidoAberto.modalidade === "online" ? "Online" : "Presencial"} <a class="selo alerta" href="/painel/agenda">Aguardando aprovação</a></p>`
      : ""}${ags.length || pedidoAberto
      ? ags.map((a) => `<p style="display:flex;justify-content:space-between;gap:8px;margin:8px 0">${dataHora(a.inicio, off)} · ${a.modalidade === "online" ? "Online" : "Presencial"} ${seloConsulta(a.status)}</p>`).join("")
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
      SELECT a.*, c.nome, c.wa_id, c.id AS contato_id, c.area_direito, e.nome AS escritorio, e.fuso_offset, e.endereco
      FROM agendamentos a JOIN contatos c ON c.id = a.contato_id JOIN escritorios e ON e.id = a.escritorio_id
      WHERE a.inicio > now() - interval '7 days' AND a.status <> 'cancelado' ORDER BY a.inicio LIMIT 300`)).rows;
    const pedidos = (await d.pool.query(`
      SELECT p.*, c.nome, c.wa_id, c.area_direito, c.resumo_caso, e.nome AS escritorio, e.fuso_offset
      FROM pedidos_consulta p JOIN contatos c ON c.id = p.contato_id JOIN escritorios e ON e.id = p.escritorio_id
      WHERE p.status = 'pendente' ORDER BY p.expira_em LIMIT 100`)).rows;
    const fus = (await d.pool.query(`
      SELECT f.*, c.nome, c.wa_id, e.fuso_offset FROM followups f JOIN contatos c ON c.id = f.contato_id JOIN escritorios e ON e.id = f.escritorio_id
      WHERE f.status = 'pendente' ORDER BY f.executar_em LIMIT 100`)).rows;
    // Compromissos que estão só no Google Agenda (o advogado marcou direto lá). Só leitura:
    // a assistente já evita esses horários; aqui eles aparecem para a agenda ficar completa.
    const agora0 = new Date();
    const escritoriosGoogle: Escritorio[] = d.eventosGoogle
      ? (await d.pool.query("SELECT * FROM escritorios WHERE google_calendar_id IS NOT NULL AND google_calendar_id <> '' ORDER BY id")).rows
      : [];
    const falhasGoogle: string[] = [];
    // Dispensados um a um ("não é consulta") ou pela série inteira, por escritório.
    // Só somem da tela: a assistente lê a disponibilidade direto do Google, então o horário segue ocupado.
    const ocultos = new Set(
      (await d.pool.query("SELECT escritorio_id, chave FROM google_eventos_ocultos")).rows.map((o) => `${o.escritorio_id}:${o.chave}`),
    );
    for (const e of escritoriosGoogle) {
      try {
        const evs = (await d.eventosGoogle!(e, agora0, new Date(agora0.getTime() + 30 * 86_400_000))) ?? [];
        const doSistema = ags.filter((a) => a.escritorio_id === e.id);
        for (const ev of evs) {
          if (ocultos.has(`${e.id}:${ev.id}`) || (ev.serie && ocultos.has(`${e.id}:${ev.serie}`))) continue;
          const jaNoSistema = doSistema.some(
            (a) => (a.google_event_id && a.google_event_id === ev.id) || new Date(a.inicio).getTime() === ev.inicio.getTime(),
          );
          if (!jaNoSistema)
            ags.push({ google: true, ...ev, escritorio_id: e.id, escritorio: e.nome, fuso_offset: e.fuso_offset, status: "google" });
        }
      } catch (err) {
        falhasGoogle.push(`${h(e.nome)}: ${h((err as Error).message.slice(0, 150))}`);
      }
    }
    ags.sort((a, b) => new Date(a.inicio).getTime() - new Date(b.inicio).getTime());

    const tipos: Record<string, string> = { lembrete_consulta: "Lembrete da consulta", pos_consulta: "Mensagem pós-consulta", lead_sem_resposta: "Retorno ao lead", lembrete_advogado: "Lembrete ao advogado" };
    const agora = new Date();
    const hojeChave = chaveDia(agora);
    const terminou = (a: any) => new Date(a.fim) < agora;

    const cartaoGoogle = (ev: any) => {
      const off = offsetDe(ev);
      const minutos = Math.round((new Date(ev.fim).getTime() - new Date(ev.inicio).getTime()) / 60_000);
      const q = new URLSearchParams({
        escritorio: String(ev.escritorio_id), data: chaveDia(ev.inicio, off), hora: hora(ev.inicio, off), duracao: String(minutos), google: "1",
      });
      return `<div class="consulta passada">
  <div class="hora">${hora(ev.inicio, off)}<small>${minutos} min</small></div>
  <div class="corpo"><strong>${h(ev.titulo)}</strong>
    <div class="detalhes"><span>${icone("agenda", 15)}Só no Google Agenda${ev.livre ? " · marcado como Disponível (não bloqueia a assistente)" : ""}</span><span>${h(ev.escritorio)}</span></div></div>
  <div style="display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end">
    <a class="botao secundario pequeno" href="/painel/agenda/nova?${h(q.toString())}">Registrar como consulta</a>
    <form method="post" action="/painel/agenda/google/ocultar"><input type="hidden" name="escritorio_id" value="${ev.escritorio_id}"><input type="hidden" name="chave" value="${h(ev.id)}"><button class="secundario pequeno" title="Some da tela. O horário continua ocupado para a assistente.">Não é consulta</button></form>
    ${ev.serie ? `<form method="post" action="/painel/agenda/google/ocultar"><input type="hidden" name="escritorio_id" value="${ev.escritorio_id}"><input type="hidden" name="chave" value="${h(ev.serie)}"><button class="secundario pequeno" title="Esconde todas as repetições deste compromisso.">Ocultar todas as repetições</button></form>` : ""}
  </div></div>`;
    };

    const cartao = (a: any, comData = false) => {
      if (a.google) return cartaoGoogle(a);
      const off = offsetDe(a);
      const classe = a.status === "faltou" ? "faltou" : a.status === "realizado" ? "realizado" : terminou(a) ? "passada" : "";
      const minutos = Math.round((new Date(a.fim).getTime() - new Date(a.inicio).getTime()) / 60_000);
      const acoes =
        a.status === "agendado" && terminou(a)
          ? `<form method="post" action="/painel/agenda/${a.id}/status" style="display:flex;gap:6px"><button name="status" value="realizado" class="secundario pequeno">Compareceu</button><button name="status" value="faltou" class="secundario pequeno">Faltou</button></form>`
          : a.status === "agendado"
          ? `<form method="post" action="/painel/agenda/${a.id}/cancelar" onsubmit="return confirm('Cancelar esta consulta? Ela também sai do Google Agenda e os lembretes programados são cancelados.')"><button class="secundario pequeno">Cancelar</button></form>`
          : seloConsulta(a.status);
      return `<div class="consulta ${classe}">
  <div class="hora">${hora(a.inicio, off)}<small>${comData ? h(rotuloDia(chaveDia(a.inicio, off), agora)) : `${minutos} min`}</small></div>
  <div class="corpo"><a href="/painel/conversas/${a.contato_id}" class="pessoa" style="color:var(--texto)">${avatar(a.nome, a.contato_id)}<div><strong>${h(a.nome ?? "Sem nome")}</strong>${a.area_direito ? ` <span class="suave">· ${h(a.area_direito)}</span>` : ""}</div></a>
    <div class="detalhes"><span>${a.modalidade === "online" ? `${icone("video", 15)}Online` : `${icone("local", 15)}Presencial`}</span><span>+${h(a.wa_id)}</span><span>${h(a.escritorio)}</span></div></div>
  <div>${acoes}</div></div>`;
    };

    const grupos = new Map<string, any[]>();
    for (const a of ags) {
      const k = chaveDia(a.inicio, offsetDe(a));
      if (!grupos.has(k)) grupos.set(k, []);
      grupos.get(k)!.push(a);
    }
    const pendentes = ags.filter((a) => !a.google && a.status === "agendado" && terminou(a) && chaveDia(a.inicio, offsetDe(a)) < hojeChave);
    const futuras = [...grupos].filter(([k]) => k >= hojeChave);
    const passadas = [...grupos].filter(([k]) => k < hojeChave).reverse();
    const blocoDia = ([k, lista]: [string, any[]], filtrar?: (a: any) => boolean) => {
      const itens = filtrar ? lista.filter(filtrar) : lista;
      if (!itens.length) return "";
      const rotulo = rotuloDia(k, agora);
      const nConsultas = itens.filter((a) => !a.google).length;
      const nGoogle = itens.length - nConsultas;
      const contagem = [
        nConsultas ? `${nConsultas} ${nConsultas === 1 ? "consulta" : "consultas"}` : "",
        nGoogle ? `${nGoogle} só no Google` : "",
      ].filter(Boolean).join(" · ");
      return `<div class="dia-agenda"><h3>${rotulo === "Hoje" ? '<span class="hoje">Hoje</span>' : h(rotulo)}<span style="font-weight:500;text-transform:none;letter-spacing:0">· ${contagem}</span></h3>${itens.map((a) => cartao(a)).join("")}</div>`;
    };

    const cartaoPedido = (p: any) => {
      const off = offsetDe(p);
      const minutos = Math.round((new Date(p.fim).getTime() - new Date(p.inicio).getTime()) / 60_000);
      return `<div class="consulta">
  <div class="hora">${hora(p.inicio, off)}<small>${h(rotuloDia(chaveDia(p.inicio, off), agora))}</small></div>
  <div class="corpo"><a href="/painel/conversas/${p.contato_id}" class="pessoa" style="color:var(--texto)">${avatar(p.nome ?? p.nome_cliente, p.contato_id)}<div><strong>${h(p.nome ?? p.nome_cliente)}</strong>${p.area_direito ? ` <span class="suave">· ${h(p.area_direito)}</span>` : ""}</div></a>
    <div class="detalhes"><span>${p.modalidade === "online" ? `${icone("video", 15)}Online` : `${icone("local", 15)}Presencial`}</span><span>${minutos} min</span><span>+${h(p.wa_id)}</span><span>${h(p.escritorio)}</span><span>Expira ${h(rotuloDia(chaveDia(p.expira_em, off), agora).toLowerCase())} às ${hora(p.expira_em, off)}</span></div>
    ${p.resumo_caso ? `<div class="suave" style="margin-top:4px">${h(p.resumo_caso)}</div>` : ""}</div>
  <div style="display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end">
    <form method="post" action="/painel/pedidos/${p.id}/aprovar"><button class="pequeno">Aprovar</button></form>
    <form method="post" action="/painel/pedidos/${p.id}/recusar" onsubmit="return confirm('Recusar este pedido? O cliente recebe a mensagem padrão do escritório.')"><button class="secundario pequeno">Recusar</button></form>
  </div></div>`;
    };

    const colunaPrincipal = `
${pedidos.length ? `<div class="dia-agenda"><h3 style="color:var(--alerta)">Aguardando sua aprovação · ${pedidos.length}</h3>${pedidos.map(cartaoPedido).join("")}</div>` : ""}
${pendentes.length ? `<div class="dia-agenda"><h3 style="color:var(--alerta)">Registrar comparecimento · ${pendentes.length}</h3>${pendentes.map((a) => cartao(a, true)).join("")}</div>` : ""}
${futuras.length ? futuras.map((g) => blocoDia(g)).join("") : `<div class="cartao">${vazio("Nenhuma consulta marcada daqui para frente.", "agenda")}</div>`}
${passadas.some(([, l]) => l.some((a) => a.status !== "agendado")) ? `<h2 style="margin-top:28px">Últimos 7 dias</h2>${passadas.map((g) => blocoDia(g, (a) => a.status !== "agendado")).join("")}` : ""}`;

    const lembretes = fus.length
      ? fus
          .map(
            (f) => `<div class="item"><div class="quando">${h(rotuloDia(chaveDia(f.executar_em, offsetDe(f)), agora))}<br><b style="color:var(--texto)">${hora(f.executar_em, offsetDe(f))}</b></div>
  <div><strong style="font-size:14px">${h(tipos[f.tipo] ?? f.tipo)}</strong><div class="suave"><a href="/painel/conversas/${f.contato_id}">${h(f.nome ?? "+" + f.wa_id)}</a></div></div></div>`,
          )
          .join("")
      : vazio("Nenhuma mensagem programada.", "envio");

    rep.type("text/html");
    // Logo depois de dispensar um compromisso: única chance de desfazer (não há lista de dispensados).
    const q = consulta(req);
    const desfazer = q.dispensado && q.escritorio
      ? `<div class="aviso" style="display:flex;align-items:center;justify-content:space-between;gap:12px">Compromisso dispensado.
  <form method="post" action="/painel/agenda/google/desfazer"><input type="hidden" name="escritorio_id" value="${h(q.escritorio)}"><input type="hidden" name="chave" value="${h(q.dispensado)}"><button class="secundario pequeno">Desfazer</button></form></div>`
      : "";
    return pagina({
      titulo: "Agenda",
      ativo: "agenda",
      aviso: avisoDe(req),
      corpo: `${topo("Agenda", "Pedidos da assistente para você aprovar, consultas marcadas e compromissos do Google Agenda. Depois do horário, registre se o cliente compareceu.", `<a class="botao" href="/painel/agenda/nova">${icone("mais", 16)}Nova consulta</a>`)}
${desfazer}
${falhasGoogle.length ? `<div class="cartao"><span class="selo alerta">Google Agenda</span> Não consegui ler os compromissos do Google (${falhasGoogle.join("; ")}). A lista abaixo mostra só as consultas do sistema.</div>` : ""}
<div class="agenda"><div>${colunaPrincipal}</div>
<div class="cartao lista-lembretes">
  <h2 style="display:flex;align-items:center;gap:8px">${icone("envio", 17)}Mensagens programadas</h2>
  <p class="suave" style="margin-top:-6px">Lembretes e retornos que a assistente vai enviar. Podem sair até ~30 minutos depois do horário, por causa do plano gratuito.</p>
  ${lembretes}
</div></div>`,
    });
  });

  // ---------------- Cliente e consulta manuais ----------------
  const agendaDe = (e: Escritorio): Agenda => d.agendaPara?.(e) ?? new AgendaBanco(d.pool, e.id);

  // ---------------- Pedidos de consulta da assistente ----------------
  const escritorioDoPedido = async (id: number): Promise<Escritorio | null> =>
    (await d.pool.query("SELECT e.* FROM escritorios e JOIN pedidos_consulta p ON p.escritorio_id = e.id WHERE p.id = $1", [id])).rows[0] ?? null;

  app.post("/painel/pedidos/:id/aprovar", async (req, rep) => {
    const e = await escritorioDoPedido(idParam(req));
    if (!e) return redirecionar(rep, "/painel/agenda", "Pedido não encontrado.", true);
    try {
      const r = await aprovarPedido(
        { banco: d.banco, canal: d.canalPara(e), agenda: agendaDe(e), agendaSistema: new AgendaBanco(d.pool, e.id) }, e, idParam(req),
      );
      return redirecionar(rep, "/painel/agenda", r.avisos.length ? `${r.resumo} Atenção: ${r.avisos.join("; ")}.` : `${r.resumo} O cliente foi avisado.`, r.avisos.length > 0);
    } catch (err) {
      return redirecionar(rep, "/painel/agenda", (err as Error).message, true);
    }
  });

  app.post("/painel/pedidos/:id/recusar", async (req, rep) => {
    const e = await escritorioDoPedido(idParam(req));
    if (!e) return redirecionar(rep, "/painel/agenda", "Pedido não encontrado.", true);
    const r = await encerrarPedido({ banco: d.banco, canal: d.canalPara(e) }, e, idParam(req), "recusado");
    if (!r) return redirecionar(rep, "/painel/agenda", "Esse pedido já não estava aguardando aprovação.", true);
    return redirecionar(rep, "/painel/agenda", r.aviso ? `Pedido recusado, mas ${r.aviso}. Avise o cliente.` : "Pedido recusado. O cliente recebeu a mensagem padrão.", !!r.aviso);
  });

  async function formularioConsulta(v: Record<string, string>, aviso: { texto: string; erro?: boolean } | null) {
    const escritorios: Escritorio[] = (await d.pool.query("SELECT * FROM escritorios ORDER BY id")).rows;
    if (!escritorios.length) return pagina({ titulo: "Nova consulta", ativo: "agenda", aviso: { texto: "Cadastre um escritório primeiro.", erro: true }, corpo: topo("Nova consulta") });
    const contatos = (await d.pool.query(
      "SELECT c.id, c.nome, c.wa_id, c.escritorio_id, e.nome AS escritorio FROM contatos c JOIN escritorios e ON e.id = c.escritorio_id ORDER BY lower(coalesce(c.nome, '~')), c.id LIMIT 1000",
    )).rows;
    const val = (k: string) => h(v[k] ?? "");
    const varios = escritorios.length > 1;
    const escSel = Number(v.escritorio_id ?? v.escritorio) || escritorios[0].id;
    const escAtual = escritorios.find((e) => e.id === escSel) ?? escritorios[0];
    const contatoSel = v.contato_id ?? v.contato ?? "novo";
    const opcoesContato = [`<option value="novo">+ Cliente novo</option>`]
      .concat(contatos.map((c) => `<option value="${c.id}" ${String(c.id) === contatoSel ? "selected" : ""}>${h(c.nome ?? "Sem nome")} · +${h(c.wa_id)}${varios ? ` · ${h(c.escritorio)}` : ""}</option>`))
      .join("");
    const marcado = (k: string, padrao: boolean) => ((v._enviado ? v[k] === "on" : padrao) ? "checked" : "");
    const temGoogle = escritorios.some((e) => e.google_calendar_id);
    return pagina({
      titulo: "Nova consulta",
      ativo: "agenda",
      aviso,
      corpo: `<p style="margin:0 0 14px"><a href="/painel/agenda" style="display:inline-flex;align-items:center;gap:4px">${icone("seta", 16)}Agenda</a></p>
${topo("Nova consulta", "Para clientes que chegaram por telefone, indicação ou pessoalmente. A consulta entra no Google Agenda e gera os mesmos lembretes das marcadas pela assistente.")}
<form method="post" action="/painel/agenda/nova"><input type="hidden" name="_enviado" value="1"><div class="cartao" style="padding:8px 26px">
<div class="secao"><div class="titulo"><span class="n">1</span><div><h2>Cliente</h2><p>Escolha um contato que já existe ou cadastre um novo.</p></div></div><div class="campos">
${varios
  ? `<label>Escritório</label><select name="escritorio_id">${escritorios.map((e) => `<option value="${e.id}" ${e.id === escAtual.id ? "selected" : ""}>${h(e.nome)}</option>`).join("")}</select>`
  : `<input type="hidden" name="escritorio_id" value="${escAtual.id}">`}
<label>Cliente</label><select name="contato_id" id="contato_id">${opcoesContato}</select>
<div id="cliente-novo">
  <div class="grade">
    <div><label>Nome *</label><input name="nome" value="${val("nome")}" placeholder="Maria Silva"></div>
    <div><label>WhatsApp *</label><input name="telefone" value="${val("telefone")}" placeholder="(11) 98888-7777" inputmode="tel"><div class="ajuda">Se ela já falou com a assistente, o contato é reaproveitado.</div></div>
  </div>
</div>
<div class="grade">
  <div><label>Área do direito</label><input name="area_direito" value="${val("area_direito")}" placeholder="trabalhista"></div>
  <div><label>Resumo do caso</label><input name="resumo_caso" value="${val("resumo_caso")}" placeholder="Uma frase, sem dados sensíveis"></div>
</div>
<div class="acoes" style="margin-top:14px"><button name="acao" value="contato" class="secundario" formnovalidate>Salvar só o cliente (sem consulta)</button></div>
</div></div>
<div class="secao"><div class="titulo"><span class="n">2</span><div><h2>Consulta</h2><p>Horário no fuso do escritório. Não precisa estar dentro do expediente.</p></div></div><div class="campos">
<div class="grade">
  <div><label>Data *</label><input type="date" name="data" value="${val("data")}"></div>
  <div><label>Hora *</label><input type="time" name="hora" value="${val("hora")}"></div>
</div>
<div class="grade">
  <div><label>Duração (minutos)</label><input type="number" name="duracao" min="5" max="600" value="${h(v.duracao ?? escAtual.duracao_consulta_min)}"></div>
  <div><label>Modalidade</label><select name="modalidade"><option value="presencial" ${v.modalidade !== "online" ? "selected" : ""}>Presencial</option><option value="online" ${v.modalidade === "online" ? "selected" : ""}>Online</option></select></div>
</div>
${temGoogle ? `<label class="caixa"><input type="checkbox" name="ja_no_google" ${marcado("ja_no_google", v.google === "1")}>Este compromisso já está no meu Google Agenda (não criar outro evento lá)</label>` : ""}
<label class="caixa"><input type="checkbox" name="avisar_cliente" ${marcado("avisar_cliente", true)}>Enviar ao cliente, pelo WhatsApp, o lembrete da consulta e a mensagem depois dela</label>
<div class="ajuda">O lembrete para você (advogado) sai de qualquer forma, conforme a antecedência do escritório.</div>
</div></div>
</div>
<div class="barra-salvar"><button name="acao" value="consulta">Marcar consulta</button><a class="botao secundario" href="/painel/agenda">Cancelar</a></div>
</form>
<script>(function(){var s=document.getElementById('contato_id'),n=document.getElementById('cliente-novo');function f(){n.style.display=s.value==='novo'?'':'none'}s.addEventListener('change',f);f()})();</script>`,
    });
  }

  app.get("/painel/agenda/nova", async (req, rep) => {
    rep.type("text/html");
    return formularioConsulta(consulta(req), avisoDe(req));
  });

  app.post("/painel/agenda/nova", async (req, rep) => {
    const f = corpo(req);
    const erro = async (msg: string) => {
      rep.type("text/html");
      return formularioConsulta(f, { texto: msg, erro: true });
    };
    try {
      if (f.acao === "contato") {
        const c = await salvarContatoManual(d.banco, lerFormularioContato(f));
        return redirecionar(rep, `/painel/conversas/${c.id}`, "Cliente salvo.");
      }
      const e: Escritorio | undefined = (await d.pool.query("SELECT * FROM escritorios WHERE id = $1", [Number(f.escritorio_id)])).rows[0];
      if (!e) return erro("Escolha o escritório.");
      const dados = lerFormularioConsulta(f, e);
      const r = await marcarConsultaManual({ banco: d.banco, agenda: agendaDe(e), agendaSistema: new AgendaBanco(d.pool, e.id) }, e, dados);
      const aviso = r.avisos.length ? `${r.resumo} Atenção: ${r.avisos.join("; ")}.` : r.resumo;
      return redirecionar(rep, "/painel/agenda", aviso, r.avisos.length > 0);
    } catch (err) {
      return erro((err as Error).message);
    }
  });

  // Compromissos do Google na Agenda: dispensar da tela. Não muda o Google nem a disponibilidade.
  app.post("/painel/agenda/google/ocultar", async (req, rep) => {
    const f = corpo(req);
    const escritorioId = Number(f.escritorio_id);
    const chave = (f.chave ?? "").trim();
    if (!Number.isInteger(escritorioId) || !chave || chave.length > 1024) return redirecionar(rep, "/painel/agenda", "Compromisso inválido.", true);
    await d.pool.query(
      `INSERT INTO google_eventos_ocultos (escritorio_id, chave) SELECT id, $2 FROM escritorios WHERE id = $1
       ON CONFLICT DO NOTHING`,
      [escritorioId, chave],
    );
    return rep.redirect(`/painel/agenda?${new URLSearchParams({ escritorio: String(escritorioId), dispensado: chave })}`, 303);
  });
  app.post("/painel/agenda/google/desfazer", async (req, rep) => {
    const f = corpo(req);
    await d.pool.query("DELETE FROM google_eventos_ocultos WHERE escritorio_id = $1 AND chave = $2", [Number(f.escritorio_id) || 0, f.chave ?? ""]);
    return rep.redirect("/painel/agenda", 303);
  });

  app.post("/painel/agenda/:id/cancelar", async (req, rep) => {
    const ag = (await d.pool.query("SELECT contato_id, escritorio_id FROM agendamentos WHERE id = $1", [idParam(req)])).rows[0];
    if (!ag) return redirecionar(rep, "/painel/agenda", "Consulta não encontrada.", true);
    const r = await d.banco.cancelarAgendamento(ag.contato_id, idParam(req));
    if (!r) return redirecionar(rep, "/painel/agenda", "Essa consulta já não estava marcada.", true);
    // Sem outra consulta futura, o contato volta para "caso entendido, sem consulta".
    await d.pool.query(
      `UPDATE contatos SET status = 'qualificado' WHERE id = $1 AND status = 'agendado'
         AND NOT EXISTS (SELECT 1 FROM agendamentos WHERE contato_id = $1 AND status = 'agendado' AND inicio > now())`,
      [ag.contato_id],
    );
    if (r.googleEventId) {
      const escritorio: Escritorio = (await d.pool.query("SELECT * FROM escritorios WHERE id = $1", [ag.escritorio_id])).rows[0];
      try {
        await agendaDe(escritorio).removerEvento(r.googleEventId);
      } catch {
        return redirecionar(rep, "/painel/agenda", "Consulta cancelada, mas não consegui apagá-la do Google Agenda. Apague lá manualmente.", true);
      }
    }
    return redirecionar(rep, "/painel/agenda", "Consulta cancelada.");
  });

  app.post("/painel/agenda/:id/status", async (req, rep) => {
    const status = corpo(req).status;
    if (status !== "realizado" && status !== "faltou") return redirecionar(rep, "/painel/agenda", "Situação inválida.", true);
    await d.pool.query("UPDATE agendamentos SET status = $2 WHERE id = $1 AND status = 'agendado'", [idParam(req), status]);
    if (status === "faltou")
      await d.pool.query("UPDATE followups SET status = 'cancelado' WHERE agendamento_id = $1 AND status = 'pendente'", [idParam(req)]);
    return redirecionar(rep, "/painel/agenda", status === "faltou" ? "Marcado como falta (a mensagem pós-consulta foi cancelada)." : "Marcado como realizado.");
  });

  // ---------------- Relatórios ----------------
  app.get("/painel/relatorios", async (req, rep) => {
    const q = consulta(req);
    const nSemanas = [4, 12, 26].includes(Number(q.semanas)) ? Number(q.semanas) : 12;
    const escritorios: Escritorio[] = (await d.pool.query("SELECT id, nome, fuso_offset FROM escritorios ORDER BY id")).rows;
    const escId = escritorios.some((e) => e.id === Number(q.escritorio)) ? Number(q.escritorio) : null;
    const off = escritorios.find((e) => e.id === escId)?.fuso_offset ?? escritorios[0]?.fuso_offset ?? "-03:00";

    // Semanas de segunda a domingo; a última é a semana atual (ainda em andamento).
    const agora = new Date();
    const atual = inicioDaSemana(agora, off);
    const semanas = Array.from({ length: nSemanas }, (_, i) => new Date(atual.getTime() - (nSemanas - 1 - i) * 7 * 86_400_000));
    const inicio = semanas[0];
    const inicioAnterior = new Date(inicio.getTime() - nSemanas * 7 * 86_400_000);
    // $1 = início do período, $2 = fim (só no período anterior), $3 = escritório (opcional)
    const filtroEsc = escId ? "AND c.escritorio_id = $3" : "";
    const fim = new Date(agora.getTime() + 86_400_000);
    const params = (de: Date, ate: Date) => (escId ? [de, ate, escId] : [de, ate]);

    const contatos = (await d.pool.query(
      `SELECT c.criado_em, c.status, e.fuso_offset, e.horarios,
              EXISTS (SELECT 1 FROM agendamentos a WHERE a.contato_id = c.id) AS marcou,
              EXISTS (SELECT 1 FROM agendamentos a WHERE a.contato_id = c.id AND a.status = 'realizado') AS compareceu,
              (c.status IN ('qualificado','agendado','cliente') OR c.area_direito IS NOT NULL OR c.resumo_caso IS NOT NULL
                OR EXISTS (SELECT 1 FROM agendamentos a WHERE a.contato_id = c.id)) AS entendido,
              COALESCE((SELECT min(m.criado_em) FROM mensagens m WHERE m.contato_id = c.id AND m.autor = 'cliente'), c.criado_em) AS primeira
       FROM contatos c JOIN escritorios e ON e.id = c.escritorio_id
       WHERE c.criado_em >= $1 AND c.criado_em < $2 ${filtroEsc}`,
      params(inicio, fim),
    )).rows;
    const consultasMarcadas = (await d.pool.query(
      `SELECT a.criado_em FROM agendamentos a JOIN contatos c ON c.id = a.contato_id
       WHERE a.criado_em >= $1 AND a.criado_em < $2 ${filtroEsc}`,
      params(inicio, fim),
    )).rows;
    const anterior = (await d.pool.query(
      `SELECT (SELECT count(*) FROM contatos c WHERE c.criado_em >= $1 AND c.criado_em < $2 ${filtroEsc})::int AS contatos,
              (SELECT count(*) FROM agendamentos a JOIN contatos c ON c.id = a.contato_id
                WHERE a.criado_em >= $1 AND a.criado_em < $2 ${filtroEsc})::int AS consultas`,
      params(inicioAnterior, inicio),
    )).rows[0] as { contatos: number; consultas: number };

    const r = resumir(contatos, consultasMarcadas, semanas, off);
    const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
    const variacao = (atualN: number, antes: number) => {
      if (!antes) return atualN ? "<small>sem dados do período anterior</small>" : "<small>&nbsp;</small>";
      const v = Math.round(((atualN - antes) / antes) * 100);
      return `<small class="${v > 0 ? "sobe" : v < 0 ? "desce" : ""}">${v > 0 ? "▲" : v < 0 ? "▼" : "="} ${Math.abs(v)}% vs. as ${nSemanas} semanas anteriores</small>`;
    };
    const indicador = (rotulo: string, valor: string, extra: string) =>
      `<div class="indicador"><span>${rotulo}</span><b>${valor}</b>${extra}</div>`;

    const filtros = `<form class="barra-filtros" method="get" action="/painel/relatorios">
  <select name="semanas" onchange="this.form.submit()">${[4, 12, 26].map((n) => `<option value="${n}" ${n === nSemanas ? "selected" : ""}>Últimas ${n} semanas</option>`).join("")}</select>
  ${escritorios.length > 1 ? `<select name="escritorio" onchange="this.form.submit()"><option value="">Todos os escritórios</option>${escritorios.map((e) => `<option value="${e.id}" ${e.id === escId ? "selected" : ""}>${h(e.nome)}</option>`).join("")}</select>` : ""}
  <noscript><button class="secundario pequeno">Aplicar</button></noscript></form>`;

    const corpoPagina = !r.total && !r.consultas
      ? `<div class="cartao">${vazio("Ainda não há contatos neste período. Os gráficos aparecem assim que a assistente começar a atender.", "relatorios")}</div>`
      : `<div class="indicadores">
  ${indicador("Contatos novos", String(r.total), variacao(r.total, anterior.contatos))}
  ${indicador("Consultas marcadas pela assistente", String(r.consultas), variacao(r.consultas, anterior.consultas))}
  ${indicador("Contatos que marcaram consulta", `${pct(r.funil[2].n, r.total)}%`, `<small>${r.funil[2].n} de ${r.total} contatos</small>`)}
  ${indicador("Chegaram fora do expediente", `${pct(r.fora, r.total)}%`, `<small>${r.fora} contatos escreveram com o escritório fechado</small>`)}
</div>
<div class="cartao"><h2>Contatos novos e consultas marcadas, por semana</h2>${graficoSemanas(r.porSemana, off)}
<p class="suave" style="margin:8px 0 0">A última semana ainda está em andamento.</p></div>
<div class="duas-colunas">
  <div class="cartao"><h2>Do primeiro contato ao cliente</h2>${graficoFunil(r.funil)}
  <p class="suave" style="margin:8px 0 0">Contatos que chegaram no período. "Compareceram" depende de marcar a presença na Agenda; "Viraram clientes", de mover o contato para Cliente na ficha.</p></div>
  <div class="cartao"><h2>Quando os contatos chegam</h2>${graficoHoras(r.porHora)}
  <p class="suave" style="margin:8px 0 0">Hora da primeira mensagem de cada contato, comparada aos horários cadastrados do escritório.</p></div>
</div>`;

    rep.type("text/html");
    return pagina({
      titulo: "Relatórios",
      ativo: "relatorios",
      aviso: avisoDe(req),
      corpo: `${topo("Relatórios", "O que a assistente fez pelo escritório no período escolhido.")}${filtros}${corpoPagina}`,
    });
  });

  // ---------------- Escritórios ----------------
  app.get("/painel/escritorios", async (req, rep) => {
    const es: Escritorio[] = (await d.pool.query("SELECT * FROM escritorios ORDER BY id")).rows;
    const linhas = es
      .map(
        (e) => `<tr><td><a href="/painel/escritorios/${e.id}" class="pessoa">${avatar(e.nome, e.id)}<div><strong style="color:var(--texto)">${h(e.nome)}</strong><div class="suave">${h(e.advogado_nome)}</div></div></a></td>
  <td>${h(e.areas_atuacao)}</td><td>${e.ativo ? '<span class="selo ok">Ativo</span>' : '<span class="selo">Desativado</span>'}
  ${e.uazapi_url && e.uazapi_token ? "" : '<span class="selo erro">Sem WhatsApp</span>'}</td></tr>`,
      )
      .join("");
    rep.type("text/html");
    return pagina({
      titulo: "Escritórios",
      ativo: "escritorios",
      aviso: avisoDe(req),
      corpo: `${topo("Escritórios", "Cada escritório tem seu número de WhatsApp, seus horários e suas regras.", `<a class="botao" href="/painel/escritorios/novo">${icone("mais", 16)}Novo escritório</a>`)}
${es.length
  ? `<table><thead><tr><th>Escritório</th><th>Áreas</th><th>Situação</th></tr></thead><tbody>${linhas}</tbody></table>`
  : `<div class="cartao">${vazio("Nenhum escritório cadastrado.", "escritorios")}</div>`}`,
    });
  });

  function formularioEscritorio(e: Partial<Escritorio> | null, acao: string) {
    const v = (x: unknown) => h(x ?? "");
    const horarios = e?.horarios ?? { "1": [["09:00", "18:00"]], "2": [["09:00", "18:00"]], "3": [["09:00", "18:00"]], "4": [["09:00", "18:00"]], "5": [["09:00", "18:00"]] };
    // Segunda primeiro, domingo por último.
    const digitados = (e as { _dias?: string[] } | null)?._dias;
    const dias = [1, 2, 3, 4, 5, 6, 0]
      .map((i) => `<label class="dia"><span>${DIAS_SEMANA[i]}</span><input name="dia_${i}" value="${v(digitados ? digitados[i] : horariosParaTexto(horarios as any, i))}" placeholder="fechado"></label>`)
      .join("");
    const secao = (n: number, titulo: string, texto: string, campos: string) =>
      `<div class="secao"><div class="titulo"><span class="n">${n}</span><div><h2>${titulo}</h2><p>${texto}</p></div></div><div class="campos">${campos}</div></div>`;
    return `<form method="post" action="${acao}"><div class="cartao" style="padding:8px 26px">
${secao(1, "Escritório", "Como a assistente apresenta o escritório aos clientes.", `<div class="grade">
  <div><label>Nome do escritório *</label><input name="nome" required value="${v(e?.nome)}" placeholder="Souza Advocacia"></div>
  <div><label>Nome do advogado *</label><input name="advogado_nome" required value="${v(e?.advogado_nome)}" placeholder="Dra. Ana Souza"><div class="ajuda">Do jeito que a assistente vai se referir a ele.</div></div>
</div>
<label>Áreas de atuação *</label><input name="areas_atuacao" required value="${v(e?.areas_atuacao)}" placeholder="direito trabalhista e previdenciário">
<label>WhatsApp pessoal do advogado</label><input name="advogado_whatsapp" value="${v(e?.advogado_whatsapp)}" placeholder="5511999999999">
<div class="ajuda">Recebe os alertas de casos urgentes. Não use o mesmo número conectado na Uazapi.</div>`)}
${secao(2, "Atendimento", "Onde e como as consultas acontecem.", `
<label>Endereço</label><input name="endereco" value="${v(e?.endereco)}" placeholder="Av. Paulista, 1000, sala 12, São Paulo">
<div class="ajuda">Deixe em branco se não atende presencialmente.</div>
<label class="caixa"><input type="checkbox" name="atende_online" ${e?.atende_online !== false ? "checked" : ""}>Atende online (videochamada)</label>`)}
${secao(3, "Horários", "Quando a assistente pode marcar consultas. Use <b>09:00-12:00, 14:00-18:00</b>; deixe em branco nos dias fechados.", `
<div class="dias">${dias}</div>
<div class="grade" style="margin-top:4px">
  <div><label>Duração da consulta (minutos)</label><input name="duracao_consulta_min" type="number" min="15" value="${v(e?.duracao_consulta_min ?? 60)}"></div>
  <div><label>Antecedência mínima (horas)</label><input name="antecedencia_min_horas" type="number" min="0" value="${v(e?.antecedencia_min_horas ?? 2)}"></div>
</div>
<label>Lembrar o advogado antes da consulta (minutos)</label><input name="lembrete_advogado_min" type="number" min="0" max="240" value="${v(e?.lembrete_advogado_min ?? 15)}" style="max-width:200px">
<div class="ajuda">0 desliga. Chega como notificação no celular com o painel instalado (veja a página Início) ou, sem isso, no WhatsApp pessoal do advogado.</div>
<label>Google Agenda (opcional)</label><input name="google_calendar_id" value="${v(e?.google_calendar_id)}" placeholder="agenda-da-ana@gmail.com">
<div class="ajuda">E-mail da agenda do advogado. ${d.google?.email
  ? `Antes, compartilhe essa agenda com <b>${h(d.google.email)}</b> com a permissão "Fazer alterações nos eventos".`
  : "Só funciona depois de cadastrar a variável GOOGLE_SERVICE_ACCOUNT_JSON no Render."}</div>`)}
${secao(4, "Assistente", "Regras específicas deste escritório e quando ela volta a responder.", `
<label>Instruções específicas (opcional)</label>
<textarea name="instrucoes_extras" placeholder="Ex.: A primeira consulta é gratuita. Não atendemos aos sábados em dezembro.">${v(e?.instrucoes_extras)}</textarea>
<label>Mensagem quando a consulta não é confirmada</label>
<textarea name="msg_pedido_nao_confirmado" placeholder="${v(MSG_NAO_CONFIRMADO_PADRAO)}">${v(e?.msg_pedido_nao_confirmado)}</textarea>
<div class="ajuda">Toda consulta pedida pelo WhatsApp espera a sua aprovação na Agenda (30 minutos de expediente). Se você recusar ou não responder a tempo, o cliente recebe esta mensagem. Pode usar {nome}, {data} e {advogado}. Em branco, vale o texto de exemplo.</div>
<label>Retomar a assistente depois que o advogado parar de responder (horas)</label><input name="retomar_bot_horas" type="number" min="1" value="${v(e?.retomar_bot_horas ?? 12)}" style="max-width:200px">
<label class="caixa"><input type="checkbox" name="ativo" ${e?.ativo !== false ? "checked" : ""}>Escritório ativo (a assistente responde)</label>`)}
${secao(5, "WhatsApp", "Dados da instância na Uazapi.", `
<label>URL do servidor da Uazapi</label><input name="uazapi_url" value="${v(e?.uazapi_url)}" placeholder="https://seuservidor.uazapi.com">
<label>Token da instância</label><input name="uazapi_token" type="text" class="segredo" autocomplete="off" autocapitalize="off" spellcheck="false" data-lpignore="true" data-1p-ignore placeholder="${e?.uazapi_token ? "já cadastrado (deixe em branco para manter)" : "cole o token da instância"}">`)}
</div>
<div class="barra-salvar"><button>Salvar</button><a class="botao secundario" href="/painel/escritorios">Cancelar</a></div>
</form>`;
  }

  app.get("/painel/escritorios/novo", async (req, rep) => {
    rep.type("text/html");
    return pagina({ titulo: "Novo escritório", ativo: "escritorios", aviso: avisoDe(req), corpo: `${topo("Novo escritório", "Preencha os dados; depois você conecta o WhatsApp.")}${formularioEscritorio(null, "/painel/escritorios/novo")}` });
  });

  app.post("/painel/escritorios/novo", async (req, rep) => {
    let dados;
    try {
      dados = semSenhaDoPainel(lerFormularioEscritorio(corpo(req)));
    } catch (err) {
      rep.type("text/html");
      return pagina({ titulo: "Novo escritório", ativo: "escritorios", aviso: { texto: (err as Error).message, erro: true }, corpo: `${topo("Novo escritório", "Preencha os dados; depois você conecta o WhatsApp.")}${formularioEscritorio(formParaEscritorio(corpo(req)), "/painel/escritorios/novo")}` });
    }
    const r = await d.pool.query(
      `INSERT INTO escritorios (nome, advogado_nome, advogado_whatsapp, areas_atuacao, endereco, atende_online, duracao_consulta_min,
         antecedencia_min_horas, horarios, instrucoes_extras, uazapi_url, uazapi_token, google_calendar_id, retomar_bot_horas, ativo, webhook_segredo,
         lembrete_advogado_min, msg_pedido_nao_confirmado)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
      [dados.nome, dados.advogado_nome, dados.advogado_whatsapp, dados.areas_atuacao, dados.endereco, dados.atende_online, dados.duracao_consulta_min,
       dados.antecedencia_min_horas, JSON.stringify(dados.horarios), dados.instrucoes_extras, dados.uazapi_url, dados.uazapi_token ?? null,
       dados.google_calendar_id, dados.retomar_bot_horas, dados.ativo, randomBytes(24).toString("hex"), dados.lembrete_advogado_min,
       dados.msg_pedido_nao_confirmado],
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
      corpo: `<p style="margin:0 0 14px"><a href="/painel/escritorios" style="display:inline-flex;align-items:center;gap:4px">${icone("seta", 16)}Escritórios</a></p>
${topo(e.nome, h(e.advogado_nome), e.ativo ? '<span class="selo ok">Ativo</span>' : '<span class="selo">Desativado</span>')}
<div class="cartao" style="display:flex;justify-content:space-between;align-items:center;gap:18px;flex-wrap:wrap"><div style="max-width:640px"><h2 style="margin:0 0 4px">Conectar WhatsApp</h2>
<p class="suave" style="margin:0">Faz a Uazapi enviar as mensagens deste número para o sistema. Use depois de conectar o número pelo QR code no painel da Uazapi, e sempre que trocar a URL ou o token.</p></div>
${podeConectar
  ? `<form method="post" action="/painel/escritorios/${e.id}/conectar"><button>${icone("conversas", 16)}Conectar WhatsApp</button></form>`
  : `<span class="selo erro">Preencha a URL e o token da Uazapi abaixo e salve primeiro.</span>`}</div>
${formularioEscritorio(e, `/painel/escritorios/${e.id}`)}`,
    });
  });

  app.post("/painel/escritorios/:id", async (req, rep) => {
    const id = idParam(req);
    let dados;
    try {
      dados = semSenhaDoPainel(lerFormularioEscritorio(corpo(req)));
    } catch (err) {
      // Reexibe o formulário com o que foi digitado, para não perder as alterações.
      const atual: Escritorio | undefined = (await d.pool.query("SELECT * FROM escritorios WHERE id = $1", [id])).rows[0];
      if (!atual) return redirecionar(rep, "/painel/escritorios", "Escritório não encontrado.", true);
      rep.type("text/html");
      return pagina({
        titulo: atual.nome,
        ativo: "escritorios",
        aviso: { texto: (err as Error).message, erro: true },
        corpo: `${topo(atual.nome, "Corrija o campo indicado e salve de novo.")}${formularioEscritorio({ ...formParaEscritorio(corpo(req)), uazapi_token: atual.uazapi_token }, `/painel/escritorios/${id}`)}`,
      });
    }
    await d.pool.query(
      `UPDATE escritorios SET nome=$2, advogado_nome=$3, advogado_whatsapp=$4, areas_atuacao=$5, endereco=$6, atende_online=$7,
         duracao_consulta_min=$8, antecedencia_min_horas=$9, horarios=$10, instrucoes_extras=$11, uazapi_url=$12,
         uazapi_token=COALESCE($13, uazapi_token), google_calendar_id=$14, retomar_bot_horas=$15, ativo=$16,
         webhook_segredo=COALESCE(webhook_segredo, $17), lembrete_advogado_min=$18, msg_pedido_nao_confirmado=$19
       WHERE id=$1`,
      [id, dados.nome, dados.advogado_nome, dados.advogado_whatsapp, dados.areas_atuacao, dados.endereco, dados.atende_online,
       dados.duracao_consulta_min, dados.antecedencia_min_horas, JSON.stringify(dados.horarios), dados.instrucoes_extras, dados.uazapi_url,
       dados.uazapi_token ?? null, dados.google_calendar_id, dados.retomar_bot_horas, dados.ativo, randomBytes(24).toString("hex"),
       dados.lembrete_advogado_min, dados.msg_pedido_nao_confirmado],
    );
    await d.banco.reprogramarLembretesAdvogado(id); // a antecedência pode ter mudado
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

const ROTULO_CONSULTA: Record<string, [string, string]> = {
  agendado: ["Agendada", "info"],
  realizado: ["Compareceu", "ok"],
  faltou: ["Faltou", "erro"],
  cancelado: ["Cancelada", ""],
};
function seloConsulta(status: string) {
  const [nome, classe] = ROTULO_CONSULTA[status] ?? [status, ""];
  return `<span class="selo ${classe}">${h(nome)}</span>`;
}

/** Reconstrói os valores digitados para reexibir o formulário após um erro. */
function formParaEscritorio(f: Record<string, string>): Partial<Escritorio> & { _dias: string[] } {
  // Os horários voltam exatamente como foram digitados, mesmo que estejam num formato inválido.
  const _dias = DIAS_SEMANA.map((_, i) => f[`dia_${i}`] ?? "");
  return {
    _dias,
    nome: f.nome, advogado_nome: f.advogado_nome, advogado_whatsapp: f.advogado_whatsapp, areas_atuacao: f.areas_atuacao,
    endereco: f.endereco, atende_online: f.atende_online === "on", duracao_consulta_min: Number(f.duracao_consulta_min) || 60,
    antecedencia_min_horas: Number(f.antecedencia_min_horas) || 2, instrucoes_extras: f.instrucoes_extras,
    lembrete_advogado_min: f.lembrete_advogado_min === "" || f.lembrete_advogado_min == null ? 15 : Number(f.lembrete_advogado_min),
    uazapi_url: f.uazapi_url, google_calendar_id: f.google_calendar_id, retomar_bot_horas: Number(f.retomar_bot_horas) || 12,
    msg_pedido_nao_confirmado: f.msg_pedido_nao_confirmado,
    ativo: f.ativo === "on",
  };
}
