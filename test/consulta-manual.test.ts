// Cliente e consulta criados à mão no painel, e compromissos do Google Agenda na Agenda.
// As partes com banco rodam só com TEST_DATABASE_URL (Postgres descartável com db/schema.sql).

import Fastify from "fastify";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AgendaBanco, AgendaCombinada, AgendaMemoria, paraEventosExternos, type EventoExterno } from "../src/calendario.js";
import { lerFormularioConsulta, marcarConsultaManual, normalizarTelefone } from "../src/consulta-manual.js";
import { Banco, criarPool } from "../src/db.js";
import { instanteDeDataHora, isoLocal } from "../src/horarios.js";
import { registrarPainel } from "../src/painel/rotas.js";
import { criarCookie } from "../src/painel/sessao.js";
import type { Escritorio } from "../src/tipos.js";

describe("normalizarTelefone", () => {
  it("aceita formatos comuns e põe o 55", () => {
    expect(normalizarTelefone("(11) 98888-7777")).toBe("5511988887777");
    expect(normalizarTelefone("+55 11 98888-7777")).toBe("5511988887777");
    expect(normalizarTelefone("011 3333-4444")).toBe("551133334444");
  });
  it("recusa curto demais ou vazio", () => {
    expect(normalizarTelefone("98888-7777")).toBeNull();
    expect(normalizarTelefone("")).toBeNull();
    expect(normalizarTelefone(undefined)).toBeNull();
  });
});

describe("instanteDeDataHora", () => {
  it("converte no fuso do escritório", () => {
    expect(instanteDeDataHora("2026-12-15", "14:30", "-03:00").toISOString()).toBe("2026-12-15T17:30:00.000Z");
  });
  it("recusa data ou hora impossível", () => {
    expect(() => instanteDeDataHora("2026-02-31", "10:00", "-03:00")).toThrow(/Data/);
    expect(() => instanteDeDataHora("2026-12-15", "25:00", "-03:00")).toThrow(/Hora/);
    expect(() => instanteDeDataHora("", "10:00", "-03:00")).toThrow(/Data/);
  });
});

describe("lerFormularioConsulta", () => {
  const esc = { fuso_offset: "-03:00", duracao_consulta_min: 60 };
  const agora = new Date("2026-12-11T12:00:00Z");
  const base = { escritorio_id: "1", contato_id: "novo", nome: "Maria", telefone: "11988887777", data: "2026-12-15", hora: "14:00", modalidade: "online", avisar_cliente: "on" };
  it("lê cliente novo, usa a duração padrão e as opções", () => {
    const r = lerFormularioConsulta(base, esc, agora);
    expect(r).toMatchObject({ contatoId: null, telefone: "5511988887777", modalidade: "online", jaNoGoogle: false, avisarCliente: true });
    expect(r.fim.getTime() - r.inicio.getTime()).toBe(60 * 60_000);
    expect(lerFormularioConsulta({ ...base, duracao: "30", ja_no_google: "on", avisar_cliente: "" }, esc, agora)).toMatchObject({ jaNoGoogle: true, avisarCliente: false });
  });
  it("cliente existente dispensa nome e telefone", () => {
    expect(lerFormularioConsulta({ ...base, contato_id: "7", nome: "", telefone: "" }, esc, agora)).toMatchObject({ contatoId: 7, telefone: null });
  });
  it("explica cada erro", () => {
    expect(() => lerFormularioConsulta({ ...base, nome: "" }, esc, agora)).toThrow(/nome/);
    expect(() => lerFormularioConsulta({ ...base, telefone: "123" }, esc, agora)).toThrow(/Telefone/);
    expect(() => lerFormularioConsulta({ ...base, data: "2026-12-10" }, esc, agora)).toThrow(/futuro/);
    expect(() => lerFormularioConsulta({ ...base, duracao: "0" }, esc, agora)).toThrow(/Duração/);
    expect(() => lerFormularioConsulta({ ...base, modalidade: "" }, esc, agora)).toThrow(/presencial ou online/);
  });
});

describe("eventos do Google", () => {
  it("ignora cancelados e de dia inteiro; marca os 'Disponível'", () => {
    const evs = paraEventosExternos([
      { id: "a", summary: "Audiência", start: { dateTime: "2026-12-15T13:00:00-03:00" }, end: { dateTime: "2026-12-15T14:00:00-03:00" } },
      { id: "b", summary: "Férias", start: {}, end: {} },
      { id: "c", status: "cancelled", start: { dateTime: "2026-12-15T15:00:00-03:00" }, end: { dateTime: "2026-12-15T16:00:00-03:00" } },
      { id: "d", recurringEventId: "serie1", transparency: "transparent", start: { dateTime: "2026-12-16T09:00:00-03:00" }, end: { dateTime: "2026-12-16T10:00:00-03:00" } },
    ]);
    expect(evs.map((e) => [e.id, e.titulo, e.livre, e.serie])).toEqual([["a", "Audiência", false, null], ["d", "(sem título)", true, "serie1"]]);
    expect(evs[0].inicio.toISOString()).toBe("2026-12-15T16:00:00.000Z");
  });
});

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

d("consulta manual (com banco)", () => {
  // describe.skip ainda executa este corpo: sem banco, não cria o pool.
  const pool = url ? criarPool(url) : (null as unknown as ReturnType<typeof criarPool>);
  const avisados: Date[] = [];
  const banco = new Banco(pool, { aoProgramarLembreteAdvogado: (q) => avisados.push(q) });
  let e: Escritorio;
  let google: AgendaMemoria;
  const deps = () => ({ banco, agenda: new AgendaCombinada(google, new AgendaBanco(pool, e.id)), agendaSistema: new AgendaBanco(pool, e.id) });
  // Daqui a 3 dias, 10h no fuso do escritório (longe o bastante para todos os lembretes).
  const dia = isoLocal(new Date(Date.now() + 3 * 86_400_000), "-03:00").slice(0, 10);
  const form = (extra: Record<string, string> = {}) => ({
    escritorio_id: String(e.id), contato_id: "novo", nome: "Maria Silva", telefone: "(11) 98888-7777",
    data: dia, hora: "10:00", modalidade: "presencial", avisar_cliente: "on", ...extra,
  });
  const followups = async () => (await pool.query("SELECT tipo, status FROM followups ORDER BY tipo")).rows;

  beforeEach(async () => {
    await pool.query("TRUNCATE google_eventos_ocultos, followups, agendamentos, mensagens, contatos, escritorios RESTART IDENTITY CASCADE");
    await pool.query("DELETE FROM configuracoes WHERE chave = 'agenda_google'");
    const r = await pool.query(
      `INSERT INTO escritorios (nome, advogado_nome, areas_atuacao, endereco, horarios, google_calendar_id)
       VALUES ('Souza Advocacia', 'Dra. Ana', 'trabalhista', 'Rua A, 1', '{}', 'ana@example.com') RETURNING *`,
    );
    e = r.rows[0];
    google = new AgendaMemoria();
    avisados.length = 0;
  });
  afterAll(() => pool?.end());

  it("cria cliente, consulta, evento no Google e os mesmos lembretes da assistente", async () => {
    const r = await marcarConsultaManual(deps(), e, lerFormularioConsulta(form(), e));
    expect(r.avisos).toEqual([]);
    const c = (await pool.query("SELECT * FROM contatos")).rows[0];
    expect(c).toMatchObject({ wa_id: "5511988887777", nome: "Maria Silva", status: "agendado" });
    const ag = (await pool.query("SELECT * FROM agendamentos")).rows[0];
    expect(ag).toMatchObject({ contato_id: c.id, modalidade: "presencial", status: "agendado" });
    expect(google.eventos.get(ag.google_event_id)?.titulo).toBe("Consulta (presencial) - Maria Silva");
    expect(await followups()).toEqual([
      { tipo: "lembrete_advogado", status: "pendente" },
      { tipo: "lembrete_consulta", status: "pendente" },
      { tipo: "pos_consulta", status: "pendente" },
    ]);
    expect(avisados).toHaveLength(1); // o servidor fica sabendo do lembrete ao advogado
  });

  it("reaproveita o contato que já falou pelo WhatsApp", async () => {
    const antes = await banco.obterOuCriarContato(e.id, "5511988887777");
    await marcarConsultaManual(deps(), e, lerFormularioConsulta(form(), e));
    expect((await pool.query("SELECT id FROM contatos")).rows).toEqual([{ id: antes.id }]);
  });

  it("sem aviso ao cliente: só o lembrete ao advogado continua", async () => {
    await marcarConsultaManual(deps(), e, lerFormularioConsulta(form({ avisar_cliente: "" }), e));
    expect(await followups()).toEqual([
      { tipo: "lembrete_advogado", status: "pendente" },
      { tipo: "lembrete_consulta", status: "cancelado" },
      { tipo: "pos_consulta", status: "cancelado" },
    ]);
  });

  it("recusa horário ocupado no Google, a menos que seja a mesma reunião já lançada lá", async () => {
    const inicio = instanteDeDataHora(dia, "10:30", "-03:00");
    google.eventos.set("reuniao", { inicio, fim: new Date(inicio.getTime() + 3_600_000), titulo: "Reunião com Maria" });
    await expect(marcarConsultaManual(deps(), e, lerFormularioConsulta(form(), e))).rejects.toThrow(/Horário ocupado.*10:30 às 11:30/);
    expect((await pool.query("SELECT count(*)::int n FROM contatos")).rows[0].n).toBe(0); // nada foi gravado

    await marcarConsultaManual(deps(), e, lerFormularioConsulta(form({ hora: "10:30", ja_no_google: "on" }), e));
    const ag = (await pool.query("SELECT google_event_id FROM agendamentos")).rows[0];
    expect(ag.google_event_id).toBeNull();
    expect(google.eventos.size).toBe(1); // não duplicou no Google
  });

  it("consulta do sistema no mesmo horário bloqueia sempre", async () => {
    await marcarConsultaManual(deps(), e, lerFormularioConsulta(form(), e));
    const outra = form({ nome: "João", telefone: "11977776666", hora: "10:30", ja_no_google: "on" });
    await expect(marcarConsultaManual(deps(), e, lerFormularioConsulta(outra, e))).rejects.toThrow(/Horário ocupado/);
  });

  it("se o Google falhar, a consulta fica marcada e o aviso aparece", async () => {
    google.criarEvento = async () => { throw new Error("Google fora do ar"); };
    const r = await marcarConsultaManual(deps(), e, lerFormularioConsulta(form(), e));
    expect(r.avisos.join()).toMatch(/Google Agenda/);
    expect((await pool.query("SELECT google_event_id FROM agendamentos")).rows).toEqual([{ google_event_id: null }]);
  });

  it("não aceita cliente de outro escritório", async () => {
    const outro = (await pool.query("INSERT INTO escritorios (nome, advogado_nome, areas_atuacao, horarios) VALUES ('X','Y','Z','{}') RETURNING id")).rows[0];
    const c = await banco.obterOuCriarContato(outro.id, "5511911112222");
    await expect(marcarConsultaManual(deps(), e, lerFormularioConsulta(form({ contato_id: String(c.id) }), e))).rejects.toThrow(/não é deste escritório/);
  });

  describe("pelo painel", () => {
    async function painel(eventos: EventoExterno[] = []) {
      const app = Fastify();
      registrarPainel(app, {
        pool, banco, anthropic: {} as any, adminToken: "segredo", urlPublica: "", canalPara: () => { throw new Error("sem WhatsApp"); },
        ultimaChamadaAgendador: () => null,
        agendaPara: (esc) => new AgendaCombinada(google, new AgendaBanco(pool, esc.id)),
        eventosGoogle: async () => eventos,
      });
      const cookie = criarCookie("segredo", false).split(";")[0];
      const post = (rota: string, campos: Record<string, string>) =>
        app.inject({ method: "POST", url: rota, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(campos).toString() });
      const get = (rota: string) => app.inject({ method: "GET", url: rota, headers: { cookie } });
      return { app, post, get };
    }

    it("marca pelo formulário, mostra na agenda e cancela (sai do Google também)", async () => {
      const { post, get } = await painel();
      const r = await post("/painel/agenda/nova", { ...form(), acao: "consulta" });
      expect(r.statusCode).toBe(303);
      expect(decodeURIComponent(r.headers.location as string)).toMatch(/ok=Consulta com Maria Silva marcada/);
      const ag = (await pool.query("SELECT id, google_event_id FROM agendamentos")).rows[0];
      expect(google.eventos.has(ag.google_event_id)).toBe(true);
      expect((await get("/painel/agenda")).body).toContain("Maria Silva");

      const canc = await post(`/painel/agenda/${ag.id}/cancelar`, {});
      expect(decodeURIComponent(canc.headers.location as string)).toMatch(/ok=Consulta cancelada/);
      expect(google.eventos.has(ag.google_event_id)).toBe(false);
      expect((await pool.query("SELECT status FROM contatos")).rows[0].status).toBe("qualificado");
      expect((await pool.query("SELECT count(*)::int n FROM followups WHERE status = 'pendente'")).rows[0].n).toBe(0);
    });

    it("erro no formulário volta com a mensagem e os dados digitados", async () => {
      const { post } = await painel();
      const r = await post("/painel/agenda/nova", { ...form({ telefone: "123" }), acao: "consulta" });
      expect(r.statusCode).toBe(200);
      expect(r.body).toContain("Telefone inválido");
      expect(r.body).toContain('value="Maria Silva"');
    });

    it("salva só o cliente, sem consulta", async () => {
      const { post } = await painel();
      const r = await post("/painel/agenda/nova", { escritorio_id: String(e.id), contato_id: "novo", nome: "João", telefone: "11977776666", acao: "contato" });
      expect(r.headers.location).toMatch(/^\/painel\/conversas\/\d+/);
      expect((await pool.query("SELECT nome, status FROM contatos")).rows).toEqual([{ nome: "João", status: "qualificado" }]);
      expect((await pool.query("SELECT count(*)::int n FROM agendamentos")).rows[0].n).toBe(0);
    });

    it("agenda mostra compromissos que estão só no Google, sem repetir as consultas do sistema", async () => {
      await marcarConsultaManual(deps(), e, lerFormularioConsulta(form(), e));
      const consulta = (await pool.query("SELECT google_event_id, inicio, fim FROM agendamentos")).rows[0];
      const inicio = instanteDeDataHora(dia, "15:00", "-03:00");
      const { get } = await painel([
        { id: consulta.google_event_id, inicio: consulta.inicio, fim: consulta.fim, titulo: "Consulta (presencial) - Maria Silva", livre: false, serie: null },
        { id: "aud", inicio, fim: new Date(inicio.getTime() + 3_600_000), titulo: "Audiência <TRT>", livre: false, serie: null },
      ]);
      const html = (await get("/painel/agenda")).body;
      expect(html).toContain("Audiência &lt;TRT&gt;");
      expect(html).toContain("1 consulta · 1 só no Google");
      expect(html.match(/Consulta \(presencial\) - Maria Silva/g)).toBeNull(); // a consulta aparece pelo nome do cliente, não duplicada
      expect(html).toContain("Registrar como consulta");
    });

    describe("dispensar compromissos do Google", () => {
      const ev = (id: string, hhmm: string, titulo: string, serie: string | null = null): EventoExterno => {
        const inicio = instanteDeDataHora(dia, hhmm, "-03:00");
        return { id, inicio, fim: new Date(inicio.getTime() + 3_600_000), titulo, livre: false, serie };
      };
      const eventos = [
        ev("dentista", "08:00", "Dentista"),
        ev("academia_1", "18:00", "Academia", "academia"),
        ev("academia_2", "19:00", "Academia", "academia"),
        ev("aud", "15:00", "Audiência TRT"),
      ];

      it("um evento, a série inteira, e desfazer", async () => {
        const { post, get } = await painel(eventos);
        let html = (await get("/painel/agenda")).body;
        expect(html.match(/Ocultar todas as repetições/g)).toHaveLength(2); // só nos eventos recorrentes

        const r = await post("/painel/agenda/google/ocultar", { escritorio_id: String(e.id), chave: "dentista" });
        expect(decodeURIComponent(r.headers.location as string)).toMatch(/continua bloqueado/);
        await post("/painel/agenda/google/ocultar", { escritorio_id: String(e.id), chave: "academia" });
        html = (await get("/painel/agenda")).body;
        expect(html).not.toContain("Dentista");
        expect(html).not.toContain("Academia");
        expect(html).toContain("Audiência TRT");
        expect(html).toContain("3 dispensados não aparecem");

        await post("/painel/agenda/google/restaurar", {});
        html = (await get("/painel/agenda")).body;
        expect(html).toContain("Dentista");
        expect(html).toContain("Academia");
      });

      it("ocultar todos e mostrar de novo", async () => {
        const { post, get } = await painel(eventos);
        await post("/painel/agenda/google/exibir", { valor: "ocultar" });
        let html = (await get("/painel/agenda")).body;
        expect(html).not.toContain("Audiência TRT");
        expect(html).toContain("Mostrar compromissos do Google");
        await post("/painel/agenda/google/exibir", { valor: "mostrar" });
        html = (await get("/painel/agenda")).body;
        expect(html).toContain("Audiência TRT");
      });

      it("dispensado continua bloqueando o horário", async () => {
        const { post } = await painel(eventos);
        await post("/painel/agenda/google/ocultar", { escritorio_id: String(e.id), chave: "dentista" });
        await post("/painel/agenda/google/exibir", { valor: "ocultar" });
        // A assistente e o painel conferem a disponibilidade no Google, não na tela.
        const dentista = eventos[0];
        google.eventos.set("dentista", { inicio: dentista.inicio, fim: dentista.fim, titulo: "Dentista" });
        await expect(marcarConsultaManual(deps(), e, lerFormularioConsulta(form({ hora: "08:00" }), e))).rejects.toThrow(/Horário ocupado/);
      });

      it("recusa escritório inexistente", async () => {
        const { post } = await painel(eventos);
        await post("/painel/agenda/google/ocultar", { escritorio_id: "999", chave: "x" });
        expect((await pool.query("SELECT count(*)::int n FROM google_eventos_ocultos")).rows[0].n).toBe(0);
      });
    });
  });
});
