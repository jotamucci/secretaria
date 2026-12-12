# Data Vênia: secretária jurídica no WhatsApp (MVP)

Assistente virtual para escritórios de advocacia. Ela atende no WhatsApp, entende o assunto, pede a consulta para o advogado aprovar e faz o follow-up de lembretes e de leads que sumiram. Quando o caso é urgente ou foge do script, passa a conversa para o advogado.

O WhatsApp é conectado pela **Uazapi**, uma API não oficial. O número continua no celular do escritório: quando o advogado responde por lá, a assistente para de responder naquela conversa e só volta depois de `retomar_bot_horas` (padrão: 12h) sem mensagens dele.

> **Risco:** APIs não oficiais violam os termos do WhatsApp, e o número pode ser bloqueado ou banido. Cada escritório precisa ser avisado disso por escrito antes de conectar o número. Para reduzir o risco, o sistema não atende grupos, não faz disparo em massa, espaça os envios de follow-up e limita a 2 os retornos para leads.

## O que já funciona

| Parte | Arquivo | O que faz |
|---|---|---|
| WhatsApp (Uazapi) | `src/server.ts`, `src/uazapi.ts` | Recebe mensagens por webhook (URL secreta por escritório) e ignora reenvios, grupos e ecos |
| Atendimento | `src/atendimento.ts` | Junta mensagens em sequência, trata SAIR (opt-out), áudio, conversa pausada e advogado respondendo pelo celular |
| Agente (Claude) | `src/agente.ts`, `src/prompt.ts` | Conversa e usa 7 ferramentas: registrar lead, consultar horários, pedir consulta, cancelar pedido, listar, cancelar, transferir |
| Agenda | `src/calendario.ts`, `src/horarios.ts` | Google Calendar (ou só o banco), expediente, antecedência mínima, sem horários inventados |
| Follow-up | `src/followups.ts` | Lembrete 24h antes, mensagem pós-consulta, até 2 retornos para lead que não respondeu, lembrete ao advogado minutos antes da consulta |
| Push | `src/push.ts`, `src/painel/pwa.ts` | Painel instalável na tela inicial (PWA) e notificações push para o lembrete ao advogado |
| Painel | `src/painel/` | `/painel`: situação do sistema, conversas, leads, agenda e cadastro de escritórios (senha = `ADMIN_TOKEN`) |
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
   Isso mantém o servidor acordado e dispara os lembretes e follow-ups. O banco só é consultado no máximo a cada 25 minutos (`FOLLOWUP_ROTA_INTERVALO_SEG`), porque o Neon grátis tem 100 horas de processamento por mês e só economiza quando hiberna (após 5 minutos parado). Os lembretes podem sair até ~30 minutos depois do horário previsto. A exceção é o lembrete ao advogado e o prazo de aprovação de um pedido de consulta: quando um deles vence, a próxima chamada do agendador consulta o banco na hora. Para esse lembrete chegar a tempo, prefira a tarefa **a cada 5 minutos** (com 10 minutos, um lembrete de 15 minutos pode chegar com só 5 de folga).

Não use isso com clientes pagantes: o plano grátis não tem garantia nem backup.

## Lembrete ao advogado antes da consulta

Cada consulta marcada gera um aviso ao advogado minutos antes (padrão: 15; mude ou desligue com 0 no cadastro do escritório, campo *Lembrar o advogado antes da consulta*). Mudar a antecedência reprograma os lembretes ainda não enviados. Se o servidor só acordar depois do início da consulta, o lembrete é descartado.

O aviso vai como **notificação push** para os aparelhos ativados; se não houver nenhum (ou todos falharem), vai para o **WhatsApp pessoal do advogado**. Para ativar no celular:

1. Precisa de `PUBLIC_URL` com https (no Render já vem). As chaves do push são geradas sozinhas e guardadas no banco.
2. **iPhone (iOS 16.4 ou mais novo):** abra o painel no Safari, toque em **Compartilhar → Adicionar à Tela de Início**, abra o painel **pelo ícone**, entre com a senha e, na tela Início, toque em **Ativar neste aparelho**. Fora do app instalado o iPhone não recebe push.
3. **Android/computador:** na tela Início do painel, toque em **Ativar neste aparelho** (instalar é opcional).
4. Use **Enviar teste** para conferir. Todo aparelho ativado recebe os lembretes de todos os escritórios.

## Google Agenda (opcional)

Com a agenda ligada, a assistente não oferece horários em que o advogado já tem compromisso (audiências, reuniões) e cria cada consulta na agenda dele. As consultas marcadas pelo próprio sistema continuam contando como ocupadas, mesmo que o Google falhe.

1. No Google Cloud Console, crie um projeto e ative a **Google Calendar API**.
2. Em *IAM e administrador → Contas de serviço*, crie uma conta de serviço. Em *Chaves → Adicionar chave → JSON*, baixe o arquivo.
3. No Render, crie a variável `GOOGLE_SERVICE_ACCOUNT_JSON` com o conteúdo inteiro do arquivo.
4. O advogado compartilha a agenda dele com o e-mail da conta de serviço (aparece na tela Início do painel), com a permissão **Fazer alterações nos eventos**.
5. No cadastro do escritório, preencha *Google Agenda* com o e-mail da agenda e salve. A tela Início mostra se o acesso funcionou.

Se o Google falhar ao criar um evento, a consulta fica marcada no sistema e o advogado recebe um aviso no WhatsApp para anotá-la.

## Painel

Abra `https://SEU-SERVIDOR/painel` e entre com o valor de `ADMIN_TOKEN`.

A tela **Relatórios** mostra contatos novos e consultas marcadas por semana, o funil do primeiro contato até virar cliente e a que horas os contatos chegam (dentro ou fora do expediente).

O nome exibido no painel ("Data Vênia") fica numa única constante: `MARCA`, em `src/painel/html.ts`.

- **Início:** checklist do que está funcionando (banco, Claude, agendador, WhatsApp de cada escritório).
- **Escritórios:** cadastro e edição (horários, áreas, dados da Uazapi) e o botão **Conectar WhatsApp**.
- **Conversas / Leads:** histórico de cada contato, ficha, pausar e retomar a assistente.
- **Agenda:** pedidos aguardando aprovação, consultas, marcar comparecimento ou falta, e as mensagens programadas.

### Aprovação das consultas

A assistente não marca consulta sozinha. Quando o cliente escolhe um horário, ela registra um **pedido**, diz ao cliente que vai confirmar com o advogado, e o advogado recebe uma notificação (push no painel instalado; sem push, WhatsApp pessoal). Na Agenda, **Aprovar** confere de novo o horário (Google + consultas do sistema), cria a consulta e os lembretes e confirma ao cliente pelo WhatsApp. **Recusar** manda ao cliente a mensagem configurada no cadastro do escritório.

- O pedido **não reserva** o horário: outro cliente pode pedir o mesmo. Se ele for ocupado antes da aprovação, o painel não deixa aprovar.
- O prazo é de **30 minutos contados só no expediente** do escritório (pedido às 22h espera até a manhã seguinte) e termina sempre 30 minutos antes da consulta. Sem resposta no prazo, o pedido expira e o cliente recebe a mesma mensagem da recusa.
- Consultas marcadas pelo próprio painel não passam por aprovação.

Por enquanto há um único acesso (o seu). Antes de dar acesso aos advogados, é preciso separar usuários por escritório.

## Conectar a Uazapi

1. Na Uazapi, crie uma instância e conecte o WhatsApp do escritório pelo QR code.
2. Anote a URL do servidor (ex.: `https://seuservidor.uazapi.com`) e o **token da instância**.
3. No painel, em **Escritórios → Novo escritório**, preencha os dados, incluindo a URL e o token, e salve.
4. Clique em **Conectar WhatsApp**. Na tela **Início**, o item do escritório deve ficar verde.
5. De outro celular, mande uma mensagem para o número do escritório.

## O que falta antes de vender (em ordem de prioridade)

1. **Termo de ciência do risco** de bloqueio do número, assinado por cada escritório.
2. **Acesso por advogado** no painel, cada um vendo só o próprio escritório.
3. **Onboarding self-service:** conectar o QR code da Uazapi, o Google por OAuth (em vez de conta de serviço) e cadastrar expediente sem SQL.
4. **LGPD.** Termos de uso e contrato de operador de dados com cada escritório, política de retenção (apagar conversas após X meses), registro de consentimento e criptografia do banco.
5. **Transcrição de áudio.** No Brasil, muita gente manda áudio. Hoje a assistente pede para a pessoa escrever.
6. **Cobrança** (assinatura) e **métricas** (leads, agendamentos, comparecimento).
7. **Criptografar** o `uazapi_token` no banco.

## Limitações conhecidas

- O fuso é fixo por escritório (`-03:00`). O Brasil não tem horário de verão desde 2019.
- O agrupamento de mensagens e a fila por contato ficam na memória: rode **uma** instância do servidor. Para escalar, troque por uma fila (ex.: pg-boss).
- O modelo usado é `claude-opus-5-5` com esforço `medium`. É o mais capaz, mas também o mais caro por mensagem. Meça o custo real por conversa antes de definir o preço do plano.
