# Secretária jurídica no WhatsApp (MVP)

Assistente virtual para escritórios de advocacia. Ela atende no WhatsApp, entende o assunto, agenda a consulta e faz o follow-up de lembretes e de leads que sumiram. Quando o caso é urgente ou foge do script, passa a conversa para o advogado.

O WhatsApp é conectado pela **Uazapi**, uma API não oficial. O número continua no celular do escritório: quando o advogado responde por lá, a assistente para de responder naquela conversa e só volta depois de `retomar_bot_horas` (padrão: 12h) sem mensagens dele.

> **Risco:** APIs não oficiais violam os termos do WhatsApp, e o número pode ser bloqueado ou banido. Cada escritório precisa ser avisado disso por escrito antes de conectar o número. Para reduzir o risco, o sistema não atende grupos, não faz disparo em massa, espaça os envios de follow-up e limita a 2 os retornos para leads.

## O que já funciona

| Parte | Arquivo | O que faz |
|---|---|---|
| WhatsApp (Uazapi) | `src/server.ts`, `src/uazapi.ts` | Recebe mensagens por webhook (URL secreta por escritório) e ignora reenvios, grupos e ecos |
| Atendimento | `src/atendimento.ts` | Junta mensagens em sequência, trata SAIR (opt-out), áudio, conversa pausada e advogado respondendo pelo celular |
| Agente (Claude) | `src/agente.ts`, `src/prompt.ts` | Conversa e usa 6 ferramentas: registrar lead, consultar horários, agendar, listar, cancelar, transferir |
| Agenda | `src/calendario.ts`, `src/horarios.ts` | Google Calendar (ou só o banco), expediente, antecedência mínima, sem horários inventados |
| Follow-up | `src/followups.ts` | Lembrete 24h antes, mensagem pós-consulta, até 2 retornos para lead que não respondeu |
| Simulador | `src/simular.ts` | Conversa com a assistente pelo terminal, sem WhatsApp e sem banco |

Regras de ética embutidas no prompt (`src/prompt.ts`): a assistente se identifica como virtual, não dá orientação jurídica, não fala de honorários, não promete resultado, pede só os dados mínimos e não insiste com quem não quer. Revise esse texto com cuidado: ele é o que mais importa para o risco junto à OAB.

## Como rodar

Requisitos: Node 20+, Postgres (ou Docker).

```bash
npm install
cp .env.example .env          # preencha as variáveis
docker compose up -d          # sobe o Postgres local
export $(grep -v '^#' .env | xargs)
npm run migrate               # cria as tabelas (o npm start também faz isso)

npm run simular               # conversa pelo terminal (só precisa de ANTHROPIC_API_KEY)
npm start                     # sobe o servidor do webhook na porta 3000
```

Testes: `npm test`. Os testes de ponta a ponta usam um banco descartável: `TEST_DATABASE_URL=postgres://... npm test`.

## Publicar no Railway

1. Em railway.com, crie um projeto com **Deploy from GitHub repo** e escolha este repositório.
2. No mesmo projeto, clique em **+ New → Database → PostgreSQL**.
3. No serviço do app, abra **Variables** e adicione `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`, além das variáveis do `.env.example`.
4. Em **Settings → Networking**, clique em **Generate Domain** e coloque esse endereço em `PUBLIC_URL`.
5. Confira se `https://SEU_ENDERECO/saude` responde `{"ok":true}`.

As tabelas são criadas automaticamente a cada inicialização.

## Opção gratuita (para testes e piloto): Render + Neon + cron-job.org

1. **Banco:** crie um projeto grátis em neon.com e copie a *connection string* (`postgres://...`).
2. **Servidor:** em render.com, **New → Web Service**, escolha este repositório, plano **Free**.
   - Build: `npm ci` · Start: `npm start`
   - Variáveis: `DATABASE_URL` (do Neon), `ANTHROPIC_API_KEY`, `ADMIN_TOKEN` e `FOLLOWUP_INTERVALO_SEG=0`.
   - O endereço fica no formato `secretaria-xxxx.onrender.com`.
3. **Manter acordado:** o plano grátis do Render "dorme" depois de 15 minutos sem acesso, e acordar leva cerca de 1 minuto. Em cron-job.org, crie uma tarefa a cada 10 minutos chamando
   `https://SEU-ENDERECO/tarefas/followups?token=SEU_ADMIN_TOKEN`.
   Isso mantém o servidor acordado e dispara os lembretes e follow-ups. O banco só é consultado no máximo a cada 25 minutos (`FOLLOWUP_ROTA_INTERVALO_SEG`), porque o Neon grátis tem 100 horas de processamento por mês e só economiza quando hiberna (após 5 minutos parado). Os lembretes podem sair até ~30 minutos depois do horário previsto.

Não use isso com clientes pagantes: o plano grátis não tem garantia nem backup.

## Cadastrar um escritório (por enquanto, via SQL)

```sql
INSERT INTO escritorios (nome, advogado_nome, advogado_whatsapp, areas_atuacao, endereco, horarios,
                         uazapi_url, uazapi_token)
VALUES ('Souza Advocacia', 'Dra. Ana Souza', '5511999999999',
        'direito trabalhista e previdenciário', 'Av. Paulista, 1000, sala 52',
        '{"1":[["09:00","12:00"],["14:00","18:00"]],"3":[["09:00","12:00"]]}',
        'https://seuservidor.uazapi.com', 'TOKEN_DA_INSTANCIA')
RETURNING id;
```

Dias da semana: 0 = domingo ... 6 = sábado. `advogado_whatsapp` é o celular **pessoal** do advogado, que recebe os alertas; não use o mesmo número do escritório. Para usar o Google Calendar, o advogado compartilha a agenda com o e-mail da conta de serviço, com a permissão "Fazer alterações nos eventos".

## Conectar a Uazapi

1. Na Uazapi, crie uma instância e conecte o WhatsApp do escritório pelo QR code.
2. Anote a URL do servidor (ex.: `https://seuservidor.uazapi.com`) e o **token da instância**.
3. Cadastre o escritório no banco (seção acima), preenchendo `uazapi_url` e `uazapi_token`.
4. No navegador, abra `https://SEU-SERVIDOR/admin/escritorios/ID/conectar?token=SEU_ADMIN_TOKEN`, trocando `ID` pelo número do escritório. Isso configura o webhook da instância apontando para este servidor.
5. De outro celular, mande uma mensagem para o número do escritório.

## O que falta antes de vender (em ordem de prioridade)

1. **Termo de ciência do risco** de bloqueio do número, assinado por cada escritório.
2. **Painel do advogado** para ver leads, agendamentos e a ficha de cada contato (as conversas ele já responde pelo celular).
3. **Onboarding self-service:** conectar o QR code da Uazapi, o Google por OAuth (em vez de conta de serviço) e cadastrar expediente sem SQL.
4. **LGPD.** Termos de uso e contrato de operador de dados com cada escritório, política de retenção (apagar conversas após X meses), registro de consentimento e criptografia do banco.
5. **Transcrição de áudio.** No Brasil, muita gente manda áudio. Hoje a assistente pede para a pessoa escrever.
6. **Cobrança** (assinatura) e **métricas** (leads, agendamentos, comparecimento).
7. **Criptografar** o `uazapi_token` no banco.

## Limitações conhecidas

- O fuso é fixo por escritório (`-03:00`). O Brasil não tem horário de verão desde 2019.
- O agrupamento de mensagens e a fila por contato ficam na memória: rode **uma** instância do servidor. Para escalar, troque por uma fila (ex.: pg-boss).
- O modelo usado é `claude-opus-5-5` com esforço `medium`. É o mais capaz, mas também o mais caro por mensagem. Meça o custo real por conversa antes de definir o preço do plano.
