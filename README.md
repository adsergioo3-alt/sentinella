# Sentinela PTT 📻

Rádio PTT local, **API-first**: uma sala fixa (Sala Geral), sem banco de
dados (sala e usuários em `data/state.json`), sem dependências — só Node.js.

O colaborador coloca o nome, clica em entrar e já está na sala.
Qualquer plataforma (web, Android, iOS, desktop) cria seu cliente de rádio
usando apenas as APIs — documentação completa em [docs/API.md](docs/API.md).
A página web incluída é só um cliente de referência usando as mesmas APIs.

## Como rodar

```bash
npm start
```

Para exigir PIN de entrada na sala (recomendado se o servidor estiver
na internet), defina a variável `ROOM_PIN`:

```bash
ROOM_PIN=1234 PORT=3001 npm start
```

- Neste computador: http://localhost:3000
- Outro aparelho na mesma rede: http://IP-DO-COMPUTADOR:3000

## Testar a API

```bash
npm test
```

Simula dois clientes usando só HTTP: entrar, presença, sinalização e PTT.

## Estrutura

```
sentinela-ptt/
├── package.json
├── data/state.json   ← sala e usuários (JSON, sem banco)
├── docs/API.md       ← documentação das APIs para qualquer plataforma
├── src/
│   ├── server.js     ← servidor + APIs (presença, floor, sinalização)
│   └── store.js      ← leitura/escrita do JSON
├── public/           ← cliente web de referência (usa as APIs)
└── tests/api.test.js ← teste automatizado da API
```

## Observação importante

Navegadores só liberam o microfone em `localhost` ou **HTTPS**. Em outro
aparelho da rede via `http://IP:3000`, a página abre, mas o microfone pode
ser bloqueado. Próximo passo para uso real na rede: HTTPS local.

## Publicar no Render (plano gratuito)

O projeto já vem pronto: `render.yaml` na raiz, porta via variável `PORT`,
HTTPS automático do Render e STUN configurado para o áudio WebRTC.

1. Suba esta pasta para um repositório no GitHub.
2. No Render: **New → Blueprint**, conecte o repositório e confirme.
   (Ou **New → Web Service**: runtime Node, build `npm ci --omit=dev`,
   start `npm start`, plano Free.)
3. Aguarde o deploy e abra a URL `https://sentinela-ptt.onrender.com`
   (o nome pode variar se já existir outro igual).

Limitações do plano gratuito: o serviço dorme após 15 min sem uso
(a primeira entrada depois disso leva ~1 min) e o arquivo JSON não é
permanente — a sala é fixa e os usuários entram de novo com o nome.

TURN (opcional, para redes muito fechadas): preencha `TURN_URL`,
`TURN_USERNAME` e `TURN_CREDENTIAL` nas variáveis de ambiente do Render.
