// Acesso ao Postgres.

import pg from "pg";
import type { Agendamento, Contato, Escritorio, PedidoConsulta, Repositorio } from "./tipos.js";

export const HORAS = 3_600_000;

/** Recusa valores colados errado (com "psql", aspas, espaço ou "DATABASE_URL=" na frente). */
export function validarDatabaseUrl(url: string | undefined): string {
  if (!url) throw new Error("DATABASE_URL não definida");
  if (!/^postgres(ql)?:\/\/[^\s'"]+$/.test(url))
    throw new Error(
      "DATABASE_URL inválida: o valor deve começar exatamente com postgresql:// e não pode ter espaços, aspas, " +
        "\"psql\" ou \"DATABASE_URL=\" antes. Copie só a URL de conexão.",
    );
  return url;
}

export function criarPool(url: string) {
  return new pg.Pool({ connectionString: validarDatabaseUrl(url), max: 10 });
}

export type Pool = pg.Pool;

export interface MensagemHistorico {
  autor: "cliente" | "bot" | "humano" | "sistema";
  texto: string;
  criado_em: Date;
}

export interface OpcoesBanco {
  /** Avisado quando um lembrete ao advogado é programado (o servidor usa para não chegar atrasado). */
  aoProgramarLembreteAdvogado?: (quando: Date) => void;
  /** Avisado quando um pedido de consulta é criado, com o prazo dele (o servidor usa para expirar na hora). */
  aoCriarPedido?: (expiraEm: Date) => void;
}

export type StatusPedido = PedidoConsulta["status"];
export type LinhaPedido = PedidoConsulta & { escritorio_id: number; contato_id: number; nome_cliente: string; agendamento_id: number | null };
const COLUNAS_PEDIDO = "id, escritorio_id, contato_id, inicio, fim, modalidade, nome_cliente, status, expira_em, agendamento_id, decidido_em";

/** Programa o lembrete ao advogado de uma consulta, se o escritório o usa e ainda há tempo. Retorna o horário ou null. */
const SQL_LEMBRETE_ADVOGADO = `
  INSERT INTO followups (escritorio_id, contato_id, agendamento_id, tipo, executar_em)
  SELECT a.escritorio_id, a.contato_id, a.id, 'lembrete_advogado', a.inicio - make_interval(mins => e.lembrete_advogado_min)
  FROM agendamentos a JOIN escritorios e ON e.id = a.escritorio_id
  WHERE a.id = $1 AND a.status = 'agendado' AND e.lembrete_advogado_min > 0
    AND a.inicio - make_interval(mins => e.lembrete_advogado_min) > now()
    AND NOT EXISTS (SELECT 1 FROM followups f WHERE f.agendamento_id = a.id AND f.tipo = 'lembrete_advogado' AND f.status <> 'cancelado')
  RETURNING executar_em`;

export class Banco implements Repositorio {
  constructor(private pool: Pool, private opcoes: OpcoesBanco = {}) {}

  async escritorioPorSegredo(segredo: string): Promise<Escritorio | null> {
    const r = await this.pool.query("SELECT * FROM escritorios WHERE webhook_segredo = $1 AND ativo", [segredo]);
    return r.rows[0] ?? null;
  }

  async escritorioPorId(id: number): Promise<Escritorio> {
    return (await this.pool.query("SELECT * FROM escritorios WHERE id = $1", [id])).rows[0];
  }

  async obterOuCriarContato(escritorioId: number, waId: string): Promise<Contato> {
    const r = await this.pool.query(
      `INSERT INTO contatos (escritorio_id, wa_id) VALUES ($1, $2)
       ON CONFLICT (escritorio_id, wa_id) DO UPDATE SET wa_id = EXCLUDED.wa_id
       RETURNING *`,
      [escritorioId, waId],
    );
    return r.rows[0];
  }

  async contato(id: number): Promise<Contato> {
    return (await this.pool.query("SELECT * FROM contatos WHERE id = $1", [id])).rows[0];
  }

  /** Grava a mensagem recebida. Retorna false se ela já tinha sido processada (a Meta reenvia webhooks). */
  async registrarMensagemCliente(contatoId: number, texto: string, waMessageId: string, quando: Date): Promise<boolean> {
    const r = await this.pool.query(
      `INSERT INTO mensagens (contato_id, autor, texto, wa_message_id, criado_em) VALUES ($1, 'cliente', $2, $3, $4)
       ON CONFLICT (wa_message_id) DO NOTHING RETURNING id`,
      [contatoId, texto, waMessageId, quando],
    );
    if (!r.rowCount) return false;
    await this.pool.query("UPDATE contatos SET ultima_msg_cliente_em = $2 WHERE id = $1", [contatoId, quando]);
    // Cliente respondeu: cancela as cobranças de retorno pendentes.
    await this.pool.query(
      "UPDATE followups SET status = 'cancelado' WHERE contato_id = $1 AND tipo = 'lead_sem_resposta' AND status = 'pendente'",
      [contatoId],
    );
    return true;
  }

  async registrarMensagemSaida(contatoId: number, autor: "bot" | "humano" | "sistema", texto: string, waMessageId?: string) {
    await this.pool.query("INSERT INTO mensagens (contato_id, autor, texto, wa_message_id) VALUES ($1, $2, $3, $4)", [
      contatoId, autor, texto, waMessageId ?? null,
    ]);
  }

  async historico(contatoId: number, limite = 40): Promise<MensagemHistorico[]> {
    const r = await this.pool.query(
      "SELECT autor, texto, criado_em FROM mensagens WHERE contato_id = $1 ORDER BY criado_em DESC, id DESC LIMIT $2",
      [contatoId, limite],
    );
    return r.rows.reverse();
  }

  async definirOptOut(contatoId: number, valor: boolean) {
    await this.pool.query("UPDATE contatos SET opt_out = $2 WHERE id = $1", [contatoId, valor]);
    if (valor)
      await this.pool.query(
        "UPDATE followups SET status = 'cancelado' WHERE contato_id = $1 AND tipo IN ('lead_sem_resposta','pos_consulta') AND status = 'pendente'",
        [contatoId],
      );
  }

  /** O advogado mandou mensagem pelo celular: grava e pausa a assistente nessa conversa. */
  async registrarMensagemHumano(contatoId: number, texto: string, waMessageId: string, quando: Date): Promise<boolean> {
    const r = await this.pool.query(
      `INSERT INTO mensagens (contato_id, autor, texto, wa_message_id, criado_em) VALUES ($1, 'humano', $2, $3, $4)
       ON CONFLICT (wa_message_id) DO NOTHING RETURNING id`,
      [contatoId, texto, waMessageId, quando],
    );
    if (!r.rowCount) return false;
    await this.pool.query(
      `UPDATE contatos SET ultima_msg_humano_em = $2, bot_pausado = TRUE, motivo_pausa = 'advogado respondeu pelo celular'
       WHERE id = $1`,
      [contatoId, quando],
    );
    await this.pool.query(
      "UPDATE followups SET status = 'cancelado' WHERE contato_id = $1 AND tipo = 'lead_sem_resposta' AND status = 'pendente'",
      [contatoId],
    );
    return true;
  }

  async retomarBot(contatoId: number) {
    await this.pool.query("UPDATE contatos SET bot_pausado = FALSE, motivo_pausa = NULL WHERE id = $1", [contatoId]);
  }

  // ---- Repositorio (usado pelas ferramentas do agente) ----

  async atualizarLead(contatoId: number, dados: Partial<Pick<Contato, "nome" | "area_direito" | "resumo_caso" | "urgente" | "status">>) {
    const campos = Object.entries(dados).filter(([, v]) => v !== undefined);
    if (!campos.length) return;
    const sets = campos.map(([k], i) => `${k} = $${i + 2}`).join(", ");
    await this.pool.query(`UPDATE contatos SET ${sets} WHERE id = $1`, [contatoId, ...campos.map(([, v]) => v)]);
  }

  async agendamentosFuturos(contatoId: number): Promise<Agendamento[]> {
    const r = await this.pool.query(
      "SELECT id, inicio, fim, modalidade, status FROM agendamentos WHERE contato_id = $1 AND status = 'agendado' AND inicio > now() ORDER BY inicio",
      [contatoId],
    );
    return r.rows;
  }

  async criarAgendamento(a: {
    escritorioId: number; contatoId: number; inicio: Date; fim: Date; modalidade: "presencial" | "online"; googleEventId: string | null;
  }): Promise<Agendamento> {
    const cli = await this.pool.connect();
    try {
      await cli.query("BEGIN");
      const r = await cli.query(
        `INSERT INTO agendamentos (escritorio_id, contato_id, inicio, fim, modalidade, google_event_id)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, inicio, fim, modalidade, status`,
        [a.escritorioId, a.contatoId, a.inicio, a.fim, a.modalidade, a.googleEventId],
      );
      const ag: Agendamento = r.rows[0];
      // Lembrete 24h antes (ou 3h antes, se a consulta for marcada em cima da hora).
      const agora = Date.now();
      const lembrete = a.inicio.getTime() - 24 * HORAS > agora ? a.inicio.getTime() - 24 * HORAS
        : a.inicio.getTime() - 3 * HORAS > agora ? a.inicio.getTime() - 3 * HORAS : null;
      if (lembrete)
        await cli.query(
          "INSERT INTO followups (escritorio_id, contato_id, agendamento_id, tipo, executar_em) VALUES ($1, $2, $3, 'lembrete_consulta', $4)",
          [a.escritorioId, a.contatoId, ag.id, new Date(lembrete)],
        );
      await cli.query(
        "INSERT INTO followups (escritorio_id, contato_id, agendamento_id, tipo, executar_em) VALUES ($1, $2, $3, 'pos_consulta', $4)",
        [a.escritorioId, a.contatoId, ag.id, new Date(a.fim.getTime() + 2 * HORAS)],
      );
      const lembreteAdv = await cli.query(SQL_LEMBRETE_ADVOGADO, [ag.id]);
      await cli.query(
        "UPDATE followups SET status = 'cancelado' WHERE contato_id = $1 AND tipo = 'lead_sem_resposta' AND status = 'pendente'",
        [a.contatoId],
      );
      await cli.query("COMMIT");
      if (lembreteAdv.rows[0]) this.opcoes.aoProgramarLembreteAdvogado?.(lembreteAdv.rows[0].executar_em);
      return ag;
    } catch (e: any) {
      await cli.query("ROLLBACK");
      if (e?.code === "23505") throw new Error("esse horário acabou de ser ocupado por outra pessoa");
      throw e;
    } finally {
      cli.release();
    }
  }

  async cancelarAgendamento(contatoId: number, agendamentoId: number) {
    const r = await this.pool.query(
      "UPDATE agendamentos SET status = 'cancelado' WHERE id = $1 AND contato_id = $2 AND status = 'agendado' RETURNING google_event_id",
      [agendamentoId, contatoId],
    );
    if (!r.rowCount) return null;
    await this.pool.query("UPDATE followups SET status = 'cancelado' WHERE agendamento_id = $1 AND status = 'pendente'", [agendamentoId]);
    return { googleEventId: r.rows[0].google_event_id as string | null };
  }

  /** Consulta marcada à mão sem avisar o cliente: cancela o lembrete e a mensagem pós-consulta dele (o do advogado fica). */
  async cancelarFollowupsAoCliente(agendamentoId: number) {
    await this.pool.query(
      "UPDATE followups SET status = 'cancelado' WHERE agendamento_id = $1 AND tipo IN ('lembrete_consulta','pos_consulta') AND status = 'pendente'",
      [agendamentoId],
    );
  }

  async pausarBot(contatoId: number, motivo: string) {
    // Pausa por transferência só termina quando o advogado responder (zera a marca da última resposta dele).
    await this.pool.query("UPDATE contatos SET bot_pausado = TRUE, motivo_pausa = $2, ultima_msg_humano_em = NULL WHERE id = $1", [contatoId, motivo]);
  }

  // ---- Pedidos de consulta (aguardando o advogado) ----

  async criarPedido(p: {
    escritorioId: number; contatoId: number; inicio: Date; fim: Date; modalidade: "presencial" | "online"; nomeCliente: string; expiraEm: Date;
  }): Promise<PedidoConsulta> {
    const cli = await this.pool.connect();
    try {
      await cli.query("BEGIN");
      await cli.query("UPDATE pedidos_consulta SET status = 'cancelado', decidido_em = now() WHERE contato_id = $1 AND status = 'pendente'", [p.contatoId]);
      const r = await cli.query(
        `INSERT INTO pedidos_consulta (escritorio_id, contato_id, inicio, fim, modalidade, nome_cliente, expira_em)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLUNAS_PEDIDO}`,
        [p.escritorioId, p.contatoId, p.inicio, p.fim, p.modalidade, p.nomeCliente, p.expiraEm],
      );
      // Já pediu consulta: não faz sentido cobrar retorno.
      await cli.query(
        "UPDATE followups SET status = 'cancelado' WHERE contato_id = $1 AND tipo = 'lead_sem_resposta' AND status = 'pendente'",
        [p.contatoId],
      );
      await cli.query("COMMIT");
      this.opcoes.aoCriarPedido?.(r.rows[0].expira_em);
      return r.rows[0];
    } catch (e) {
      await cli.query("ROLLBACK");
      throw e;
    } finally {
      cli.release();
    }
  }

  async ultimoPedido(contatoId: number): Promise<PedidoConsulta | null> {
    const r = await this.pool.query(
      `SELECT ${COLUNAS_PEDIDO} FROM pedidos_consulta WHERE contato_id = $1 AND status <> 'cancelado' AND criado_em > now() - interval '30 days'
       ORDER BY id DESC LIMIT 1`,
      [contatoId],
    );
    return r.rows[0] ?? null;
  }

  async cancelarPedido(contatoId: number): Promise<boolean> {
    const r = await this.pool.query(
      "UPDATE pedidos_consulta SET status = 'cancelado', decidido_em = now() WHERE contato_id = $1 AND status = 'pendente'",
      [contatoId],
    );
    return (r.rowCount ?? 0) > 0;
  }

  async pedido(id: number): Promise<LinhaPedido | null> {
    return (await this.pool.query(`SELECT ${COLUNAS_PEDIDO} FROM pedidos_consulta WHERE id = $1`, [id])).rows[0] ?? null;
  }

  /** Troca o status de um pedido que ainda está como `de`. Retorna null se outro processo já decidiu. */
  async mudarStatusPedido(id: number, de: StatusPedido, para: StatusPedido, agendamentoId: number | null = null): Promise<LinhaPedido | null> {
    const r = await this.pool.query(
      `UPDATE pedidos_consulta SET status = $3, decidido_em = CASE WHEN $3 = 'pendente' THEN NULL ELSE now() END,
         agendamento_id = COALESCE($4, agendamento_id)
       WHERE id = $1 AND status = $2 RETURNING ${COLUNAS_PEDIDO}`,
      [id, de, para, agendamentoId],
    );
    return r.rows[0] ?? null;
  }

  /** Pedidos em aberto cujo prazo já passou. */
  async pedidosVencidos(limite = 50): Promise<number[]> {
    const r = await this.pool.query(
      "SELECT id FROM pedidos_consulta WHERE status = 'pendente' AND expira_em <= now() ORDER BY expira_em LIMIT $1",
      [limite],
    );
    return r.rows.map((x) => x.id);
  }

  // ---- Follow-up ----

  /** Agenda uma cobrança de retorno para lead que ainda não marcou consulta. */
  async agendarRetornoLead(escritorioId: number, contatoId: number, quando: Date) {
    await this.pool.query(
      `INSERT INTO followups (escritorio_id, contato_id, tipo, executar_em)
       SELECT $1, $2, 'lead_sem_resposta', $3
       WHERE NOT EXISTS (SELECT 1 FROM followups WHERE contato_id = $2 AND tipo = 'lead_sem_resposta' AND status = 'pendente')`,
      [escritorioId, contatoId, quando],
    );
  }

  /** Quantas cobranças de retorno já foram enviadas desde a última mensagem do cliente. */
  async retornosEnviadosDesdeUltimaMsg(contatoId: number): Promise<number> {
    const r = await this.pool.query(
      `SELECT count(*)::int AS n FROM followups f JOIN contatos c ON c.id = f.contato_id
       WHERE f.contato_id = $1 AND f.tipo = 'lead_sem_resposta' AND f.status = 'enviado'
         AND f.executar_em > COALESCE(c.ultima_msg_cliente_em, 'epoch')`,
      [contatoId],
    );
    return r.rows[0].n;
  }

  /** Pega follow-ups vencidos e já os marca como "em envio" para não duplicar entre processos. */
  async reservarFollowupsVencidos(limite = 50) {
    const r = await this.pool.query(
      `UPDATE followups SET status = 'enviado'
       WHERE id IN (SELECT id FROM followups WHERE status = 'pendente' AND executar_em <= now()
                    ORDER BY executar_em LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING id, escritorio_id, contato_id, agendamento_id, tipo`,
      [limite],
    );
    return r.rows as Array<{ id: number; escritorio_id: number; contato_id: number; agendamento_id: number | null; tipo: string }>;
  }

  async marcarFollowup(id: number, status: "enviado" | "cancelado" | "falhou", erro?: string) {
    await this.pool.query("UPDATE followups SET status = $2, erro = $3 WHERE id = $1", [id, status, erro ?? null]);
  }

  /**
   * Refaz os lembretes ao advogado ainda não enviados de um escritório, depois que
   * a antecedência (ou o liga/desliga) mudou no painel.
   */
  async reprogramarLembretesAdvogado(escritorioId: number) {
    await this.pool.query(
      "DELETE FROM followups WHERE escritorio_id = $1 AND tipo = 'lembrete_advogado' AND status = 'pendente'",
      [escritorioId],
    );
    const ags = await this.pool.query(
      "SELECT id FROM agendamentos WHERE escritorio_id = $1 AND status = 'agendado' AND inicio > now()",
      [escritorioId],
    );
    for (const { id } of ags.rows) {
      const r = await this.pool.query(SQL_LEMBRETE_ADVOGADO, [id]);
      if (r.rows[0]) this.opcoes.aoProgramarLembreteAdvogado?.(r.rows[0].executar_em);
    }
  }

  /** Horário do próximo lembrete ao advogado ainda pendente (null se não há). */
  async proximoLembreteAdvogado(): Promise<Date | null> {
    const r = await this.pool.query("SELECT min(executar_em) AS m FROM followups WHERE tipo = 'lembrete_advogado' AND status = 'pendente'");
    return r.rows[0]?.m ?? null;
  }

  /** O que vence primeiro: um lembrete ao advogado ou o prazo de um pedido de consulta (null se nada). */
  async proximoPrazoUrgente(): Promise<Date | null> {
    const r = await this.pool.query(`SELECT least(
      (SELECT min(executar_em) FROM followups WHERE tipo = 'lembrete_advogado' AND status = 'pendente'),
      (SELECT min(expira_em) FROM pedidos_consulta WHERE status = 'pendente')) AS m`);
    return r.rows[0]?.m ?? null;
  }

  async agendamento(id: number): Promise<(Agendamento & { contato_id: number }) | null> {
    return (await this.pool.query("SELECT * FROM agendamentos WHERE id = $1", [id])).rows[0] ?? null;
  }
}
