-- Esquema do banco. Rode com: npm run migrate
-- Idempotente: pode rodar mais de uma vez.

CREATE TABLE IF NOT EXISTS escritorios (
  id                  SERIAL PRIMARY KEY,
  nome                TEXT NOT NULL,
  advogado_nome       TEXT NOT NULL,           -- "Dra. Ana Souza"
  advogado_whatsapp   TEXT,                    -- número pessoal para alertas (formato 5511999999999)
  wa_phone_number_id  TEXT NOT NULL UNIQUE,    -- ID do número na WhatsApp Cloud API
  areas_atuacao       TEXT NOT NULL,           -- "trabalhista, previdenciário"
  endereco            TEXT,
  atende_online       BOOLEAN NOT NULL DEFAULT TRUE,
  duracao_consulta_min INTEGER NOT NULL DEFAULT 60,
  antecedencia_min_horas INTEGER NOT NULL DEFAULT 2,
  -- {"1":[["09:00","12:00"],["14:00","18:00"]], ...}  (0=domingo ... 6=sábado)
  horarios            JSONB NOT NULL,
  fuso_offset         TEXT NOT NULL DEFAULT '-03:00',
  google_calendar_id  TEXT,
  instrucoes_extras   TEXT,                    -- regras específicas do escritório, em texto livre
  ativo               BOOLEAN NOT NULL DEFAULT TRUE,
  criado_em           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS contatos (
  id                  SERIAL PRIMARY KEY,
  escritorio_id       INTEGER NOT NULL REFERENCES escritorios(id),
  wa_id               TEXT NOT NULL,           -- telefone do cliente no WhatsApp
  nome                TEXT,
  status              TEXT NOT NULL DEFAULT 'novo'
                      CHECK (status IN ('novo','qualificado','agendado','cliente','perdido')),
  area_direito        TEXT,
  resumo_caso         TEXT,
  urgente             BOOLEAN NOT NULL DEFAULT FALSE,
  opt_out             BOOLEAN NOT NULL DEFAULT FALSE, -- pediu para não receber follow-up
  bot_pausado         BOOLEAN NOT NULL DEFAULT FALSE, -- advogado assumiu a conversa
  motivo_pausa        TEXT,
  ultima_msg_cliente_em TIMESTAMPTZ,
  criado_em           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (escritorio_id, wa_id)
);

CREATE TABLE IF NOT EXISTS mensagens (
  id                  SERIAL PRIMARY KEY,
  contato_id          INTEGER NOT NULL REFERENCES contatos(id),
  autor               TEXT NOT NULL CHECK (autor IN ('cliente','bot','humano','sistema')),
  texto               TEXT NOT NULL,
  wa_message_id       TEXT UNIQUE,             -- evita processar a mesma mensagem duas vezes
  criado_em           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mensagens_contato_idx ON mensagens (contato_id, criado_em);

CREATE TABLE IF NOT EXISTS agendamentos (
  id                  SERIAL PRIMARY KEY,
  escritorio_id       INTEGER NOT NULL REFERENCES escritorios(id),
  contato_id          INTEGER NOT NULL REFERENCES contatos(id),
  inicio              TIMESTAMPTZ NOT NULL,
  fim                 TIMESTAMPTZ NOT NULL,
  modalidade          TEXT NOT NULL CHECK (modalidade IN ('presencial','online')),
  google_event_id     TEXT,
  status              TEXT NOT NULL DEFAULT 'agendado'
                      CHECK (status IN ('agendado','cancelado','realizado','faltou')),
  criado_em           TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Impede dois agendamentos ativos no mesmo horário do mesmo escritório
CREATE UNIQUE INDEX IF NOT EXISTS agendamentos_horario_unico
  ON agendamentos (escritorio_id, inicio) WHERE status = 'agendado';

CREATE TABLE IF NOT EXISTS followups (
  id                  SERIAL PRIMARY KEY,
  escritorio_id       INTEGER NOT NULL REFERENCES escritorios(id),
  contato_id          INTEGER NOT NULL REFERENCES contatos(id),
  agendamento_id      INTEGER REFERENCES agendamentos(id),
  tipo                TEXT NOT NULL
                      CHECK (tipo IN ('lembrete_consulta','pos_consulta','lead_sem_resposta')),
  executar_em         TIMESTAMPTZ NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pendente'
                      CHECK (status IN ('pendente','enviado','cancelado','falhou')),
  erro                TEXT,
  criado_em           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS followups_pendentes_idx ON followups (executar_em) WHERE status = 'pendente';

-- ---------------------------------------------------------------------------
-- v2: troca da API oficial da Meta pela Uazapi (alterações idempotentes)
-- ---------------------------------------------------------------------------
ALTER TABLE escritorios ALTER COLUMN wa_phone_number_id DROP NOT NULL;
ALTER TABLE escritorios ADD COLUMN IF NOT EXISTS uazapi_url TEXT;          -- ex.: https://seuservidor.uazapi.com
ALTER TABLE escritorios ADD COLUMN IF NOT EXISTS uazapi_token TEXT;        -- token da instância (sensível)
ALTER TABLE escritorios ADD COLUMN IF NOT EXISTS webhook_segredo TEXT;     -- parte secreta da URL do webhook
ALTER TABLE escritorios ADD COLUMN IF NOT EXISTS retomar_bot_horas INTEGER NOT NULL DEFAULT 12;
CREATE UNIQUE INDEX IF NOT EXISTS escritorios_webhook_segredo ON escritorios (webhook_segredo);

-- Quando o advogado responde pelo celular, a assistente se cala naquela conversa
-- até passar retomar_bot_horas sem mensagens dele.
ALTER TABLE contatos ADD COLUMN IF NOT EXISTS ultima_msg_humano_em TIMESTAMPTZ;

-- ---------------------------------------------------------------------------
-- v3: lembrete ao advogado minutos antes de cada consulta (WhatsApp pessoal)
-- ---------------------------------------------------------------------------
ALTER TABLE escritorios ADD COLUMN IF NOT EXISTS lembrete_advogado_min INTEGER NOT NULL DEFAULT 15; -- 0 = desligado
ALTER TABLE followups DROP CONSTRAINT IF EXISTS followups_tipo_check;
ALTER TABLE followups ADD CONSTRAINT followups_tipo_check
  CHECK (tipo IN ('lembrete_consulta','pos_consulta','lead_sem_resposta','lembrete_advogado'));
-- No máximo um lembrete pendente ao advogado por consulta.
CREATE UNIQUE INDEX IF NOT EXISTS followups_lembrete_advogado_unico
  ON followups (agendamento_id) WHERE tipo = 'lembrete_advogado' AND status = 'pendente';
-- Consultas futuras que já existiam antes desta versão também ganham o lembrete.
INSERT INTO followups (escritorio_id, contato_id, agendamento_id, tipo, executar_em)
SELECT a.escritorio_id, a.contato_id, a.id, 'lembrete_advogado', a.inicio - make_interval(mins => e.lembrete_advogado_min)
FROM agendamentos a JOIN escritorios e ON e.id = a.escritorio_id
WHERE a.status = 'agendado' AND e.lembrete_advogado_min > 0
  AND a.inicio - make_interval(mins => e.lembrete_advogado_min) > now()
  AND NOT EXISTS (SELECT 1 FROM followups f WHERE f.agendamento_id = a.id AND f.tipo = 'lembrete_advogado');

-- Notificações push do painel instalado como app (PWA). Uma linha por aparelho.
CREATE TABLE IF NOT EXISTS push_inscricoes (
  id                  SERIAL PRIMARY KEY,
  endpoint            TEXT NOT NULL UNIQUE,
  p256dh              TEXT NOT NULL,
  auth                TEXT NOT NULL,
  aparelho            TEXT,                    -- user-agent resumido, só para exibir
  criado_em           TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Configurações geradas pelo próprio sistema (ex.: chaves VAPID do push).
CREATE TABLE IF NOT EXISTS configuracoes (
  chave               TEXT PRIMARY KEY,
  valor               TEXT NOT NULL
);

-- Compromissos do Google Agenda que o advogado dispensou na Agenda do painel ("não é consulta").
-- Só esconde da tela: o horário continua ocupado para a assistente (ela lê o Google direto).
-- chave = id do evento, ou id da série quando o advogado oculta um evento recorrente inteiro.
CREATE TABLE IF NOT EXISTS google_eventos_ocultos (
  escritorio_id       INTEGER NOT NULL REFERENCES escritorios(id) ON DELETE CASCADE,
  chave               TEXT NOT NULL,
  criado_em           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (escritorio_id, chave)
);
-- A preferência "ocultar todos os compromissos do Google" saiu do painel.
DELETE FROM configuracoes WHERE chave = 'agenda_google';

-- ---------------------------------------------------------------------------
-- v4: consulta pedida pela assistente só vale depois que o advogado aprova
-- ---------------------------------------------------------------------------
-- Pedido de consulta feito pelo WhatsApp. NÃO reserva o horário: só vira consulta
-- (agendamentos) quando o advogado aprova no painel, e aí o horário é conferido de novo.
CREATE TABLE IF NOT EXISTS pedidos_consulta (
  id                  SERIAL PRIMARY KEY,
  escritorio_id       INTEGER NOT NULL REFERENCES escritorios(id),
  contato_id          INTEGER NOT NULL REFERENCES contatos(id),
  inicio              TIMESTAMPTZ NOT NULL,
  fim                 TIMESTAMPTZ NOT NULL,
  modalidade          TEXT NOT NULL CHECK (modalidade IN ('presencial','online')),
  nome_cliente        TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pendente'
                      CHECK (status IN ('pendente','aprovado','recusado','expirado','cancelado')),
  expira_em           TIMESTAMPTZ NOT NULL,     -- prazo do advogado (contado só no expediente)
  agendamento_id      INTEGER REFERENCES agendamentos(id),
  criado_em           TIMESTAMPTZ NOT NULL DEFAULT now(),
  decidido_em         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS pedidos_consulta_pendentes_idx ON pedidos_consulta (expira_em) WHERE status = 'pendente';
-- Um pedido em aberto por cliente: um pedido novo substitui o anterior.
CREATE UNIQUE INDEX IF NOT EXISTS pedidos_consulta_um_pendente ON pedidos_consulta (contato_id) WHERE status = 'pendente';
-- Mensagem ao cliente quando o advogado recusa ou não responde a tempo (vazio = texto padrão).
ALTER TABLE escritorios ADD COLUMN IF NOT EXISTS msg_pedido_nao_confirmado TEXT;
