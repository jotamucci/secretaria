// Login do painel: um cookie assinado (HMAC) com validade. Sem dependências externas.

import { createHmac, timingSafeEqual } from "node:crypto";

const NOME_COOKIE = "painel";
const VALIDADE_MS = 7 * 24 * 3_600_000; // 7 dias

function assinar(segredo: string, valor: string) {
  return createHmac("sha256", segredo).update(valor).digest("hex");
}

export function criarCookie(segredo: string, seguro: boolean, agora = Date.now()): string {
  const exp = String(agora + VALIDADE_MS);
  const valor = `${exp}.${assinar(segredo, `painel:${exp}`)}`;
  return `${NOME_COOKIE}=${valor}; Path=/painel; HttpOnly; SameSite=Lax; Max-Age=${VALIDADE_MS / 1000}${seguro ? "; Secure" : ""}`;
}

export function cookieSaida(seguro: boolean): string {
  return `${NOME_COOKIE}=; Path=/painel; HttpOnly; SameSite=Lax; Max-Age=0${seguro ? "; Secure" : ""}`;
}

export function sessaoValida(segredo: string, cabecalhoCookie: string | undefined, agora = Date.now()): boolean {
  const valor = (cabecalhoCookie ?? "")
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${NOME_COOKIE}=`))
    ?.slice(NOME_COOKIE.length + 1);
  if (!valor) return false;
  const [exp, assinatura] = valor.split(".");
  if (!exp || !assinatura || !/^\d+$/.test(exp) || Number(exp) < agora) return false;
  const esperado = Buffer.from(assinar(segredo, `painel:${exp}`), "hex");
  const recebido = Buffer.from(assinatura, "hex");
  return recebido.length === esperado.length && timingSafeEqual(recebido, esperado);
}

export function senhaConfere(digitada: string, correta: string): boolean {
  const a = createHmac("sha256", "cmp").update(digitada).digest();
  const b = createHmac("sha256", "cmp").update(correta).digest();
  return timingSafeEqual(a, b);
}

/** Limite simples de tentativas de login por IP (em memória). */
export class LimiteTentativas {
  private tentativas = new Map<string, { n: number; desde: number }>();
  constructor(private max = 5, private janelaMs = 15 * 60_000) {}
  bloqueado(ip: string, agora = Date.now()): boolean {
    const t = this.tentativas.get(ip);
    if (!t || agora - t.desde > this.janelaMs) return false;
    return t.n >= this.max;
  }
  falhou(ip: string, agora = Date.now()) {
    const t = this.tentativas.get(ip);
    if (!t || agora - t.desde > this.janelaMs) this.tentativas.set(ip, { n: 1, desde: agora });
    else t.n++;
  }
  limpar(ip: string) {
    this.tentativas.delete(ip);
  }
}
