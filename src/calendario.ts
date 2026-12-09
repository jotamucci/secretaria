// Agendas: Google Calendar (produção), banco (escritório sem Google) e memória (simulador).

import { google } from "googleapis";
import type { Pool } from "./db.js";
import type { Agenda, Intervalo } from "./tipos.js";

/**
 * Google Calendar via conta de serviço. O advogado compartilha a agenda dele com o
 * e-mail da conta de serviço, com permissão "Fazer alterações nos eventos".
 */
export class GoogleAgenda implements Agenda {
  private cal;
  constructor(credenciaisJson: string, private calendarId: string) {
    const auth = new google.auth.GoogleAuth({
      credentials: JSON.parse(credenciaisJson),
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    this.cal = google.calendar({ version: "v3", auth });
  }

  async ocupados(de: Date, ate: Date): Promise<Intervalo[]> {
    const r = await this.cal.freebusy.query({
      requestBody: { timeMin: de.toISOString(), timeMax: ate.toISOString(), items: [{ id: this.calendarId }] },
    });
    const cal = r.data.calendars?.[this.calendarId];
    if (cal?.errors?.length) throw new Error(`Google Calendar: ${JSON.stringify(cal.errors)}`);
    return (cal?.busy ?? []).map((b) => ({ inicio: new Date(b.start!), fim: new Date(b.end!) }));
  }

  async criarEvento(e: { inicio: Date; fim: Date; titulo: string; descricao: string }) {
    const r = await this.cal.events.insert({
      calendarId: this.calendarId,
      requestBody: {
        summary: e.titulo,
        description: e.descricao,
        start: { dateTime: e.inicio.toISOString() },
        end: { dateTime: e.fim.toISOString() },
      },
    });
    return r.data.id ?? null;
  }

  async removerEvento(id: string) {
    await this.cal.events.delete({ calendarId: this.calendarId, eventId: id });
  }
}

/** Sem Google: considera ocupados apenas os horários já agendados no próprio sistema. */
export class AgendaBanco implements Agenda {
  constructor(private pool: Pool, private escritorioId: number) {}

  async ocupados(de: Date, ate: Date): Promise<Intervalo[]> {
    const r = await this.pool.query(
      "SELECT inicio, fim FROM agendamentos WHERE escritorio_id = $1 AND status = 'agendado' AND inicio < $3 AND fim > $2",
      [this.escritorioId, de, ate],
    );
    return r.rows;
  }
  async criarEvento() {
    return null;
  }
  async removerEvento() {}
}

export class AgendaMemoria implements Agenda {
  eventos = new Map<string, Intervalo & { titulo: string }>();
  constructor(ocupadosIniciais: Intervalo[] = []) {
    ocupadosIniciais.forEach((o, i) => this.eventos.set(`pre${i}`, { ...o, titulo: "Compromisso" }));
  }
  async ocupados(de: Date, ate: Date) {
    return [...this.eventos.values()].filter((e) => e.inicio < ate && e.fim > de);
  }
  async criarEvento(e: { inicio: Date; fim: Date; titulo: string }) {
    const id = `ev${this.eventos.size + 1}`;
    this.eventos.set(id, e);
    return id;
  }
  async removerEvento(id: string) {
    this.eventos.delete(id);
  }
}
