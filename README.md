# Secretária jurídica no WhatsApp (MVP)

Assistente virtual para escritórios de advocacia. Ela atende no WhatsApp, entende o assunto, agenda a consulta e faz o follow-up de lembretes e de leads que sumiram. Quando o caso é urgente ou foge do script, passa a conversa para o advogado.

## O que já funciona

| Parte | Arquivo | O que faz |
|---|---|---|
| Webhook do WhatsApp | `src/server.ts`, `src/whatsapp.ts` | Recebe mensagens pela API oficial da Meta, confere a assinatura e ignora reenvios |
| Atendimento | `src/atendimento.ts` | Junta mensagens em sequência, trata SAIR (opt-out), áudio e conversa pausada |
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
4. Em **Settings → Networking**, clique em **Generate Domain**. Esse endereço + `/webhook` é o que você cadastra na Meta.
5. Confira se `https://SEU_ENDERECO/saude` responde `{"ok":true}`.

As tabelas são criadas automaticamente a cada inicialização.

## Opção gratuita (para testes e piloto): Render + Neon + cron-job.org

1. **Banco:** crie um projeto grátis em neon.com e copie a *connection string* (`postgres://...`).
2. **Servidor:** em render.com, **New → Web Service**, escolha este repositório, plano **Free**.
   - Build: `npm ci` · Start: `npm start`
   - Variáveis: `DATABASE_URL` (do Neon), `FOLLOWUP_INTERVALO_SEG=0` e as do `.env.example`.
   - O endereço fica no formato `secretaria-xxxx.onrender.com`.
3. **Manter acordado:** o plano grátis do Render "dorme" depois de 15 minutos sem acesso, e acordar leva cerca de 1 minuto. Em cron-job.org, crie uma tarefa a cada 10 minutos chamando
   `https://SEU-ENDERECO/tarefas/followups?token=SEU_ADMIN_TOKEN`.
   Isso mantém o servidor acordado e dispara os lembretes e follow-ups. O banco só é consultado no máximo a cada 25 minutos (`FOLLOWUP_ROTA_INTERVALO_SEG`), porque o Neon grátis tem 100 horas de processamento por mês e só economiza quando hiberna (após 5 minutos parado). Os lembretes podem sair até ~30 minutos depois do horário previsto.

Não use isso com clientes pagantes: o plano grátis não tem garantia nem backup.

## Cadastrar um escritório (por enquanto, via SQL)

```sql
INSERT INTO escritorios (nome, advogado_nome, advogado_whatsapp, wa_phone_number_id, areas_atuacao,
                         endereco, horarios, google_calendar_id)
VALUES ('Souza Advocacia', 'Dra. Ana Souza', '5511999999999', '<PHONE_NUMBER_ID da Meta>',
        'direito trabalhista e previdenciário', 'Av. Paulista, 1000, sala 52',
        '{"1":[["09:00","12:00"],["14:00","18:00"]],"3":[["09:00","12:00"]]}',
        'agenda-da-ana@gmail.com');
```

Dias da semana: 0 = domingo ... 6 = sábado. Para usar o Google Calendar, o advogado compartilha a agenda com o e-mail da conta de serviço, com a permissão "Fazer alterações nos eventos".

## Configuração na Meta

1. Crie um app em developers.facebook.com, adicione o produto WhatsApp e gere um token de usuário do sistema.
2. Configure o webhook: URL `https://SEU_DOMINIO/webhook`, token de verificação igual a `WHATSAPP_VERIFY_TOKEN`, e assine o campo `messages`.
3. Submeta estes modelos (templates) em português (`pt_BR`). Sem aprovação, lembretes e retornos fora da janela de 24h não saem:

| Nome | Categoria | Texto sugerido |
|---|---|---|
| `lembrete_consulta` | Utilidade | Olá, {{1}}! Lembrete da sua consulta com {{2}}: {{3}} ({{4}}). Se precisar remarcar, é só responder esta mensagem. |
| `pos_consulta` | Utilidade | Olá, {{1}}! Obrigado pela consulta com {{2}}. Se ficou alguma dúvida ou precisar enviar documentos, é só responder por aqui. |
| `retomar_contato` | Marketing | Olá, {{1}}! Aqui é a assistente virtual do escritório de {{2}}. Você ainda gostaria de agendar uma consulta? Se não quiser mais receber mensagens, responda SAIR. |
| `alerta_advogado` | Utilidade | Alerta da assistente virtual: {{1}} |

4. Para vender a vários escritórios, você precisa virar **Tech Provider** na Meta e implementar o *Embedded Signup*, para que cada escritório conecte o próprio número. Isso ainda não está no código.

## O que falta antes de vender (em ordem de prioridade)

1. **Painel do advogado.** Hoje, quando a assistente transfere uma conversa, o advogado recebe um alerta mas não tem onde responder: com a API oficial, o número não fica no celular, a não ser que você use o modo de coexistência com o app WhatsApp Business. O painel precisa mostrar as conversas, permitir responder, assumir e devolver para a assistente, e editar a ficha do lead.
2. **Onboarding self-service.** Embedded Signup da Meta, conexão com o Google por OAuth (em vez de conta de serviço) e cadastro de expediente sem SQL.
3. **LGPD.** Termos de uso e contrato de operador de dados com cada escritório, política de retenção (apagar conversas após X meses), registro de consentimento e criptografia do banco.
4. **Transcrição de áudio.** No Brasil, muita gente manda áudio. Hoje a assistente pede para a pessoa escrever.
5. **Cobrança** (assinatura) e **métricas** (leads, agendamentos, comparecimento).
6. **Deploy.** Servidor com HTTPS (Railway, Render, Fly.io) e Postgres gerenciado.

## Limitações conhecidas

- O fuso é fixo por escritório (`-03:00`). O Brasil não tem horário de verão desde 2019.
- O agrupamento de mensagens e a fila por contato ficam na memória: rode **uma** instância do servidor. Para escalar, troque por uma fila (ex.: pg-boss).
- O modelo usado é `claude-opus-5-5` com esforço `medium`. É o mais capaz, mas também o mais caro por mensagem. Meça o custo real por conversa antes de definir o preço do plano.
