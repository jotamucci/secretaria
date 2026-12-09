// Testes de ponta a ponta com Postgres real e WhatsApp/Claude falsos.
// Rodam só com TEST_DATABASE_URL definido (um banco descartável, com db/schema.sql aplicado).

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Atendimento } from "../src/atendimento.js";
import { AgendaBanco } from "../src/calendario.js";
import { Banco, criarPool } from "../src/db.js";
import { processarFollowups } from "../src/followups.js";
import type { MensagemRecebida } from "../src/whatsapp.js";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

class WhatsAppFalso {
  enviados: Array<{ para: string; texto?: string; template?: string; params?: string[] }> = [];
  async enviarTexto(_pn: string, para: string, texto: string) { this.enviados.push({ para, texto }); return `out${this.enviados.length}`; }
  async enviarTemplate(_pn: string, para: string, template: string, params: string[]) { this.enviados.push({ para, template, params }); return `out${this.enviados.length}`; }
  async marcarLidaDigitando() {}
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
  const pool = criarPool(url!);
  const banco = new Banco(pool);
  let escritorioId: number;
  let seq = 0;
  const msg = (texto: string | null, tipo = "text"): MensagemRecebida => ({
    phoneNumberId: "PN-TESTE", de: "5511988887777", nomePerfil: "Maria", waMessageId: `in${++seq}-${Date.now()}`,
    timestamp: new Date(), tipo, texto,
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE followups, agendamentos, mensagens, contatos, escritorios RESTART IDENTITY CASCADE");
    // Expediente todos os dias, 08h-20h, para o teste não depender do dia em que roda.
    const todos = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((i) => [String(i), [["08:00", "20:00"]]]));
    const r = await pool.query(
      `INSERT INTO escritorios (nome, advogado_nome, wa_phone_number_id, areas_atuacao, endereco, horarios)
       VALUES ('Souza Advocacia', 'Dra. Ana', 'PN-TESTE', 'trabalhista', 'Rua A, 1', $1) RETURNING id`,
      [JSON.stringify(todos)],
    );
    escritorioId = r.rows[0].id;
  });
  afterAll(() => pool.end());

  function montar(client: any) {
    const wa = new WhatsAppFalso();
    const at = new Atendimento({ banco, whatsapp: wa as any, anthropic: client, agendaPara: (e) => new AgendaBanco(pool, e.id) }, 20);
    return { wa, at };
  }

  it("responde, ignora webhook repetido e agenda retorno do lead", async () => {
    const { client } = claudeFalso(() => [{ ferramenta: "registrar_lead", args: { nome: "Maria", area_direito: "trabalhista" } }]);
    const { wa, at } = montar(client);
    const m = msg("Oi, fui demitida");
    await at.receber(m);
    await at.receber(m); // a Meta reenviou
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
    await at.receber(msg("Oi"));
    await at.receber(msg("tudo bem?"));
    await at.receber(msg("queria marcar uma consulta"));
    await at.ocioso();
    expect(chamadas).toBe(1);
    expect(wa.enviados).toHaveLength(1);
  });

  it("agenda só em horário realmente livre e cria lembrete e pós-consulta", async () => {
    let horario = "";
    const { client, resultados } = claudeFalso(() => [
      { ferramenta: "consultar_horarios", args: { dias: 3 } },
      { ferramenta: "agendar_consulta", args: { inicio: "2020-01-01T10:00:00-03:00", modalidade: "presencial", nome_cliente: "Maria" } },
    ]);
    const { at } = montar(client);
    await at.receber(msg("quero marcar"));
    await at.ocioso();
    expect(resultados[1]).toMatch(/não está mais disponível/); // horário inventado é recusado

    // Agora com um horário devolvido pela própria ferramenta
    horario = resultados[0].split("\n")[1].split(" = ")[0];
    const fake2 = claudeFalso(() => [{ ferramenta: "agendar_consulta", args: { inicio: horario, modalidade: "presencial", nome_cliente: "Maria Silva" } }]);
    const { at: at2 } = montar(fake2.client);
    await at2.receber(msg("pode ser esse"));
    await at2.ocioso();
    expect(fake2.resultados[0]).toMatch(/^Agendado/);
    const tipos = (await pool.query("SELECT tipo, status FROM followups ORDER BY tipo")).rows;
    expect(tipos).toEqual([
      { tipo: "lead_sem_resposta", status: "cancelado" },
      { tipo: "lembrete_consulta", status: "pendente" },
      { tipo: "pos_consulta", status: "pendente" },
    ]);
    const c = (await pool.query("SELECT status, nome FROM contatos")).rows[0];
    expect(c).toEqual({ status: "agendado", nome: "Maria Silva" });

    // Mesmo horário de novo: recusado
    const fake3 = claudeFalso(() => [{ ferramenta: "agendar_consulta", args: { inicio: horario, modalidade: "presencial", nome_cliente: "Outro" } }]);
    const { at: at3 } = montar(fake3.client);
    await at3.receber(msg("e outro no mesmo horário"));
    await at3.ocioso();
    expect(fake3.resultados[0]).toMatch(/não está mais disponível/);
  });

  it("SAIR desliga follow-ups; transferência pausa a assistente; áudio pede texto", async () => {
    const { client } = claudeFalso(() => [{ ferramenta: "transferir_para_advogado", args: { motivo: "audiência amanhã", urgente: true } }], "Vou passar para a Dra. Ana.");
    const { wa, at } = montar(client);
    await at.receber(msg(null, "audio"));
    expect(wa.enviados.at(-1)?.texto).toMatch(/não consigo ouvir áudios/);

    await at.receber(msg("Tenho audiência amanhã"));
    await at.ocioso();
    const c = (await pool.query("SELECT bot_pausado, urgente FROM contatos")).rows[0];
    expect(c).toEqual({ bot_pausado: true, urgente: true });
    const antes = wa.enviados.length;
    await at.receber(msg("alô?"));
    await at.ocioso();
    expect(wa.enviados.length).toBe(antes); // pausada: não responde

    await at.receber(msg("SAIR"));
    expect((await pool.query("SELECT opt_out FROM contatos")).rows[0].opt_out).toBe(true);
  });

  it("follow-up de lead: texto livre na janela, template fora dela, e para depois de 2", async () => {
    const c = await banco.obterOuCriarContato(escritorioId, "5511777766666");
    await banco.atualizarLead(c.id, { nome: "João Pereira", status: "qualificado" });
    const wa = new WhatsAppFalso();
    const deps = { banco, whatsapp: wa as any };

    await pool.query("UPDATE contatos SET ultima_msg_cliente_em = now() - interval '22 hours' WHERE id = $1", [c.id]);
    await banco.agendarRetornoLead(escritorioId, c.id, new Date(Date.now() - 1000));
    await processarFollowups(deps);
    expect(wa.enviados[0].texto).toMatch(/^Oi, João!/);

    await pool.query("UPDATE followups SET executar_em = now() - interval '1 minute' WHERE status = 'pendente'");
    await processarFollowups(deps, new Date(Date.now() + 72 * 3_600_000));
    expect(wa.enviados[1]).toMatchObject({ template: "retomar_contato", params: ["João", "Dra. Ana"] });

    expect((await pool.query("SELECT count(*)::int n FROM followups WHERE status = 'pendente'")).rows[0].n).toBe(0);
    expect((await pool.query("SELECT status FROM contatos WHERE id = $1", [c.id])).rows[0].status).toBe("perdido");
  });

  it("lembrete de consulta cancelada não é enviado", async () => {
    const c = await banco.obterOuCriarContato(escritorioId, "5511666655555");
    const inicio = new Date(Date.now() + 48 * 3_600_000);
    const ag = await banco.criarAgendamento({ escritorioId, contatoId: c.id, inicio, fim: new Date(inicio.getTime() + 3_600_000), modalidade: "online", googleEventId: null });
    await banco.cancelarAgendamento(c.id, ag.id);
    await pool.query("UPDATE followups SET executar_em = now() - interval '1 minute', status = 'pendente' WHERE agendamento_id = $1", [ag.id]);
    const wa = new WhatsAppFalso();
    await processarFollowups({ banco, whatsapp: wa as any });
    expect(wa.enviados).toHaveLength(0);
  });
});
