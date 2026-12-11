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
