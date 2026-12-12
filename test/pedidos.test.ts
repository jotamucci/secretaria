// Aprovação do advogado antes de a consulta pedida pela assistente valer.
// Roda só com TEST_DATABASE_URL (Postgres descartável com db/schema.sql aplicado).

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { avisarPedido } from "../src/atendimento.js";
import { AgendaBanco, AgendaCombinada, AgendaMemoria } from "../src/calendario.js";
import { Banco, criarPool } from "../src/db.js";
import { aprovarPedido, encerrarPedido, expirarPedidos, textoNaoConfirmado } from "../src/pedidos.js";
import type { Escritorio } from "../src/tipos.js";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

class CanalFalso {
  enviados: Array<{ para: string; texto: string }> = [];
  async enviarTexto(para: string, texto: string) { this.enviados.push({ para, texto }); return `out${this.enviados.length}-${Date.now()}`; }
}

describe("textoNaoConfirmado", () => {
  const e = { advogado_nome: "Dra. Ana", fuso_offset: "-03:00", msg_pedido_nao_confirmado: null };
  const inicio = new Date("2026-12-15T14:00:00-03:00");
  it("usa o texto padrão quando o escritório não escreveu um", () => {
    expect(textoNaoConfirmado(e, "Maria", inicio)).toBe("Olá, Maria! Infelizmente Dra. Ana não conseguiu confirmar a consulta de terça-feira, 15/12 às 14:00. Agradecemos o contato.");
  });
  it("usa o texto do escritório, com {nome}, {data} e {advogado}", () => {
    expect(textoNaoConfirmado({ ...e, msg_pedido_nao_confirmado: "Oi {nome}, {advogado} não pode em {data}. {nome}, obrigado!" }, "João", inicio))
      .toBe("Oi João, Dra. Ana não pode em terça-feira, 15/12 às 14:00. João, obrigado!");
    expect(textoNaoConfirmado({ ...e, msg_pedido_nao_confirmado: "   " }, "João", inicio)).toMatch(/^Olá, João! Infelizmente/);
  });
});

d("pedidos de consulta", () => {
  const pool = url ? criarPool(url) : (null as unknown as ReturnType<typeof criarPool>);
  const criados: Date[] = [];
  const banco = new Banco(pool, { aoCriarPedido: (q) => criados.push(q) });
  let e: Escritorio;
  let wa: CanalFalso;

  beforeEach(async () => {
    criados.length = 0;
    await pool.query("TRUNCATE pedidos_consulta, followups, agendamentos, mensagens, contatos, escritorios RESTART IDENTITY CASCADE");
    const todos = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((i) => [String(i), [["08:00", "20:00"]]]));
    const r = await pool.query(
      `INSERT INTO escritorios (nome, advogado_nome, advogado_whatsapp, areas_atuacao, endereco, horarios, uazapi_url, uazapi_token)
       VALUES ('Souza Advocacia', 'Dra. Ana', '5511900000000', 'trabalhista', 'Rua A, 1', $1, 'https://x', 'tok') RETURNING id`,
      [JSON.stringify(todos)],
    );
    e = await banco.escritorioPorId(r.rows[0].id);
    wa = new CanalFalso();
  });
  afterAll(() => pool?.end());

  const pedir = async (horasAteInicio = 48, waId = "5511988887777", expiraMin = 30) => {
    const c = await banco.obterOuCriarContato(e.id, waId);
    await banco.atualizarLead(c.id, { nome: "Maria Silva", status: "qualificado" });
    const inicio = new Date(Date.now() + horasAteInicio * 3_600_000);
    const p = await banco.criarPedido({
      escritorioId: e.id, contatoId: c.id, inicio, fim: new Date(inicio.getTime() + 3_600_000), modalidade: "online",
      nomeCliente: "Maria Silva", expiraEm: new Date(Date.now() + expiraMin * 60_000),
    });
    return { c, p, inicio };
  };
  const deps = (google = new AgendaMemoria()) => {
    const sistema = new AgendaBanco(pool, e.id);
    return { google, banco, canal: wa, agenda: new AgendaCombinada(google, sistema), agendaSistema: sistema };
  };
  const statusPedido = async (id: number) => (await pool.query("SELECT status FROM pedidos_consulta WHERE id = $1", [id])).rows[0].status;

  it("pedido novo do mesmo cliente substitui o anterior; servidor sabe o prazo", async () => {
    const a = await pedir(48);
    const b = await pedir(72);
    expect(await statusPedido(a.p.id)).toBe("cancelado");
    expect(await statusPedido(b.p.id)).toBe("pendente");
    expect((await banco.ultimoPedido(a.c.id))?.id).toBe(b.p.id);
    expect(criados).toHaveLength(2);
    expect((await banco.proximoPrazoUrgente())?.getTime()).toBe(new Date(b.p.expira_em).getTime());
    expect(await banco.cancelarPedido(a.c.id)).toBe(true);
    expect(await banco.cancelarPedido(a.c.id)).toBe(false);
  });

  it("aprovar cria a consulta no Google, com lembretes, e confirma ao cliente; duas vezes não", async () => {
    const { p, c } = await pedir();
    const dp = deps();
    const r = await aprovarPedido(dp, e, p.id);
    expect(r.avisos).toEqual([]);
    expect(dp.google.eventos.size).toBe(1);
    expect((await pool.query("SELECT status FROM agendamentos")).rows).toEqual([{ status: "agendado" }]);
    expect((await pool.query("SELECT status FROM contatos WHERE id = $1", [c.id])).rows[0].status).toBe("agendado");
    expect(wa.enviados).toHaveLength(1);
    expect(wa.enviados[0].texto).toMatch(/^Olá, Maria! Sua consulta com Dra\. Ana está confirmada: .*online/);
    expect((await pool.query("SELECT autor FROM mensagens")).rows).toEqual([{ autor: "bot" }]); // aparece na conversa
    await expect(aprovarPedido(dp, e, p.id)).rejects.toThrow(/já foi aprovado/);
    expect((await pool.query("SELECT count(*)::int n FROM agendamentos")).rows[0].n).toBe(1);
  });

  it("horário ocupado depois do pedido: não aprova e o pedido continua aberto", async () => {
    const { p, inicio } = await pedir();
    const dp = deps();
    dp.google.eventos.set("audiencia", { inicio: new Date(inicio.getTime() + 30 * 60_000), fim: new Date(inicio.getTime() + 90 * 60_000), titulo: "Audiência" });
    await expect(aprovarPedido(dp, e, p.id)).rejects.toThrow(/ocupado depois do pedido/);
    expect(await statusPedido(p.id)).toBe("pendente");
    expect(wa.enviados).toHaveLength(0);

    // Outro cliente já aprovado no mesmo horário também bloqueia.
    dp.google.eventos.clear();
    const outro = await pedir(48, "5511911112222");
    await pool.query("UPDATE pedidos_consulta SET inicio = $2, fim = $3 WHERE id = $1", [outro.p.id, inicio, new Date(inicio.getTime() + 3_600_000)]);
    await aprovarPedido(dp, e, outro.p.id);
    await expect(aprovarPedido(dp, e, p.id)).rejects.toThrow(/ocupado/);
  });

  it("não aprova pedido cujo horário já passou", async () => {
    const { p } = await pedir(-1);
    await expect(aprovarPedido(deps(), e, p.id)).rejects.toThrow(/já passou/);
  });

  it("recusar manda a mensagem do escritório e tira o contato do funil", async () => {
    await pool.query("UPDATE escritorios SET msg_pedido_nao_confirmado = 'Oi {nome}, não conseguimos atender. Abraço, {advogado}.' WHERE id = $1", [e.id]);
    e = await banco.escritorioPorId(e.id);
    const { p, c } = await pedir();
    const r = await encerrarPedido({ banco, canal: wa }, e, p.id, "recusado");
    expect(r?.aviso).toBeNull();
    expect(wa.enviados).toEqual([{ para: "5511988887777", texto: "Oi Maria, não conseguimos atender. Abraço, Dra. Ana." }]);
    expect(await statusPedido(p.id)).toBe("recusado");
    expect((await pool.query("SELECT status FROM contatos WHERE id = $1", [c.id])).rows[0].status).toBe("perdido");
    expect(await encerrarPedido({ banco, canal: wa }, e, p.id, "recusado")).toBeNull();
    await expect(aprovarPedido(deps(), e, p.id)).rejects.toThrow(/já foi recusado/);
  });

  it("expira só o que venceu, com a mensagem padrão, sem tirar o contato do funil", async () => {
    const vencido = await pedir(48, "5511911110000");
    const emDia = await pedir(48, "5511922220000");
    await pool.query("UPDATE pedidos_consulta SET expira_em = now() - interval '1 minute' WHERE id = $1", [vencido.p.id]);
    await expirarPedidos({ banco, canalPara: () => wa });
    expect(await statusPedido(vencido.p.id)).toBe("expirado");
    expect(await statusPedido(emDia.p.id)).toBe("pendente");
    expect(wa.enviados).toHaveLength(1);
    expect(wa.enviados[0]).toMatchObject({ para: "5511911110000" });
    expect(wa.enviados[0].texto).toMatch(/^Olá, Maria! Infelizmente Dra\. Ana não conseguiu confirmar/);
    expect((await pool.query("SELECT status FROM contatos WHERE id = $1", [vencido.c.id])).rows[0].status).toBe("qualificado");
  });

  it("aviso ao advogado vai por push; sem aparelho, pelo WhatsApp pessoal com link", async () => {
    const enviados: any[] = [];
    const aviso = { titulo: "Aprovar consulta: Maria", corpo: "terça-feira, 15/12 às 14:00 · Online.", validadeSeg: 1800 };
    await avisarPedido({ canalPara: () => wa as any, push: { enviarParaTodos: async (n: any) => { enviados.push(n); return 1; } } }, e, aviso);
    expect(enviados[0]).toMatchObject({ titulo: aviso.titulo, url: "/painel/agenda", validadeSeg: 1800 });
    expect(wa.enviados).toHaveLength(0);

    await avisarPedido({ canalPara: () => wa as any, push: { enviarParaTodos: async () => 0 }, urlPublica: "https://painel.x" }, e, aviso);
    expect(wa.enviados).toEqual([{ para: "5511900000000", texto: "🔔 Assistente virtual: Aprovar consulta: Maria. terça-feira, 15/12 às 14:00 · Online.\nhttps://painel.x/painel/agenda" }]);
  });
});
