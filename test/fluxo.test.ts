// Testes de ponta a ponta com Postgres real e Uazapi/Claude falsos.
// Rodam só com TEST_DATABASE_URL definido (um banco descartável, com db/schema.sql aplicado).

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Atendimento } from "../src/atendimento.js";
import { AgendaBanco, AgendaCombinada, AgendaMemoria } from "../src/calendario.js";
import type { Agenda } from "../src/tipos.js";
import { Banco, criarPool } from "../src/db.js";
import { processarFollowups } from "../src/followups.js";
import { aprovarPedido } from "../src/pedidos.js";
import type { Escritorio } from "../src/tipos.js";
import type { MensagemRecebida } from "../src/uazapi.js";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

class CanalFalso {
  enviados: Array<{ para: string; texto: string }> = [];
  async enviarTexto(para: string, texto: string) { this.enviados.push({ para, texto }); return `out${this.enviados.length}-${Date.now()}`; }
  async digitando() {}
}

/** Claude falso: executa as chamadas de ferramenta roteirizadas e devolve um texto. */
function claudeFalso(roteiro: () => Array<{ ferramenta: string; args: any }>, resposta = "Olá! Sou a assistente virtual.") {
  const resultados: string[] = [];
  const client: any = {
    beta: { messages: { toolRunner: (params: any) => ({
      runUntilDone: async () => {
        for (const passo of roteiro()) {
          const t = params.tools.find((x: any) => x.name === passo.ferramenta);
          resultados.push(await t.run(passo.args));
        }
        return { stop_reason: "end_turn", content: [{ type: "text", text: resposta }] };
      },
    }) } },
  };
  return { client, resultados };
}

d("fluxo completo", () => {
  // describe.skip ainda executa este corpo: sem banco, não cria o pool.
  const pool = url ? criarPool(url) : (null as unknown as ReturnType<typeof criarPool>);
  const banco = new Banco(pool);
  let escritorioId: number;
  let escritorio: Escritorio;
  let seq = 0;
  const msg = (texto: string | null, extra: Partial<MensagemRecebida> = {}): MensagemRecebida => ({
    chatId: "5511988887777", waMessageId: `in${++seq}-${Date.now()}`, timestamp: new Date(),
    tipo: texto ? "texto" : "midia", tipoOriginal: texto ? "Conversation" : "AudioMessage", texto,
    doProprioNumero: false, enviadaPelaApi: false, grupo: false, ...extra,
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE followups, agendamentos, mensagens, contatos, escritorios RESTART IDENTITY CASCADE");
    // Expediente todos os dias, 08h-20h, para o teste não depender do dia em que roda.
    const todos = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((i) => [String(i), [["08:00", "20:00"]]]));
    const r = await pool.query(
      `INSERT INTO escritorios (nome, advogado_nome, advogado_whatsapp, areas_atuacao, endereco, horarios, uazapi_url, uazapi_token)
       VALUES ('Souza Advocacia', 'Dra. Ana', '5511900000000', 'trabalhista', 'Rua A, 1', $1, 'https://x.uazapi.com', 'tok') RETURNING id`,
      [JSON.stringify(todos)],
    );
    escritorioId = r.rows[0].id;
    escritorio = await banco.escritorioPorId(escritorioId);
  });
  afterAll(() => pool?.end());

  /** Aprova no painel o pedido em aberto (o único, nos testes). */
  async function aprovar(wa: CanalFalso, google?: Agenda) {
    const id = (await pool.query("SELECT id FROM pedidos_consulta WHERE status = 'pendente'")).rows[0].id;
    const sistema = new AgendaBanco(pool, escritorioId);
    return aprovarPedido({ banco, canal: wa, agenda: google ? new AgendaCombinada(google, sistema) : sistema, agendaSistema: sistema }, escritorio, id);
  }

  function montar(client: any, google?: Agenda) {
    const wa = new CanalFalso();
    const agendaPara = (e: Escritorio) => (google ? new AgendaCombinada(google, new AgendaBanco(pool, e.id)) : new AgendaBanco(pool, e.id));
    const at = new Atendimento({ banco, canalPara: () => wa, anthropic: client, agendaPara }, 20);
    return { wa, at };
  }

  it("responde, ignora webhook repetido e agenda retorno do lead", async () => {
    const { client } = claudeFalso(() => [{ ferramenta: "registrar_lead", args: { nome: "Maria", area_direito: "trabalhista" } }]);
    const { wa, at } = montar(client);
    const m = msg("Oi, fui demitida");
    await at.receber(escritorio, m);
    await at.receber(escritorio, m); // a Meta reenviou
    await at.ocioso();
    expect(wa.enviados).toEqual([{ para: "5511988887777", texto: "Olá! Sou a assistente virtual." }]);
    const c = (await pool.query("SELECT * FROM contatos")).rows[0];
    expect(c).toMatchObject({ nome: "Maria", area_direito: "trabalhista", status: "qualificado" });
    const f = (await pool.query("SELECT tipo, status FROM followups")).rows;
    expect(f).toEqual([{ tipo: "lead_sem_resposta", status: "pendente" }]);
  });

  it("agrupa mensagens seguidas numa resposta só", async () => {
    let chamadas = 0;
    const { client } = claudeFalso(() => { chamadas++; return []; });
    const { wa, at } = montar(client);
    await at.receber(escritorio, msg("Oi"));
    await at.receber(escritorio, msg("tudo bem?"));
    await at.receber(escritorio, msg("queria marcar uma consulta"));
    await at.ocioso();
    expect(chamadas).toBe(1);
    expect(wa.enviados).toHaveLength(1);
  });

  it("pede só horário realmente livre; consulta e lembretes só nascem na aprovação", async () => {
    const { client, resultados } = claudeFalso(() => [
      { ferramenta: "consultar_horarios", args: { dias: 3 } },
      { ferramenta: "pedir_consulta", args: { inicio: "2020-01-01T10:00:00-03:00", modalidade: "presencial", nome_cliente: "Maria" } },
    ]);
    const { at } = montar(client);
    await at.receber(escritorio, msg("quero marcar"));
    await at.ocioso();
    expect(resultados[1]).toMatch(/não está mais disponível/); // horário inventado é recusado

    // Agora com um horário devolvido pela própria ferramenta
    const horario = resultados[0].split("\n")[1].split(" = ")[0];
    const fake2 = claudeFalso(() => [{ ferramenta: "pedir_consulta", args: { inicio: horario, modalidade: "presencial", nome_cliente: "Maria Silva" } }]);
    const { wa, at: at2 } = montar(fake2.client);
    await at2.receber(escritorio, msg("pode ser esse"));
    await at2.ocioso();
    expect(fake2.resultados[0]).toMatch(/^Pedido #\d+ enviado .*AINDA NÃO está marcada/);
    // Pendente: nada reservado, sem lembretes e sem cobrança de retorno.
    expect((await pool.query("SELECT count(*)::int n FROM agendamentos")).rows[0].n).toBe(0);
    expect((await pool.query("SELECT tipo, status FROM followups")).rows).toEqual([{ tipo: "lead_sem_resposta", status: "cancelado" }]);
    expect((await pool.query("SELECT status FROM contatos")).rows[0].status).toBe("qualificado");
    // Avisou o advogado na hora (sem push: WhatsApp pessoal).
    expect(wa.enviados.some((m) => m.para === "5511900000000" && /Aprovar consulta: Maria Silva/.test(m.texto))).toBe(true);

    // Enquanto pendente, o horário continua oferecido a outros clientes.
    const sonda = claudeFalso(() => [{ ferramenta: "consultar_horarios", args: { dias: 3 } }]);
    const { at: at3 } = montar(sonda.client);
    await at3.receber(escritorio, msg("e outro cliente?", { chatId: "5511911112222" }));
    await at3.ocioso();
    expect(sonda.resultados[0]).toContain(horario);

    const r = await aprovar(wa);
    expect(r.avisos).toEqual([]);
    const tipos = (await pool.query("SELECT tipo, status FROM followups ORDER BY tipo")).rows;
    expect(tipos).toEqual([
      { tipo: "lead_sem_resposta", status: "cancelado" },
      { tipo: "lead_sem_resposta", status: "pendente" }, // do outro cliente
      { tipo: "lembrete_advogado", status: "pendente" },
      { tipo: "lembrete_consulta", status: "pendente" },
      { tipo: "pos_consulta", status: "pendente" },
    ]);
    const c = (await pool.query("SELECT status, nome FROM contatos WHERE wa_id = '5511988887777'")).rows[0];
    expect(c).toEqual({ status: "agendado", nome: "Maria Silva" });
    expect(wa.enviados.at(-1)).toMatchObject({ para: "5511988887777" });
    expect(wa.enviados.at(-1)!.texto).toMatch(/^Olá, Maria! Sua consulta com Dra\. Ana está confirmada: .*presencial, no endereço Rua A, 1/);
    expect((await pool.query("SELECT status, agendamento_id FROM pedidos_consulta")).rows[0]).toMatchObject({ status: "aprovado", agendamento_id: expect.any(Number) });

    // Mesmo horário de novo: agora está ocupado
    const fake3 = claudeFalso(() => [{ ferramenta: "pedir_consulta", args: { inicio: horario, modalidade: "presencial", nome_cliente: "Outro" } }]);
    const { at: at4 } = montar(fake3.client);
    await at4.receber(escritorio, msg("e outro no mesmo horário", { chatId: "5511911112222" }));
    await at4.ocioso();
    expect(fake3.resultados[0]).toMatch(/não está mais disponível/);
  });

  it("SAIR desliga follow-ups; transferência pausa a assistente; áudio pede texto", async () => {
    const { client } = claudeFalso(() => [{ ferramenta: "transferir_para_advogado", args: { motivo: "audiência amanhã", urgente: true } }], "Vou passar para a Dra. Ana.");
    const { wa, at } = montar(client);
    await at.receber(escritorio, msg(null));
    expect(wa.enviados.at(-1)?.texto).toMatch(/não consigo ouvir áudios/);

    await at.receber(escritorio, msg("Tenho audiência amanhã"));
    await at.ocioso();
    const c = (await pool.query("SELECT bot_pausado, urgente FROM contatos")).rows[0];
    expect(c).toEqual({ bot_pausado: true, urgente: true });
    const antes = wa.enviados.length;
    await at.receber(escritorio, msg("alô?"));
    await at.ocioso();
    expect(wa.enviados.length).toBe(antes); // pausada: não responde

    await at.receber(escritorio, msg("SAIR"));
    expect((await pool.query("SELECT opt_out FROM contatos")).rows[0].opt_out).toBe(true);
  });

  it("follow-up de lead: texto livre na janela, template fora dela, e para depois de 2", async () => {
    const c = await banco.obterOuCriarContato(escritorioId, "5511777766666");
    await banco.atualizarLead(c.id, { nome: "João Pereira", status: "qualificado" });
    const wa = new CanalFalso();
    const deps = { banco, canalPara: () => wa };

    await pool.query("UPDATE contatos SET ultima_msg_cliente_em = now() - interval '22 hours' WHERE id = $1", [c.id]);
    await banco.agendarRetornoLead(escritorioId, c.id, new Date(Date.now() - 1000));
    await processarFollowups(deps, new Date(), 0);
    expect(wa.enviados[0].texto).toMatch(/^Olá, João! Passando para saber/);

    await pool.query("UPDATE followups SET executar_em = now() - interval '1 minute' WHERE status = 'pendente'");
    await processarFollowups(deps, new Date(Date.now() + 72 * 3_600_000), 0);
    expect(wa.enviados[1].texto).toMatch(/responda SAIR/);

    expect((await pool.query("SELECT count(*)::int n FROM followups WHERE status = 'pendente'")).rows[0].n).toBe(0);
    expect((await pool.query("SELECT status FROM contatos WHERE id = $1", [c.id])).rows[0].status).toBe("perdido");
  });

  it("lembrete de consulta cancelada não é enviado", async () => {
    const c = await banco.obterOuCriarContato(escritorioId, "5511666655555");
    const inicio = new Date(Date.now() + 48 * 3_600_000);
    const ag = await banco.criarAgendamento({ escritorioId, contatoId: c.id, inicio, fim: new Date(inicio.getTime() + 3_600_000), modalidade: "online", googleEventId: null });
    await banco.cancelarAgendamento(c.id, ag.id);
    await pool.query("UPDATE followups SET executar_em = now() - interval '1 minute', status = 'pendente' WHERE agendamento_id = $1", [ag.id]);
    const wa = new CanalFalso();
    await processarFollowups({ banco, canalPara: () => wa }, new Date(), 0);
    expect(wa.enviados).toHaveLength(0);
  });

  describe("lembrete ao advogado antes da consulta", () => {
    const marcar = async (minutosAteInicio: number, wa = "5511555544444") => {
      const c = await banco.obterOuCriarContato(escritorioId, wa);
      await banco.atualizarLead(c.id, { nome: "Maria Silva", area_direito: "trabalhista", resumo_caso: "demitida sem receber verbas" });
      const inicio = new Date(Date.now() + minutosAteInicio * 60_000);
      const ag = await banco.criarAgendamento({ escritorioId, contatoId: c.id, inicio, fim: new Date(inicio.getTime() + 3_600_000), modalidade: "online", googleEventId: null });
      return { c, ag, inicio };
    };
    const lembretes = async () =>
      (await pool.query("SELECT executar_em, status, erro FROM followups WHERE tipo = 'lembrete_advogado' ORDER BY id")).rows;
    const vencer = () => pool.query("UPDATE followups SET executar_em = now() - interval '1 second' WHERE tipo = 'lembrete_advogado' AND status = 'pendente'");
    const soLembreteAdvogado = () => pool.query("UPDATE followups SET status = 'cancelado' WHERE tipo <> 'lembrete_advogado'");

    it("é programado 15 min antes (padrão) e avisa o programador do servidor", async () => {
      const avisados: Date[] = [];
      const b = new Banco(pool, { aoProgramarLembreteAdvogado: (q) => avisados.push(q) });
      const c = await b.obterOuCriarContato(escritorioId, "5511555500000");
      const inicio = new Date(Date.now() + 3 * 3_600_000);
      await b.criarAgendamento({ escritorioId, contatoId: c.id, inicio, fim: new Date(inicio.getTime() + 3_600_000), modalidade: "online", googleEventId: null });
      const [l] = await lembretes();
      expect(l.status).toBe("pendente");
      expect(new Date(l.executar_em).getTime()).toBe(inicio.getTime() - 15 * 60_000);
      expect(avisados.map((d) => new Date(d).getTime())).toEqual([inicio.getTime() - 15 * 60_000]);
      expect(await b.proximoLembreteAdvogado()).toEqual(new Date(inicio.getTime() - 15 * 60_000));
    });

    it("vai por push quando há aparelho; WhatsApp do advogado fica de reserva", async () => {
      const { ag } = await marcar(30);
      await vencer();
      await soLembreteAdvogado();
      const wa = new CanalFalso();
      const enviados: any[] = [];
      const push = { enviarParaTodos: async (n: any) => { enviados.push(n); return 1; } };
      await processarFollowups({ banco, canalPara: () => wa, push }, new Date(), 0);
      expect(enviados).toHaveLength(1);
      expect(enviados[0].titulo).toMatch(/^Consulta em (29|30) min \(\d\d:\d\d\): Maria Silva$/);
      expect(enviados[0].corpo).toBe("Online · trabalhista. Caso: demitida sem receber verbas");
      expect(enviados[0].tag).toBe(`consulta-${ag.id}`);
      expect(enviados[0].url).toMatch(/^\/painel\/conversas\/\d+$/);
      expect(wa.enviados).toHaveLength(0);
      expect((await lembretes())[0].status).toBe("enviado");
    });

    it("sem aparelho com push, manda no WhatsApp pessoal do advogado (não na conversa do cliente)", async () => {
      await marcar(30);
      await vencer();
      await soLembreteAdvogado();
      const wa = new CanalFalso();
      await processarFollowups({ banco, canalPara: () => wa, push: { enviarParaTodos: async () => 0 }, urlPublica: "https://painel.x" }, new Date(), 0);
      expect(wa.enviados).toHaveLength(1);
      expect(wa.enviados[0].para).toBe("5511900000000");
      expect(wa.enviados[0].texto).toMatch(/^⏰ Consulta em \d+ min .*Maria Silva\n.*\nhttps:\/\/painel\.x\/painel\/conversas\/\d+$/s);
      expect((await pool.query("SELECT count(*)::int n FROM mensagens")).rows[0].n).toBe(0);
    });

    it("não lembra consulta cancelada nem atrasado depois do início", async () => {
      const a = await marcar(30, "5511555511111");
      const b = await marcar(60, "5511555522222");
      await banco.cancelarAgendamento(a.c.id, a.ag.id);
      await pool.query("UPDATE followups SET status = 'pendente' WHERE agendamento_id = $1 AND tipo = 'lembrete_advogado'", [a.ag.id]);
      await vencer();
      await soLembreteAdvogado();
      const wa = new CanalFalso();
      // Servidor acordou só 2h depois: a consulta "b" já começou.
      await processarFollowups({ banco, canalPara: () => wa }, new Date(b.inicio.getTime() + 60_000), 0);
      expect(wa.enviados).toHaveLength(0);
      const ls = await lembretes();
      expect(ls.map((l: any) => l.status)).toEqual(["cancelado", "cancelado"]);
      expect(ls[1].erro).toMatch(/já tinha começado/);
    });

    it("antecedência configurável: muda no painel, reprograma; 0 desliga", async () => {
      const { inicio } = await marcar(180);
      await pool.query("UPDATE escritorios SET lembrete_advogado_min = 30 WHERE id = $1", [escritorioId]);
      await banco.reprogramarLembretesAdvogado(escritorioId);
      let ls = (await lembretes()).filter((l: any) => l.status === "pendente");
      expect(ls).toHaveLength(1);
      expect(new Date(ls[0].executar_em).getTime()).toBe(inicio.getTime() - 30 * 60_000);

      await pool.query("UPDATE escritorios SET lembrete_advogado_min = 0 WHERE id = $1", [escritorioId]);
      await banco.reprogramarLembretesAdvogado(escritorioId);
      expect((await lembretes()).filter((l: any) => l.status === "pendente")).toHaveLength(0);
      await marcar(240, "5511555533333");
      expect((await lembretes()).filter((l: any) => l.status === "pendente")).toHaveLength(0);
    });

    it("consulta marcada em cima da hora (menos que a antecedência) não gera lembrete", async () => {
      await marcar(10);
      // marcar(10) cria a consulta 10 min à frente: 10 - 15 < 0, então nada é programado.
      expect(await lembretes()).toHaveLength(0);
    });
  });

  it("advogado respondendo pelo celular pausa a assistente; ela volta depois do prazo", async () => {
    let chamadas = 0;
    const { client } = claudeFalso(() => { chamadas++; return []; });
    const { wa, at } = montar(client);
    await at.receber(escritorio, msg("Oi"));
    await at.ocioso();
    expect(chamadas).toBe(1);

    await at.receber(escritorio, msg("Oi Maria, aqui é a Dra. Ana", { doProprioNumero: true }));
    const c = (await pool.query("SELECT bot_pausado, ultima_msg_humano_em FROM contatos")).rows[0];
    expect(c.bot_pausado).toBe(true);
    expect((await pool.query("SELECT autor FROM mensagens ORDER BY id DESC LIMIT 1")).rows[0].autor).toBe("humano");

    await at.receber(escritorio, msg("obrigada doutora"));
    await at.ocioso();
    expect(chamadas).toBe(1); // em silêncio enquanto o advogado conduz

    await pool.query("UPDATE contatos SET ultima_msg_humano_em = now() - interval '13 hours'");
    await at.receber(escritorio, msg("Oi de novo"));
    await at.ocioso();
    expect(chamadas).toBe(2); // pausa expirou
    expect(wa.enviados.length).toBe(2);
  });

  it("ignora grupos, ecos do próprio sistema e conversa com o advogado", async () => {
    let chamadas = 0;
    const { client } = claudeFalso(() => { chamadas++; return []; });
    const { at } = montar(client);
    await at.receber(escritorio, msg("oi grupo", { grupo: true }));
    await at.receber(escritorio, msg("eco", { doProprioNumero: true, enviadaPelaApi: true }));
    await at.receber(escritorio, msg("oi", { chatId: "5511900000000" }));
    await at.ocioso();
    expect(chamadas).toBe(0);
    expect((await pool.query("SELECT count(*)::int n FROM contatos")).rows[0].n).toBe(0);
  });

  it("com Google Agenda: evita compromissos do advogado, cria e apaga o evento", async () => {
    const google = new AgendaMemoria();
    const sonda = claudeFalso(() => [{ ferramenta: "consultar_horarios", args: { dias: 3 } }]);
    const { at } = montar(sonda.client, google);
    await at.receber(escritorio, msg("quero marcar"));
    await at.ocioso();
    const primeiro = sonda.resultados[0].split("\n")[1].split(" = ")[0];

    // O advogado marca uma audiência nesse horário direto no Google: ele some das opções.
    google.eventos.set("audiencia", { inicio: new Date(primeiro), fim: new Date(new Date(primeiro).getTime() + 3_600_000), titulo: "Audiência" });
    const sonda2 = claudeFalso(() => [{ ferramenta: "consultar_horarios", args: { dias: 3 } }]);
    const { at: at2 } = montar(sonda2.client, google);
    await at2.receber(escritorio, msg("e agora?"));
    await at2.ocioso();
    expect(sonda2.resultados[0]).not.toContain(primeiro);

    const segundo = sonda2.resultados[0].split("\n")[1].split(" = ")[0];
    const ag = claudeFalso(() => [{ ferramenta: "pedir_consulta", args: { inicio: segundo, modalidade: "presencial", nome_cliente: "Maria" } }]);
    const { wa, at: at3 } = montar(ag.client, google);
    await at3.receber(escritorio, msg("pode ser"));
    await at3.ocioso();
    expect(ag.resultados[0]).toMatch(/^Pedido #/);
    expect(google.eventos.size).toBe(1); // só a audiência: pedido não vai para o Google
    await aprovar(wa, google);
    const linha = (await pool.query("SELECT id, google_event_id FROM agendamentos")).rows[0];
    expect(google.eventos.has(linha.google_event_id)).toBe(true);

    const canc = claudeFalso(() => [{ ferramenta: "cancelar_consulta", args: { agendamento_id: linha.id } }]);
    const { at: at4 } = montar(canc.client, google);
    await at4.receber(escritorio, msg("preciso cancelar"));
    await at4.ocioso();
    expect(canc.resultados[0]).toBe("Consulta cancelada.");
    expect(google.eventos.has(linha.google_event_id)).toBe(false);
  });

  it("se o Google falhar ao criar o evento na aprovação, a consulta fica marcada e o painel avisa", async () => {
    const google = new AgendaMemoria();
    google.criarEvento = async () => { throw new Error("Google fora do ar"); };
    const sonda = claudeFalso(() => [{ ferramenta: "consultar_horarios", args: { dias: 3 } }]);
    const { at } = montar(sonda.client, google);
    await at.receber(escritorio, msg("quero marcar"));
    await at.ocioso();
    const horario = sonda.resultados[0].split("\n")[1].split(" = ")[0];

    const ag = claudeFalso(() => [{ ferramenta: "pedir_consulta", args: { inicio: horario, modalidade: "presencial", nome_cliente: "Maria" } }]);
    const { wa, at: at2 } = montar(ag.client, google);
    await at2.receber(escritorio, msg("pode ser"));
    await at2.ocioso();
    const r = await aprovar(wa, google);
    expect((await pool.query("SELECT google_event_id FROM agendamentos")).rows).toEqual([{ google_event_id: null }]);
    expect(r.avisos.join()).toMatch(/Google Agenda/);
  });
});
