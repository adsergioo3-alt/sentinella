# Sentinela PTT 📻 — v1.5.2

> **v1.5.2:** correção a partir dos logs reais de 2026-12-29 — peer
> WebRTC idempotente por sessão (um `RTCPeerConnection` por par, offer
> única, sem candidatos duplicados), log com id curto de cada sessão
> para diferenciar duas sessões com o mesmo nome, e resumo ICE após
> 6s/15s (estados e tipos de candidato dos dois lados; sem candidato
> relay/TURN e sem conectar, avisa que NAT fechado é o suspeito).
>
> **v1.5.0:** modal de **logs de diagnóstico** no cliente web — botão
> discreto "📋 Logs" sempre visível (canto inferior direito) abre um
> modal com as últimas 300 entradas da sessão (horário, nível
> info/aviso/erro): entrada na sala, SSE, presença, floor, chamada
> privada, mensagens de voz e WebRTC por par (peer, estados de
> conexão/ICE/sinalização, offer/answer, candidatos ICE por tipo com IP
> mascarado, track remota, microfone, erros de API/autoplay). Botões
> Copiar, Baixar .txt e Limpar, com rolagem automática opcional.
> **Nunca registra PIN, senha da central, token ou conteúdo de
> mensagens.** Se o áudio falhar, abra os logs, copie e envie para
> análise. Layout slim do operador e visão do colaborador intactos.


> **v1.4.1:** correção do áudio ao vivo no cliente web — ninguém ouvia
> ninguém (presença/floor OK) porque o sender era esvaziado antes da
> offer/answer e a m-line nascia sem envio. Agora cada peer tem um clone
> próprio da track do microfone, sempre presente e mudo fora do floor
> (no privado, só o clone do par abre). Layout slim da v1.4.0 mantido.
> Se mesmo assim o áudio não fechar entre redes diferentes (ex.: 4G de
> operadora com NAT fechado), configure TURN no servidor
> (`TURN_URL`/`TURN_USERNAME`/`TURN_CREDENTIAL`) — hoje só há STUN.
Rádio PTT **API-first** para equipes de segurança: uma sala fixa
(Sala Geral), sem banco de dados (sala, usuários, registro de chamadas e
metadados das mensagens em `data/state.json`; áudio das mensagens em
`data/messages/`), sem dependências — só Node.js.

Dois papéis:

- **Colaborador** entra só com o nome (+ PIN da sala, se configurado) e
  ouve o canal geral. Quando a central chama no privado, ele ouve
  **automaticamente, sem tocar em nada** (bipe + voz), com o microfone
  mudo — o botão grande serve só para responder enquanto pressionado.
  Pensado para quem está de moto/dirigindo.
- **Central (operador)** entra com senha própria, vê quem está online e
  o status de cada um (livre / falando / em privado), chama um
  colaborador específico no canal privado — só os dois ouvem — e grava
  **mensagem de voz** para um colaborador pelo nome, online ou offline:
  ele ouve automaticamente ao entrar, sem tocar em nada.

Qualquer plataforma (web, Android, iOS, desktop) cria seu cliente usando
apenas as APIs — documentação completa em [docs/API.md](docs/API.md).
A página web incluída é só um cliente de referência usando as mesmas APIs.

## Como rodar

```bash
npm start
```

Com PIN da sala e senha da central (recomendado se o servidor estiver
na internet — ex.: sua máquina na porta 3001):

```bash
ROOM_PIN=1234 OPERATOR_PASSWORD='troque-esta-senha' PORT=3001 npm start
```

- `ROOM_PIN` — PIN que o colaborador digita para entrar (opcional).
- `OPERATOR_PASSWORD` — senha da central. **Sem essa variável, ninguém
  entra como operador** (não existe senha padrão). Troque o exemplo acima
  por uma senha sua e não compartilhe com a equipe de campo.
- `PRIVATE_CALL_TIMEOUT_MS` — inatividade até a chamada privada encerrar
  sozinha (padrão: 5 minutos).
- `VOICE_MESSAGE_MAX_BYTES` — tamanho máximo da mensagem de voz
  (padrão: 2 MB). `VOICE_MESSAGE_TTL_MS` — prazo para ouvir antes de
  expirar (padrão: 24 h).
- Neste computador: http://localhost:3000
- Outro aparelho na mesma rede: http://IP-DO-COMPUTADOR:3000

## Como funciona a chamada privada

1. A central clica em **“Falar privado”** ao lado do colaborador.
2. Se ele estiver falando no canal geral, o canal é liberado na hora
   (prioridade da central).
3. No aparelho dele: bipe curto, voz da central sai automaticamente,
   microfone mudo. Ele só aperta o botão se quiser responder.
4. Os demais veem apenas “🔒 em privado” — não ouvem nem recebem a
   sinalização da chamada, e o canal geral fica cortado para o par.
5. A central encerra (ou o colaborador, ou 5 min sem atividade) e os
   dois voltam ao canal geral.
6. Fica registro de quem chamou quem, horário e entrega em
   `data/state.json` (`callLog`) — **sem gravar áudio**.

## Como funciona a mensagem de voz para offline

1. A central clica em **“🎙️ Mensagem”** ao lado do colaborador online,
   ou digita o nome de quem está offline (a lista sugere nomes já
   conhecidos) e clica em **“Gravar mensagem”** — até 60 segundos,
   parar envia.
2. O áudio fica guardado no servidor (`data/messages/`) com status
   **aguardando ouvir**. A central vê a lista de enviadas com status
   (aguardando / entregue / ouvida / expirada / cancelada) e pode
   cancelar enquanto estiver aguardando.
3. Quando o colaborador entra (ou reconecta), ouve as mensagens em
   sequência **automaticamente**, após um bipe, sem tocar em nada. Se o
   navegador bloquear a reprodução automática, aparece um único botão
   grande de ouvir (no Android, com o aplicativo em segundo plano, será
   automático de verdade).
4. Ao terminar de ouvir, o áudio é apagado do servidor e a central vê
   **“✅ ouvida”**. Se ninguém ouvir em 24 h, a mensagem expira e o
   áudio é apagado.
5. Só o destinatário (mesmo nome + PIN da sala) baixa e ouve; nenhum
   outro colaborador acessa. Atenção: a identidade é nome + PIN
   compartilhado, não conta individual — quem entrar com o mesmo nome
   recebe as mensagens daquele nome.

## Testar a API

```bash
npm test
```

Simula clientes usando só HTTP: entrar, presença, sinalização, PTT geral,
o fluxo completo da chamada privada (login da central com/sem senha,
colaborador proibido de iniciar, evento só para o alvo, floor liberado,
entrega, prioridade, encerramento, histórico e timeout) e o das
mensagens de voz (envio para offline, terceiro sem acesso, entrega ao
entrar, status até ouvida, cancelamento, limite de tamanho e expiração).
Os testes usam pasta de dados temporária e não sujam `data/`.

## Estrutura

```
sentinela-ptt/
├── package.json
├── data/state.json   ← sala, usuários, chamadas e metadados (JSON)
├── data/messages/    ← áudios das mensagens aguardando (apagados ao ouvir)
├── docs/API.md       ← documentação das APIs para qualquer plataforma
├── src/
│   ├── server.js     ← servidor + APIs (presença, floor, privado, mensagens)
│   └── store.js      ← leitura/escrita do JSON
├── public/           ← cliente web de referência (usa as APIs)
└── tests/            ← testes automatizados da API (api + messages)
```

## Observação importante

Navegadores só liberam o microfone em `localhost` ou **HTTPS**. Em outro
aparelho da rede via `http://IP:3000`, a página abre, mas o microfone pode
ser bloqueado — e a reprodução automática do áudio também depende de um
primeiro gesto do usuário (o clique em “Entrar”). Para uso real: HTTPS
(domínio + certificado) e, no Android, foreground service para ouvir com
a tela apagada (ver notas em [docs/API.md](docs/API.md)).

## Publicar no Render (plano gratuito)

O projeto já vem pronto: `render.yaml` na raiz, porta via variável `PORT`,
HTTPS automático do Render e STUN configurado para o áudio WebRTC.

1. Suba esta pasta para um repositório no GitHub.
2. No Render: **New → Blueprint**, conecte o repositório e confirme.
   (Ou **New → Web Service**: runtime Node, build `npm ci --omit=dev`,
   start `npm start`, plano Free.)
3. Preencha `ROOM_PIN` e `OPERATOR_PASSWORD` nas variáveis de ambiente.
4. Aguarde o deploy e abra a URL `https://sentinela-ptt.onrender.com`
   (o nome pode variar se já existir outro igual).

Limitações do plano gratuito: o serviço dorme após 15 min sem uso
(a primeira entrada depois disso leva ~1 min) e o arquivo JSON não é
permanente — a sala é fixa, os usuários entram de novo com o nome e
mensagens de voz aguardando podem se perder num reinício (para uso real,
rode na sua máquina/VPS com disco permanente).

TURN (opcional, para redes muito fechadas): preencha `TURN_URL`,
`TURN_USERNAME` e `TURN_CREDENTIAL` nas variáveis de ambiente do Render.

## Versionamento

Regra do projeto: **toda mudança entregue sobe a versão** e o layout
sempre mostra a versão atual (selo ao lado do título, rodapé e título
da aba), buscada do servidor em `GET /api/v1/config` — nunca escrita à
mão na página.

- Correção de erro: sobe o **patch** (ex.: 1.3.0 → 1.3.1).
- Recurso novo compatível: sobe o **minor** (ex.: 1.3.1 → 1.4.0).
- Mudança que quebra compatibilidade: sobe o **major** (ex.: 1.4.0 → 2.0.0).

A fonte única da versão é o campo `version` do `package.json` (o
servidor lê dele; `GET /api/v1/health` e `GET /api/v1/config` retornam
esse valor). Ao subir a versão, atualize também `package-lock.json`,
o título deste README e os exemplos em `docs/API.md`. O teste
`tests/version.test.js` garante que servidor, layout e `package.json`
estão em sincronia.
