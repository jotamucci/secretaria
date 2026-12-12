// Conversão entre o formulário de escritório e o banco. Funções puras, testadas.

import type { Horarios } from "../tipos.js";

export const DIAS_SEMANA = ["Domingo", "Segunda", "Terça", "Quarta", "Quinta", "Sexta", "Sábado"];

/** {"1":[["09:00","12:00"]]} -> "09:00-12:00" para o dia 1 */
export function horariosParaTexto(h: Horarios, dia: number): string {
  return (h[String(dia)] ?? []).map(([a, b]) => `${a}-${b}`).join(", ");
}

/** "09:00-12:00, 14:00-18:00" -> [["09:00","12:00"],["14:00","18:00"]]. Lança erro legível se inválido. */
export function textoParaJanelas(texto: string, nomeDia: string): Array<[string, string]> {
  const limpo = texto.trim();
  if (!limpo) return [];
  return limpo.split(/[,;]/).map((parte) => {
    const m = /^\s*(\d{1,2})(?::(\d{2}))?\s*(?:-|–|às|a)\s*(\d{1,2})(?::(\d{2}))?\s*$/i.exec(parte);
    if (!m) throw new Error(`${nomeDia}: não entendi "${parte.trim()}". Use o formato 09:00-12:00.`);
    const ini = `${m[1].padStart(2, "0")}:${m[2] ?? "00"}`;
    const fim = `${m[3].padStart(2, "0")}:${m[4] ?? "00"}`;
    const valida = (x: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(x);
    if (!valida(ini) || !valida(fim)) throw new Error(`${nomeDia}: horário inválido em "${parte.trim()}".`);
    if (ini >= fim) throw new Error(`${nomeDia}: o início (${ini}) precisa ser antes do fim (${fim}).`);
    return [ini, fim] as [string, string];
  });
}

export interface DadosEscritorio {
  nome: string;
  advogado_nome: string;
  advogado_whatsapp: string | null;
  areas_atuacao: string;
  endereco: string | null;
  atende_online: boolean;
  duracao_consulta_min: number;
  antecedencia_min_horas: number;
  lembrete_advogado_min: number;
  horarios: Horarios;
  instrucoes_extras: string | null;
  msg_pedido_nao_confirmado: string | null;
  uazapi_url: string | null;
  uazapi_token?: string; // ausente = manter o atual
  google_calendar_id: string | null;
  retomar_bot_horas: number;
  ativo: boolean;
}

const texto = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const opcional = (v: unknown) => texto(v) || null;
const inteiro = (v: unknown, nome: string, min: number, max: number) => {
  const n = Number(texto(v));
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${nome}: informe um número entre ${min} e ${max}.`);
  return n;
};

/** Valida o formulário enviado. Lança Error com mensagem para mostrar ao usuário. */
export function lerFormularioEscritorio(f: Record<string, unknown>): DadosEscritorio {
  const obrig = (campo: string, nome: string) => {
    const v = texto(f[campo]);
    if (!v) throw new Error(`Preencha o campo "${nome}".`);
    return v;
  };
  const horarios: Horarios = {};
  DIAS_SEMANA.forEach((nomeDia, i) => {
    const janelas = textoParaJanelas(texto(f[`dia_${i}`]), nomeDia);
    if (janelas.length) horarios[String(i)] = janelas;
  });
  if (!Object.keys(horarios).length) throw new Error("Informe o horário de atendimento de pelo menos um dia.");

  const whatsapp = texto(f.advogado_whatsapp).replace(/\D/g, "");
  if (whatsapp && (whatsapp.length < 12 || whatsapp.length > 13))
    throw new Error("WhatsApp do advogado: use DDI + DDD + número, só dígitos (ex.: 5511999999999).");

  const url = texto(f.uazapi_url).replace(/\/+$/, "");
  if (url && !/^https:\/\/[^\s/]+/.test(url)) throw new Error("URL da Uazapi: deve começar com https://");

  const endereco = opcional(f.endereco);
  const atendeOnline = f.atende_online === "on";
  if (!endereco && !atendeOnline) throw new Error("Informe um endereço ou marque que atende online.");

  const token = texto(f.uazapi_token);
  return {
    nome: obrig("nome", "Nome do escritório"),
    advogado_nome: obrig("advogado_nome", "Nome do advogado"),
    advogado_whatsapp: whatsapp || null,
    areas_atuacao: obrig("areas_atuacao", "Áreas de atuação"),
    endereco,
    atende_online: atendeOnline,
    duracao_consulta_min: inteiro(f.duracao_consulta_min, "Duração da consulta (min)", 15, 240),
    antecedencia_min_horas: inteiro(f.antecedencia_min_horas, "Antecedência mínima (h)", 0, 168),
    // Formulários antigos não mandam o campo: vale o padrão de 15 minutos.
    lembrete_advogado_min: texto(f.lembrete_advogado_min) === "" ? 15 : inteiro(f.lembrete_advogado_min, "Lembrete ao advogado (min)", 0, 240),
    horarios,
    instrucoes_extras: opcional(f.instrucoes_extras),
    msg_pedido_nao_confirmado: (() => {
      const m = opcional(f.msg_pedido_nao_confirmado);
      if (m && m.length > 1000) throw new Error("Mensagem de consulta não confirmada: use no máximo 1000 caracteres.");
      return m;
    })(),
    uazapi_url: url || null,
    ...(token ? { uazapi_token: token } : {}),
    google_calendar_id: opcional(f.google_calendar_id),
    retomar_bot_horas: inteiro(f.retomar_bot_horas, "Retomar assistente após (h)", 1, 720),
    ativo: f.ativo === "on",
  };
}
