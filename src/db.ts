// Acesso ao Postgres.

import pg from "pg";
import type { Agendamento, Contato, Escritorio, Repositorio } from "./tipos.js";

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

export class Banco implements Repositorio {
  constructor(private pool: Pool) {}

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
      await cli.query(
        "UPDATE followups SET status = 'cancelado' WHERE contato_id = $1 AND tipo = 'lead_sem_resposta' AND status = 'pendente'",
        [a.contatoId],
      );
      await cli.query("COMMIT");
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

  async pausarBot(contatoId: number, motivo: string) {
    // Pausa por transferência só termina quando o advogado responder (zera a marca da última resposta dele).
    await this.pool.query("UPDATE contatos SET bot_pausado = TRUE, motivo_pausa = $2, ultima_msg_humano_em = NULL WHERE id = $1", [contatoId, motivo]);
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

  async agendamento(id: number): Promise<(Agendamento & { contato_id: number }) | null> {
    return (await this.pool.query("SELECT * FROM agendamentos WHERE id = $1", [id])).rows[0] ?? null;
  }
}
