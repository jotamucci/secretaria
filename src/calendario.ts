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

/** Lê a chave JSON da conta de serviço. Devolve o e-mail dela (com quem o advogado compartilha a agenda) ou um erro legível. */
export function lerCredencialGoogle(json: string | undefined): { credencial: string; email: string } | { erro: string } | null {
  if (!json?.trim()) return null;
  try {
    const c = JSON.parse(json);
    if (!c.client_email || !c.private_key) return { erro: "o JSON não tem client_email e private_key. Use a chave da conta de serviço (Chaves → Adicionar chave → JSON)." };
    return { credencial: json, email: String(c.client_email) };
  } catch {
    return { erro: "o conteúdo não é um JSON válido. Cole o arquivo inteiro, do { ao }." };
  }
}

/**
 * Google + banco: considera ocupado tanto o que está no Google Agenda do advogado quanto
 * as consultas já marcadas no sistema (cobre o caso de um evento que não chegou ao Google).
 */
export class AgendaCombinada implements Agenda {
  constructor(private google: Agenda, private banco: Agenda) {}
  async ocupados(de: Date, ate: Date) {
    const [g, b] = await Promise.all([this.google.ocupados(de, ate), this.banco.ocupados(de, ate)]);
    return [...g, ...b];
  }
  criarEvento(e: { inicio: Date; fim: Date; titulo: string; descricao: string }) {
    return this.google.criarEvento(e);
  }
  removerEvento(id: string) {
    return this.google.removerEvento(id);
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
