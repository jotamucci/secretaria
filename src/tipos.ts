// Tipos de domínio compartilhados.

export type Horarios = Record<string, Array<[string, string]>>; // "1" -> [["09:00","12:00"]]

export interface Escritorio {
  id: number;
  nome: string;
  advogado_nome: string;
  advogado_whatsapp: string | null;
  uazapi_url: string | null;
  uazapi_token: string | null;
  webhook_segredo: string | null;
  retomar_bot_horas: number;
  ativo: boolean;
  areas_atuacao: string;
  endereco: string | null;
  atende_online: boolean;
  duracao_consulta_min: number;
  antecedencia_min_horas: number;
  lembrete_advogado_min: number; // minutos antes da consulta; 0 = desligado
  horarios: Horarios;
  fuso_offset: string; // "-03:00"
  google_calendar_id: string | null;
  instrucoes_extras: string | null;
  /** Mensagem ao cliente quando o pedido de consulta é recusado ou expira (null = texto padrão). */
  msg_pedido_nao_confirmado?: string | null;
}

export type StatusContato = "novo" | "qualificado" | "agendado" | "cliente" | "perdido";

export interface Contato {
  id: number;
  escritorio_id: number;
  wa_id: string;
  nome: string | null;
  status: StatusContato;
  area_direito: string | null;
  resumo_caso: string | null;
  urgente: boolean;
  opt_out: boolean;
  bot_pausado: boolean;
  motivo_pausa?: string | null;
  ultima_msg_cliente_em: Date | null;
  ultima_msg_humano_em?: Date | null;
}

export interface Agendamento {
  id: number;
  inicio: Date;
  fim: Date;
  modalidade: "presencial" | "online";
  status: "agendado" | "cancelado" | "realizado" | "faltou";
}

/** Consulta pedida pela assistente, à espera da aprovação do advogado. Não reserva o horário. */
export interface PedidoConsulta {
  id: number;
  inicio: Date;
  fim: Date;
  modalidade: "presencial" | "online";
  status: "pendente" | "aprovado" | "recusado" | "expirado" | "cancelado";
  expira_em: Date;
  decidido_em?: Date | null;
}

export interface Intervalo {
  inicio: Date;
  fim: Date;
}

/** Agenda externa (Google Calendar em produção, memória no simulador). */
export interface Agenda {
  ocupados(de: Date, ate: Date): Promise<Intervalo[]>;
  criarEvento(e: { inicio: Date; fim: Date; titulo: string; descricao: string }): Promise<string | null>;
  removerEvento(id: string): Promise<void>;
}

/** Operações que as ferramentas do agente podem fazer sobre os dados. */
export interface Repositorio {
  atualizarLead(contatoId: number, dados: Partial<Pick<Contato, "nome" | "area_direito" | "resumo_caso" | "urgente" | "status">>): Promise<void>;
  agendamentosFuturos(contatoId: number): Promise<Agendamento[]>;
  criarAgendamento(a: {
    escritorioId: number; contatoId: number; inicio: Date; fim: Date;
    modalidade: "presencial" | "online"; googleEventId: string | null;
  }): Promise<Agendamento>;
  cancelarAgendamento(contatoId: number, agendamentoId: number): Promise<{ googleEventId: string | null } | null>;
  pausarBot(contatoId: number, motivo: string): Promise<void>;
  /** Registra o pedido (substitui um pedido em aberto do mesmo cliente). */
  criarPedido(p: {
    escritorioId: number; contatoId: number; inicio: Date; fim: Date;
    modalidade: "presencial" | "online"; nomeCliente: string; expiraEm: Date;
  }): Promise<PedidoConsulta>;
  /** Pedido mais recente do cliente nos últimos 30 dias (para a assistente saber em que pé está). */
  ultimoPedido(contatoId: number): Promise<PedidoConsulta | null>;
  /** Desiste do pedido em aberto. Retorna false se não havia. */
  cancelarPedido(contatoId: number): Promise<boolean>;
}

/** Ações de efeito externo disparadas pelas ferramentas. */
export interface Efeitos {
  alertarAdvogado(texto: string): Promise<void>;
  /** Avisa o advogado, na hora, que há um pedido para aprovar (push; sem push, WhatsApp pessoal). */
  avisarPedido(aviso: { titulo: string; corpo: string; validadeSeg: number }): Promise<void>;
}
