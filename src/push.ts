// Notificações push (Web Push) para o painel instalado na tela inicial.
// As chaves VAPID são geradas na primeira vez e guardadas no banco: nada a configurar no Render.
// No iPhone só funciona com o painel instalado como app (iOS 16.4+) e a permissão concedida dentro dele.

import * as webpush from "web-push";
import type { Pool } from "./db.js";

export interface Inscricao {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface Notificacao {
  titulo: string;
  corpo: string;
  url?: string;
  tag?: string;
  /** Segundos que o serviço de push guarda a mensagem se o aparelho estiver offline. */
  validadeSeg?: number;
}

type Enviar = (sub: Inscricao, payload: string, opcoes: webpush.RequestOptions) => Promise<unknown>;

/** Valida o JSON que o navegador manda ao se inscrever. Retorna null se inválido. */
export function lerInscricao(v: unknown): Inscricao | null {
  const o = v as any;
  const ok = (s: unknown, max: number) => typeof s === "string" && s.length > 0 && s.length <= max;
  if (!o || !ok(o.endpoint, 2000) || !/^https:\/\//.test(o.endpoint) || !ok(o.keys?.p256dh, 200) || !ok(o.keys?.auth, 100)) return null;
  return { endpoint: o.endpoint, keys: { p256dh: o.keys.p256dh, auth: o.keys.auth } };
}

export class Push {
  private chaves: Promise<{ publica: string; privada: string }> | null = null;

  /** subject: https:// do painel (ou mailto:), exigido pelos serviços de push da Apple e do Google. */
  constructor(private pool: Pool, private subject: string, private enviarFn: Enviar = webpush.sendNotification) {}

  /** Chaves VAPID: lê do banco ou gera e grava (a primeira gravação vence, se dois processos tentarem). */
  chavesVapid() {
    this.chaves ??= (async () => {
      const novas = webpush.generateVAPIDKeys();
      await this.pool.query(
        "INSERT INTO configuracoes (chave, valor) VALUES ('vapid', $1) ON CONFLICT (chave) DO NOTHING",
        [JSON.stringify({ publica: novas.publicKey, privada: novas.privateKey })],
      );
      const r = await this.pool.query("SELECT valor FROM configuracoes WHERE chave = 'vapid'");
      return JSON.parse(r.rows[0].valor) as { publica: string; privada: string };
    })().catch((err) => {
      this.chaves = null; // tenta de novo na próxima
      throw err;
    });
    return this.chaves;
  }

  async inscrever(sub: Inscricao, aparelho: string | null) {
    await this.pool.query(
      `INSERT INTO push_inscricoes (endpoint, p256dh, auth, aparelho) VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, aparelho = EXCLUDED.aparelho`,
      [sub.endpoint, sub.keys.p256dh, sub.keys.auth, aparelho?.slice(0, 200) ?? null],
    );
  }

  async remover(endpoint: string) {
    await this.pool.query("DELETE FROM push_inscricoes WHERE endpoint = $1", [endpoint]);
  }

  async quantidade(): Promise<number> {
    return (await this.pool.query("SELECT count(*)::int n FROM push_inscricoes")).rows[0].n;
  }

  /**
   * Envia para todos os aparelhos inscritos. Retorna quantos o serviço de push aceitou.
   * Inscrições expiradas (404/410) são apagadas. Aceitar não garante que o aviso apareceu na tela.
   */
  async enviarParaTodos(n: Notificacao): Promise<number> {
    const subs = (await this.pool.query("SELECT endpoint, p256dh, auth FROM push_inscricoes")).rows;
    if (!subs.length) return 0;
    const { publica, privada } = await this.chavesVapid();
    const payload = JSON.stringify({ titulo: n.titulo, corpo: n.corpo, url: n.url ?? "/painel", tag: n.tag });
    let aceitos = 0;
    for (const s of subs) {
      try {
        await this.enviarFn({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, {
          vapidDetails: { subject: this.subject, publicKey: publica, privateKey: privada },
          TTL: Math.max(60, Math.round(n.validadeSeg ?? 3600)),
          urgency: "high", // sem isso, celulares em economia de bateria podem segurar a notificação
          timeout: 10_000,
        });
        aceitos++;
      } catch (err: any) {
        if (err?.statusCode === 404 || err?.statusCode === 410) await this.remover(s.endpoint);
        else console.error("[push] falha ao enviar:", err?.statusCode ?? "", String(err?.body ?? err?.message ?? err).slice(0, 200));
      }
    }
    return aceitos;
  }
}
