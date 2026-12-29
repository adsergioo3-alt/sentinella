# API do Sentinela PTT (v1)

Base: `http://IP-DO-SERVIDOR:3000/api/v1`

Qualquer plataforma (web, Android, iOS, desktop, outro servidor) cria um
cliente de rádio usando só estas APIs. O servidor cuida de: entrada na sala,
presença/status, controle de quem fala (canal geral e chamada privada) e
repasse da sinalização. O **áudio ao vivo** vai direto entre os clientes
via **WebRTC** (cada plataforma usa sua biblioteca WebRTC e troca
offer/answer/ice pela API de sinalização). Além disso, a central pode
**gravar uma mensagem de voz** para um colaborador pelo nome — online ou
offline — e ele ouve automaticamente ao entrar/reconectar.

## Papéis

- **Colaborador** (`role: "collaborator"`, padrão): entra com nome
  (+ PIN da sala se o servidor tiver `ROOM_PIN`). Ouve o canal geral e
  chamadas privadas da central **automaticamente, sem interagir**;
  microfone mudo por padrão, botão PTT só para falar/responder.
- **Operador da central** (`role: "operator"`): entra com nome + senha
  própria (`password`), definida no servidor pela variável de ambiente
  `OPERATOR_PASSWORD`. Vê presença/status de todos, inicia chamada
  privada com um colaborador específico e envia mensagem de voz gravada
  para um colaborador pelo nome (online ou offline).
  - **Se `OPERATOR_PASSWORD` não estiver definida, o papel operator fica
    indisponível** (`403 operator_unavailable`). Não existe senha padrão.
  - O operador não usa o PIN da sala; a senha dele é a credencial.

## Fluxo do colaborador

1. Coloca o nome e clica em entrar → `POST /join`
2. Guarda o `token` recebido e usa em todas as chamadas seguintes
3. Escuta eventos (`GET /events` SSE ou `GET /events/poll` long-polling)
4. Conecta o áudio WebRTC com quem já está na sala (`POST /signal`)
5. Segura o botão → `POST /ptt/start`; solta → `POST /ptt/stop`
   (em chamada privada, o mesmo botão responde dentro do privado)
6. Ao receber `private-call-incoming`: tocar bipe curto, abrir o áudio da
   central automaticamente, manter o microfone mudo, confirmar com
   `POST /calls/{id}/delivered`. Nenhuma interação para ouvir.
7. Mensagens de voz da central aguardando vêm em `pendingMessages` na
   resposta do `/join` (e no evento `connected` do SSE); novas chegam
   pelo evento `voice-message-pending`. Para cada uma, em sequência:
   bipe, baixar `GET /messages/{id}/audio`, tocar automaticamente e
   confirmar `POST /messages/{id}/played` ao terminar. Sem interação.
8. Sai → `POST /leave` (ou para de mandar heartbeat/eventos por 20s)

## Fluxo da central (operador)

1. Entra com `role: "operator"` + `password` → `POST /join`
2. Acompanha presença/status (`GET /presence` + eventos `user-status`)
3. Chama um colaborador → `POST /calls/private { "targetId": "..." }`
4. Fala segurando o PTT (`POST /ptt/start`/`stop` ou
   `POST /calls/{id}/ptt/start`/`stop`); recebe `private-call-delivered`
   quando o colaborador confirma que a chamada chegou
5. Encerra → `POST /calls/{id}/end` (o colaborador também pode encerrar)
6. Mensagem de voz para quem está offline (ou online): grava e envia
   `POST /messages?to=<nome>` com o áudio binário; acompanha o status em
   `GET /messages` e nos eventos `voice-message-status`; pode cancelar
   enquanto estiver pendente (`POST /messages/{id}/cancel`)

## Chamada privada — regras

- Só operador inicia, para um colaborador online. Colaborador chamando
  recebe `403 operator_only`.
- **Prioridade da central:** iniciar o privado libera o floor geral do
  colaborador (e do operador) mesmo se estiverem falando no geral.
  Dentro do privado, se o colaborador estiver respondendo e o operador
  apertar o PTT, o operador toma o floor; o colaborador só fala com o
  floor privado livre.
- **Isolamento:** eventos e sinalização da chamada vão só para o par.
  `POST /signal` entre quem está em privado e terceiros retorna
  `403 private_call`. Os demais veem apenas o status público
  `"private"` (em privado/ocupado), sem conteúdo.
  No cliente, durante o privado: cortar o áudio geral dos dois lados
  (ex.: `RTCRtpSender.replaceTrack(null)` para terceiros e áudios
  gerais mudos), como faz o cliente web de referência.
- **Timeout de inatividade:** sem atividade (PTT/sinalização/entrega)
  por `PRIVATE_CALL_TIMEOUT_MS` (padrão 5 minutos), a chamada encerra
  sozinha com `reason: "timeout"` e os dois voltam ao canal geral.
- Encerrar: operador ou colaborador via `POST /calls/{id}/end`;
  se um dos dois sair da sala, encerra com `reason: "peer-left"`.
- **Registro:** cada chamada grava metadados em `data/state.json`
  (`callLog`, últimas 200): quem chamou quem, início, entrega e fim.
  **Nunca grava áudio.**
- Chamada privada exige o colaborador online: offline retorna
  `404 peer_offline`. Para ele, use a mensagem de voz gravada (abaixo).

## Mensagem de voz gravada — regras

- Só o operador envia (`403 operator_only` para colaborador), para um
  colaborador **pelo nome**, online ou offline. Nomes de colaboradores
  que já entraram (ou que já receberam mensagem) ficam num cadastro leve
  (`GET /known-names`, só central) — sem contas nem senhas individuais.
- **Identidade por nome:** o destinatário é o nome normalizado (sem
  acento, caixa ou espaços extras) + o PIN compartilhado da sala.
  Limitação conhecida: quem entrar com o mesmo nome e o PIN recebe as
  mensagens daquele nome. Não é conta individual.
- **Armazenamento:** áudio em arquivo sob `data/messages/` (nome gerado
  pelo servidor, nunca o nome enviado pelo cliente) e metadados em
  `data/state.json` (`messages`): remetente, destinatário, horário,
  tamanho, mime, status e expiração.
- **Status:** `pending` (aguardando) → `delivered` (baixou/começou a
  ouvir) → `played` (ouviu até o fim; o áudio é apagado do servidor).
  A central pode **cancelar** enquanto `pending` (`cancelled`, áudio
  apagado). Vencido o prazo sem ouvir: `expired` e o áudio é apagado na
  hora; o metadado fica pelo prazo de retenção para a central ver o
  status, depois é purgado.
- **Limites:** tamanho máximo `VOICE_MESSAGE_MAX_BYTES` (padrão 2 MB,
  acima disso `413 message_too_large` e nada é guardado); duração alvo
  de até 60 s no cliente (`maxDurationSec` em `GET /config`); expiração
  `VOICE_MESSAGE_TTL_MS` (padrão 24 h); retenção de metadados
  `VOICE_MESSAGE_RETENTION_MS` (padrão 7 dias).
- **Formatos:** `audio/webm`, `audio/ogg`, `audio/mp4`, `audio/mpeg`,
  `audio/wav` (Content-Type do upload). O servidor confere também a
  assinatura inicial do arquivo; divergência retorna
  `415 unsupported_audio`.
- **Acesso:** só o destinatário baixa o áudio e confirma
  delivered/played (terceiro — inclusive outra central — recebe
  `403 not_recipient`). Status geral e nomes conhecidos: só a central.
- **Entrega automática:** ao entrar, o colaborador recebe
  `pendingMessages` no `/join` e o evento `voice-messages-pending`;
  online, recebe `voice-message-pending` na hora do envio. O cliente
  toca em sequência após o bipe, sem interação. Se o navegador bloquear
  o autoplay, o cliente web mostra um único botão de ouvir — no Android
  (foreground service) a reprodução é automática de verdade.

## Autenticação

Depois do `/join`, envie o token em todas as chamadas:

```
Authorization: Bearer SEU_TOKEN
```

No SSE, como nem toda plataforma permite header, também aceita
`GET /events?token=SEU_TOKEN`.

## Endpoints

### GET /config — configuração do cliente (sem token)
```json
{ "version": "1.5.2", "iceServers": [{ "urls": ["stun:stun.l.google.com:19302"] }],
  "pinRequired": true,
  "operatorAvailable": true,
  "privateCallTimeoutMs": 300000,
  "voiceMessage": { "maxBytes": 2097152, "ttlMs": 86400000,
    "maxDurationSec": 60,
    "mimeTypes": ["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/wav", "audio/x-wav"] } }
```
`operatorAvailable: false` = servidor sem `OPERATOR_PASSWORD`;
não ofereça entrada de central.

### GET /health — servidor vivo? (sem token)
```json
{ "ok": true, "version": "1.5.2" }
```

### GET /room — sala, quem está online e quem fala (sem token)
```json
{ "room": { "id": "geral", "name": "Sala Geral" },
  "online": [{ "id": "...", "name": "Adriano", "role": "collaborator", "status": "online" }],
  "speaker": null }
```
`status`: `online` (livre), `speaking` (falando no geral) ou
`private` (em chamada privada).

### POST /join — entrar na sala (sem token)
Colaborador: `{ "name": "Adriano", "pin": "1234" }`
Central: `{ "name": "Central", "role": "operator", "password": "..." }`

O `pin` só é exigido se o servidor tiver `ROOM_PIN` (veja `pinRequired`
em `GET /config`). PIN/senha errados retornam `401`; 5 tentativas
erradas bloqueiam o IP por 1 minuto (`429`).
Resposta:
```json
{ "user": { "id": "...", "name": "Adriano", "role": "collaborator", "status": "online" },
  "token": "...",
  "room": { "id": "geral", "name": "Sala Geral" },
  "peers": [{ "id": "...", "name": "Eli", "role": "collaborator", "status": "online" }],
  "speaker": null,
  "privateCall": null,
  "pendingMessages": [],
  "cursor": 12 }
```
`peers` = quem já estava na sala (conecte o WebRTC com eles).
`pendingMessages` = mensagens de voz da central aguardando este nome
(toque em sequência, automaticamente). Para a central vem sempre vazio.
`cursor` = ponto de partida para o long-polling de eventos.

### POST /leave — sair da sala
### POST /heartbeat — "ainda estou aqui" (a cada ~5s, se não usar SSE)
Resposta inclui `status` e `privateCall` atual (ou `null`).
### GET /presence — quem está online (com role/status), quem fala, seu usuário e sua chamada privada atual
### GET /ptt — quem transmite no geral (`speaker`) e no seu privado (`privateSpeaker`)

### GET /events — eventos em tempo real (SSE)
Stream `text/event-stream`, uma linha `data: {...}` por evento, com
`id: <seq>` em cada evento. **Passe `?cursor=<cursor do /join>` na
primeira conexão**: o servidor reentrega os eventos entre o join e a
abertura do canal (sinalização WebRTC inclusa — sem isso, answer/ICE
enviados nesse intervalo se perdem e a voz não conecta). Nas
reconexões, o header `Last-Event-ID` (automático no `EventSource`)
faz o mesmo papel; clientes sem `EventSource` devem guardar o último
`seq` aplicado, passar como `cursor` ao reconectar e ignorar eventos
repetidos (`seq` menor ou igual ao já aplicado).

### GET /events/poll?cursor=N&timeout=20 — eventos via long-polling
Para plataformas sem SSE: a chamada espera até 20s por eventos novos.
Resposta: `{ "events": [...], "cursor": 15 }` — use o novo `cursor` na
próxima chamada, em loop. Cada poll também conta como heartbeat.

### POST /signal — sinalização WebRTC para outro usuário
Requisição: `{ "to": "ID_DO_USUARIO", "kind": "offer|answer|ice", "data": { } }`
O destino recebe um evento `signal` com `from`, `kind`, `data` e
`scope` (`general` ou `private`). Em chamada privada, sinalização com
terceiros é bloqueada (`403 private_call`).

### POST /ptt/start — apertar para falar
No canal geral: `{ "granted": true, "scope": "general", "speaker": "SEU_ID" }`
se livre, ou `granted: false` se ocupado.
Em chamada privada, responde dentro do privado:
`{ "granted": true, "scope": "private", "callId": "...", "speaker": "SEU_ID" }`.
Só ligue o microfone se `granted` for `true`.

### POST /ptt/stop — soltar o botão (geral ou privado, conforme o contexto)

### POST /calls/private — central inicia chamada privada (somente operador)
Requisição: `{ "targetId": "ID_DO_COLABORADOR" }`
Resposta `201`: `{ "call": { "id": "...", "operator": {...}, "target": {...},
"startedAt": "...", "deliveredAt": null, "speaker": null } }`
Erros: `403 operator_only`, `404 peer_offline`, `400 invalid_target`,
`409 operator_busy` / `409 target_busy`.

### GET /calls/current — sua chamada privada atual (ou `{ "call": null }`)

### POST /calls/{id}/delivered — colaborador confirma que a chamada chegou
Somente o alvo. A central recebe o evento `private-call-delivered`.

### POST /calls/{id}/ptt/start e /ptt/stop — PTT dentro do privado
Equivalente a `/ptt/start`/`stop` estando em chamada. Somente o par.

### POST /calls/{id}/end — encerrar a chamada privada
Operador ou colaborador. Os dois recebem `private-call-ended` e voltam
ao canal geral.

### GET /calls/history — registro de chamadas (somente operador)
Metadados das últimas 200 chamadas (quem chamou quem, início, entrega,
fim e motivo). Sem áudio.

### POST /messages?to=<nome> — central envia mensagem de voz (somente operador)
Corpo: **áudio binário puro** (sem multipart), com
`Content-Type: audio/webm` (ou ogg/mp4/mpeg/wav). O destinatário vai em
`?to=<nome>` ou no header `X-Recipient-Name`. Funciona com o colaborador
online ou offline.
Resposta `201`: `{ "message": { "id": "...", "sender": {...},
"recipient": "Maria Silva", "createdAt": "...", "expiresAt": "...",
"sizeBytes": 12345, "mime": "audio/webm", "status": "pending",
"deliveredAt": null, "playedAt": null } }`
Erros: `403 operator_only`, `400 invalid_recipient` / `empty_audio`,
`413 message_too_large`, `415 unsupported_audio`.

### GET /known-names — nomes conhecidos (somente operador)
`{ "names": [{ "name": "Maria Silva", "lastSeen": "...", "online": false }] }`
Para a central escolher destinatário offline.

### GET /messages/pending — suas mensagens aguardando (destinatário)
Mais antigas primeiro. Só as do seu nome, `pending` ou `delivered`.

### GET /messages/{id}/audio — baixar o áudio (somente destinatário)
Retorna os bytes com o mime original e marca `delivered`. Expirada:
`410 message_expired`; já ouvida/cancelada: `410 message_unavailable`;
outro destinatário: `403 not_recipient`.

### POST /messages/{id}/delivered — destinatário confirma entrega/início
### POST /messages/{id}/played — destinatário confirma que ouviu até o fim
Ao confirmar `played`, o áudio é apagado do servidor. A central recebe
`voice-message-status` a cada mudança.

### GET /messages — status geral (somente operador)
Mais recentes primeiro; filtro opcional `?status=pending|delivered|played|expired|cancelled`
e `?limit=N` (padrão 100, máx. 500).

### GET /messages/{id} — status de uma mensagem (central ou destinatário)

### POST /messages/{id}/cancel — cancelar (somente operador, só pendente)
Fora de `pending`: `409 not_pending`. Apaga o áudio.

## Eventos recebidos

| type                      | campos                    | quem recebe        |
|---------------------------|---------------------------|--------------------|
| `connected`               | `speaker`, `privateCall`, `pendingMessages` | você, ao abrir SSE |
| `user-joined`             | `user {id,name,role,status}` | todos (menos quem entrou) |
| `user-left`               | `userId`, `reason`        | todos              |
| `user-status`             | `user {id,name,role,status}` | todos           |
| `floor`                   | `speaker` (ou null)       | todos (canal geral)|
| `signal`                  | `from`,`kind`,`data`,`scope` | só o destino    |
| `private-call-incoming`   | `call`                    | só o colaborador   |
| `private-call-started`    | `call`                    | só o operador      |
| `private-call-delivered`  | `call`                    | só o operador      |
| `private-floor`           | `callId`, `speaker`       | só o par           |
| `private-call-ended`      | `call`, `reason`          | só o par           |
| `voice-messages-pending`  | `messages`                | só o destinatário, ao entrar |
| `voice-message-pending`   | `message`                 | só o destinatário (online) |
| `voice-message-status`    | `message`                 | só operadores online |

`reason` do fim: `operator-ended`, `target-ended`, `timeout`, `peer-left`.
Todo evento tem `seq` (número crescente) e `ts` (data/hora ISO).

## Erros

```json
{ "error": { "code": "unauthorized", "message": "token inválido..." } }
```
Códigos: `invalid_name` (400), `invalid_role` (400),
`invalid_target` (400), `invalid_kind` (400), `unauthorized` (401),
`invalid_pin` (401), `invalid_operator_password` (401),
`operator_unavailable` (403), `operator_only` (403),
`private_call` (403), `not_participant` (403), `target_only` (403),
`peer_offline` (404), `call_not_found` (404), `not_found` (404),
`operator_busy` (409), `target_busy` (409), `not_pending` (409),
`message_expired` (410), `message_unavailable` (410),
`message_too_large` (413), `unsupported_audio` (415),
`empty_audio` (400), `invalid_recipient` (400),
`not_recipient` (403), `message_not_found` (404),
`too_many_attempts` (429).

## Exemplo rápido (curl)

```bash
# colaborador entra (PIN só se o servidor exigir)
curl -X POST http://localhost:3000/api/v1/join \
  -H 'Content-Type: application/json' -d '{"name":"Adriano","pin":"1234"}'

# central entra (senha definida em OPERATOR_PASSWORD no servidor)
curl -X POST http://localhost:3000/api/v1/join \
  -H 'Content-Type: application/json' \
  -d '{"name":"Central","role":"operator","password":"SENHA_DO_OPERADOR"}'

# central chama um colaborador (troque TOKEN e ID)
curl -X POST http://localhost:3000/api/v1/calls/private \
  -H 'Authorization: Bearer TOKEN' -H 'Content-Type: application/json' \
  -d '{"targetId":"ID_DO_COLABORADOR"}'

# encerrar a chamada
curl -X POST http://localhost:3000/api/v1/calls/ID_DA_CHAMADA/end \
  -H 'Authorization: Bearer TOKEN'

# escutar eventos
curl -N "http://localhost:3000/api/v1/events?token=TOKEN"

# central envia mensagem de voz gravada para um nome (online ou offline)
curl -X POST "http://localhost:3000/api/v1/messages?to=Maria%20Silva" \
  -H 'Authorization: Bearer TOKEN_DA_CENTRAL' \
  -H 'Content-Type: audio/webm' --data-binary @mensagem.webm

# destinatário lista pendentes, baixa e confirma que ouviu
curl http://localhost:3000/api/v1/messages/pending -H 'Authorization: Bearer TOKEN'
curl http://localhost:3000/api/v1/messages/ID_DA_MENSAGEM/audio \
  -H 'Authorization: Bearer TOKEN' -o mensagem.webm
curl -X POST http://localhost:3000/api/v1/messages/ID_DA_MENSAGEM/played \
  -H 'Authorization: Bearer TOKEN'

# central acompanha status e cancela uma pendente
curl http://localhost:3000/api/v1/messages -H 'Authorization: Bearer TOKEN_DA_CENTRAL'
curl -X POST http://localhost:3000/api/v1/messages/ID_DA_MENSAGEM/cancel \
  -H 'Authorization: Bearer TOKEN_DA_CENTRAL'
```

## Variáveis de ambiente do servidor

| variável | uso |
|----------|-----|
| `PORT` | porta HTTP (padrão 3000) |
| `ROOM_PIN` | PIN de entrada dos colaboradores (opcional, recomendado na internet) |
| `OPERATOR_PASSWORD` | senha da central; **sem ela, papel operator indisponível** |
| `PRIVATE_CALL_TIMEOUT_MS` | inatividade até encerrar o privado (padrão 300000 = 5 min) |
| `VOICE_MESSAGE_MAX_BYTES` | tamanho máximo da mensagem de voz (padrão 2097152 = 2 MB) |
| `VOICE_MESSAGE_TTL_MS` | prazo para ouvir antes de expirar (padrão 86400000 = 24 h) |
| `VOICE_MESSAGE_RETENTION_MS` | retenção dos metadados encerrados (padrão 7 dias) |
| `SENTINELA_DATA_DIR` | pasta de dados alternativa (testes; padrão `data/`) |
| `STUN_URLS` | servidores STUN separados por vírgula |
| `TURN_URL` / `TURN_USERNAME` / `TURN_CREDENTIAL` | TURN opcional p/ redes fechadas |

## Observações para clientes nativos (Android)

- Áudio: use a biblioteca WebRTC da plataforma; o servidor não processa áudio.
- Busque os `iceServers` em `GET /config` (STUN já vem configurado;
  TURN é opcional via variáveis de ambiente do servidor).
- Mantenha o microfone mudo e só desmute com `granted: true`; mute ao soltar
  o botão ou ao receber `floor`/`private-floor` com outro `speaker`.
- **Ouvir sem interagir:** rode um **foreground service** com notificação
  persistente, mantenha SSE/long-polling + WebRTC vivos com a tela apagada,
  e ao receber `private-call-incoming` toque o bipe, abra o áudio
  (audio focus, abaixando música/GPS) e confirme `delivered` — tudo sem
  toque na tela. Responder é só o botão PTT (grande na tela ou botão do
  fone Bluetooth do capacete — etapa do cliente Android).
- **Mensagem de voz offline:** ao entrar/reconectar, toque as
  `pendingMessages` em sequência (bipe antes de cada uma, audio focus,
  sem toque na tela), baixando `GET /messages/{id}/audio` e confirmando
  `played` ao terminar cada uma. Online, o evento
  `voice-message-pending` dispara o mesmo fluxo. Se estiver em chamada
  privada, enfileire e toque ao encerrar. Gravação no Android: AAC/M4A
  (`audio/mp4`) ou Opus, até 60 s, upload binário direto em
  `POST /messages?to=<nome>`.
- Sem HTTPS, o Android bloqueia HTTP comum por padrão: para aplicativo
  interno, libere cleartext só para o endereço do servidor, ou use HTTPS
  (domínio + certificado) para uso real/venda.
- No navegador, microfone e reprodução automática exigem `localhost` ou
  **HTTPS** e um primeiro gesto do usuário (o clique em "Entrar" já serve).
