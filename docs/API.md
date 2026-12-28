# API do Sentinela PTT (v1)

Base: `http://IP-DO-SERVIDOR:3000/api/v1`

Qualquer plataforma (web, Android, iOS, desktop, outro servidor) cria um
cliente de rádio usando só estas APIs. O servidor cuida de: entrada na sala,
presença, controle de quem fala e repasse da sinalização. O **áudio** vai
direto entre os clientes via **WebRTC** (cada plataforma usa sua biblioteca
WebRTC e troca offer/answer/ice pela API de sinalização).

## Fluxo do colaborador

1. Coloca o nome e clica em entrar → `POST /join`
2. Guarda o `token` recebido e usa em todas as chamadas seguintes
3. Escuta eventos (`GET /events` SSE ou `GET /events/poll` long-polling)
4. Conecta o áudio WebRTC com quem já está na sala (`POST /signal`)
5. Segura o botão → `POST /ptt/start`; solta → `POST /ptt/stop`
6. Sai → `POST /leave` (ou para de mandar heartbeat/eventos por 20s)

## Autenticação

Depois do `/join`, envie o token em todas as chamadas:

```
Authorization: Bearer SEU_TOKEN
```

No SSE, como nem toda plataforma permite header, também aceita
`GET /events?token=SEU_TOKEN`.

## Endpoints

### GET /config — configuração WebRTC (sem token)
Devolve os `iceServers` (STUN/TURN) que o cliente deve usar no WebRTC.
```json
{ "iceServers": [{ "urls": ["stun:stun.l.google.com:19302"] }] }
```

### GET /health — servidor vivo? (sem token)
```json
{ "ok": true, "version": "1.0.0" }
```

### GET /room — sala, quem está online e quem fala (sem token)
```json
{ "room": { "id": "geral", "name": "Sala Geral" },
  "online": [{ "id": "...", "name": "Adriano" }], "speaker": null }
```

### POST /join — entrar na sala só com o nome (sem token)
Requisição: `{ "name": "Adriano", "pin": "1234" }`
O `pin` só é exigido se o servidor tiver a variável `ROOM_PIN` definida
(veja `pinRequired` em `GET /config`). PIN errado retorna `401 invalid_pin`;
5 tentativas erradas bloqueiam o IP por 1 minuto (`429`).
Resposta:
```json
{ "user": { "id": "...", "name": "Adriano" },
  "token": "...",
  "room": { "id": "geral", "name": "Sala Geral" },
  "peers": [{ "id": "...", "name": "Eli" }],
  "speaker": null,
  "cursor": 12 }
```
`peers` = quem já estava na sala (conecte o WebRTC com eles).
`cursor` = ponto de partida para o long-polling de eventos.

### POST /leave — sair da sala
### POST /heartbeat — "ainda estou aqui" (a cada ~5s, se não usar SSE)
### GET /presence — quem está online e quem fala
### GET /ptt — quem está transmitindo agora (`speaker`)

### GET /events — eventos em tempo real (SSE)
Stream `text/event-stream`, uma linha `data: {...}` por evento.

### GET /events/poll?cursor=N&timeout=20 — eventos via long-polling
Para plataformas sem SSE: a chamada espera até 20s por eventos novos.
Resposta: `{ "events": [...], "cursor": 15 }` — use o novo `cursor` na
próxima chamada, em loop. Cada poll também conta como heartbeat.

### POST /signal — sinalização WebRTC para outro usuário
Requisição: `{ "to": "ID_DO_USUARIO", "kind": "offer|answer|ice", "data": { } }`
O destino recebe um evento `signal` com `from`, `kind` e `data`.

### POST /ptt/start — apertar para falar
Resposta: `{ "granted": true, "speaker": "SEU_ID" }` se o canal estava livre,
ou `{ "granted": false, "speaker": "ID_DE_QUEM_FALA" }` se ocupado.
Só ligue o microfone se `granted` for `true`.

### POST /ptt/stop — soltar o botão

## Eventos recebidos

| type          | campos              | quando                              |
|---------------|---------------------|-------------------------------------|
| `connected`   | `speaker`           | ao abrir o SSE                      |
| `user-joined` | `user {id,name}`    | alguém entrou na sala               |
| `user-left`   | `userId`, `reason`  | alguém saiu (`left` ou `timeout`)   |
| `floor`       | `speaker` (ou null) | mudou quem está transmitindo        |
| `signal`      | `from`,`kind`,`data`| sinalização WebRTC para você        |

Todo evento tem `seq` (número crescente) e `ts` (data/hora ISO).

## Erros

```json
{ "error": { "code": "unauthorized", "message": "token inválido..." } }
```
Códigos: `invalid_name` (400), `unauthorized` (401),
`peer_offline` (404), `invalid_kind` (400), `not_found` (404),
`invalid_pin` (401), `too_many_attempts` (429).

## Exemplo rápido (curl)

```bash
# entrar
curl -X POST http://localhost:3000/api/v1/join \
  -H 'Content-Type: application/json' -d '{"name":"Adriano"}'

# apertar para falar (troque TOKEN)
curl -X POST http://localhost:3000/api/v1/ptt/start \
  -H 'Authorization: Bearer TOKEN'

# escutar eventos
curl -N "http://localhost:3000/api/v1/events?token=TOKEN"
```

## Observações para clientes nativos

- Áudio: use a biblioteca WebRTC da plataforma; o servidor não processa áudio.
- Busque os `iceServers` em `GET /config` (STUN já vem configurado;
  TURN é opcional via variáveis de ambiente do servidor).
- Mantenha o microfone mudo e só desmute com `granted: true`; mute ao soltar
  o botão ou ao receber `floor` com outro `speaker`.
