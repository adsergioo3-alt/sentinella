# Sentinela PTT 📻 — v1.7.3

> **v1.7.3 — caixa de mensagem de voz oculta na central web:** remove os controles de gravação e envio da tela da central. A v1.7.2 ocultou o histórico e a auditoria da tela principal. A v1.7.1 adicionou tema escuro persistente e PTT compacto sempre acessível. A v1.7.0 renovou o layout web e adotou PTT por toque alternado: um toque liga, o seguinte desliga (com limite de 60s). A base continua a da v1.6.0 — **voz pelo servidor, sem TURN:** o áudio ao vivo não vai
> mais direto entre os aparelhos (WebRTC mesh, que falhava entre redes
> diferentes sem servidor TURN). Agora cada cliente abre um
> **WebSocket no próprio servidor** (`GET /api/v1/audio`), autentica
> com o token de sessão e troca **PCM 16 kHz** (16-bit, mono, frames
> de 20 ms). O servidor valida quem tem o floor e repassa a voz só
> para quem deve ouvir — no geral, todos os outros fora de privado;
> no privado, só o par. É uma conexão TCP/TLS de saída igual ao
> HTTPS, então atravessa NAT de operadora sem configuração extra.
> **Auditoria:** cada transmissão fica registrada (quem falou, quando,
> escopo/par, duração, ouvintes, resultado) em `data/audit.jsonl`,
> consultável/exportável pela central (botão 🧾 Auditoria ou
> `GET /api/v1/audit`). **Gravação de áudio desligada por padrão** —
> só com `RECORD_AUDIO=1` (ver aviso legal abaixo). APIs de presença,
> floor, chamada privada e mensagem de voz gravada continuam as
> mesmas; saíram a sinalização WebRTC (`/signal`) e o STUN/TURN.
> Contrato completo do canal em [docs/API.md](docs/API.md).

Rádio PTT **API-first** para equipes de segurança: uma sala fixa
(Sala Geral), sem banco de dados (sala, usuários, registro de chamadas e
metadados das mensagens em `data/state.json`; áudio das mensagens em
`data/messages/`; auditoria em `data/audit.jsonl`), sem dependências —
só Node.js (inclusive o WebSocket, implementado em `src/ws.js`).

**Banda do áudio ao vivo:** PCM 16 kHz × 16 bits = **256 kbps por
ouvinte** (32 KB/s). Quem fala envia 256 kbps uma vez; o servidor gasta
256 kbps × nº de ouvintes na saída. Por que PCM e não um codec: zero
dependência e zero CPU de codec no servidor e nos clientes (Android e
C# falam PCM nativamente), latência mínima e simplicidade — o custo é
banda, aceitável para equipes pequenas. E sem TURN: a voz usa a mesma
conexão de saída do HTTPS, que funciona em qualquer rede.

Dois papéis:

- **Colaborador** entra só com o nome (+ PIN da sala, se configurado) e
  ouve o canal geral. Quando a central chama no privado, ele ouve
  **automaticamente, sem tocar em nada** (bipe + voz), com o microfone
  mudo — o botão compacto serve só para responder: um toque liga a transmissão e o toque seguinte desliga.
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
- `RECORD_AUDIO` — `1` grava um WAV de cada transmissão em
  `data/recordings/` (**padrão: desligado**; leia o aviso abaixo).
  `RECORDING_RETENTION_DAYS` — dias até apagar as gravações (padrão 7).
- `AUDIT_MAX_BYTES` — tamanho para rotacionar `data/audit.jsonl`
  (padrão 5 MB, mantém 3 arquivos).
- Neste computador: http://localhost:3000
- Outro aparelho na mesma rede: http://IP-DO-COMPUTADOR:3000

## Como funciona a chamada privada

1. A central clica em **“Falar privado”** ao lado do colaborador.
2. Se ele estiver falando no canal geral, o canal é liberado na hora
   (prioridade da central).
3. No aparelho dele: bipe curto, voz da central sai automaticamente,
   microfone mudo. Ele só aperta o botão se quiser responder.
4. Os demais veem apenas “🔒 em privado” — o isolamento é feito no
   servidor, que só repassa o áudio ao par e corta o geral para os dois.
5. A central encerra (ou o colaborador, ou 5 min sem atividade) e os
   dois voltam ao canal geral.
6. Fica registro de quem chamou quem, horário e entrega em
   `data/state.json` (`callLog`) e de cada transmissão na auditoria —
   **sem gravar áudio** (a menos que `RECORD_AUDIO=1`, abaixo).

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

## Auditoria e gravação das transmissões

Toda transmissão ao vivo (geral ou privada) gera um registro em
`data/audit.jsonl`: quem falou (nome/papel), início/fim, duração,
escopo e par no privado, frames/bytes, quantos ouviram e o resultado
(entregue / sem ouvintes / interrompida). O arquivo rotaciona por
tamanho (5 MB, mantém 3). A central consulta no cliente web pelo botão
**🧾 Auditoria de transmissões** ou pela API `GET /api/v1/audit`
(filtros por período/pessoa, exportação CSV) — só o operador acessa.

**Gravação de áudio: desligada por padrão.** Ligando `RECORD_AUDIO=1`
no servidor, cada transmissão também vira um WAV em
`data/recordings/<id>.wav`, ligado ao registro de auditoria, apagado
automaticamente após `RECORDING_RETENTION_DAYS` dias (padrão 7) e
baixável só pela central (`GET /api/v1/audit/{id}/audio`). Os clientes
são avisados (`recordingEnabled` no `/config` e no canal de áudio).

> ⚠️ **Antes de ligar a gravação em produção:** gravar a voz da equipe
> envolve **consentimento, legislação trabalhista e privacidade**
> (no Brasil, também a LGPD). Informe formalmente todos os
> colaboradores de que as transmissões do rádio são gravadas, para
> qual finalidade (ex.: segurança, apuração de ocorrências), por
> quanto tempo ficam guardadas e quem pode ouvi-las; colha o
> consentimento/ciência por escrito quando cabível e restrinja o
> acesso às gravações ao mínimo necessário. Este aviso não substitui
> orientação jurídica — valide com um advogado trabalhista antes de
> usar gravações para qualquer medida disciplinar.

## Testar a API

```bash
npm test
```

Simula clientes usando só HTTP + WebSocket: entrar, presença, PTT geral,
o fluxo completo da chamada privada (login da central com/sem senha,
colaborador proibido de iniciar, evento só para o alvo, floor liberado,
entrega, prioridade, encerramento, histórico e timeout), o das
mensagens de voz (envio para offline, terceiro sem acesso, entrega ao
entrar, status até ouvida, cancelamento, limite de tamanho e expiração)
e o do **relay de voz** (geral entrega aos outros e não ao transmissor,
privado só ao par, sem floor não entrega, auth inválida fecha,
auditoria registra, endpoint só do operador, gravação desligada por
padrão não cria arquivo e ligada gera WAV). Os testes usam pasta de
dados temporária e não sujam `data/`.

## Estrutura

```
sentinela-ptt/
├── package.json
├── data/state.json   ← sala, usuários, chamadas e metadados (JSON)
├── data/messages/    ← áudios das mensagens aguardando (apagados ao ouvir)
├── data/audit.jsonl  ← auditoria das transmissões (rotação 5 MB × 3)
├── data/recordings/  ← WAVs das transmissões (só com RECORD_AUDIO=1)
├── docs/API.md       ← documentação das APIs para qualquer plataforma
├── src/
│   ├── server.js     ← servidor + APIs (presença, floor, privado, mensagens)
│   ├── ws.js         ← WebSocket RFC 6455 mínimo (sem dependências)
│   ├── audio-relay.js← relay de voz PCM + auditoria por transmissão
│   ├── audit.js      ← audit.jsonl, rotação, WAV e retenção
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

O projeto já vem pronto: `render.yaml` na raiz, porta via variável `PORT`
e HTTPS automático do Render (o canal de áudio vira WSS sozinho).

1. Suba esta pasta para um repositório no GitHub.
2. No Render: **New → Blueprint**, conecte o repositório e confirme.
   (Ou **New → Web Service**: runtime Node, build `npm ci --omit=dev`,
   start `npm start`, plano Free.)
3. Preencha `ROOM_PIN` e `OPERATOR_PASSWORD` nas variáveis de ambiente.
4. Aguarde o deploy e abra a URL `https://sentinela-ptt.onrender.com`
   (o nome pode variar se já existir outro igual).

Limitações do plano gratuito: o serviço dorme após 15 min sem uso
(a primeira entrada depois disso leva ~1 min) e os arquivos de dados
não são permanentes — a sala é fixa, os usuários entram de novo com o
nome e mensagens de voz aguardando, auditoria e gravações podem se
perder num reinício (para uso real, rode na sua máquina/VPS com disco
permanente). Não há mais STUN/TURN para configurar: a voz passa pelo
servidor.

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
