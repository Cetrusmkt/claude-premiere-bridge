# Claude Premiere Bridge

Ponte local entre o Claude Code e o Adobe Premiere Pro (2026 / 26.5.3), feita para substituir o plugin pago
Higgsfield no controle do Premiere. Nada sai da máquina: o Claude Code fala com o servidor por stdio, e o
servidor fala com o Premiere por WebSocket em `127.0.0.1:47653`.

```
Claude Code ──stdio(MCP)──> server/index.mjs ──WebSocket 127.0.0.1:47653──> painel UXP "Claude Bridge"  (API UXP)
                                                                         └─> extensão CEP invisível       (ExtendScript, só o que a UXP não cobre)
```

## Peças

| Pasta | O que é |
| --- | --- |
| `server/` | Servidor MCP (Node ≥ 20) + hub WebSocket. A 1ª instância vira dona da porta; outras sessões do Claude viram *relay* e usam a mesma conexão. |
| `uxp-plugin/` | Plugin UXP (painel). `main.js` = conexão, fila de comandos e trava de escrita. `handlers.js` = comandos (reenviado pelo servidor a cada conexão, então editar o arquivo + `reload_panel_handlers` basta, sem reinstalar). |
| `cep-fallback/` | Extensão CEP sem janela que executa ExtendScript. Hoje cobre só a troca de texto de MOGRT no Premiere 26.x. |
| `presets/` | `Vertical 2160x3840 23.976.sqpreset` (9:16) e `UHD 3840x2160 23.976.sqpreset` (16:9). O vertical é o preset UHD 23,976 da Adobe com as dimensões trocadas. |
| `test/` | `make_test_media.py` (mídia sintética), `e2e.mjs` (teste ponta a ponta via MCP). |
| `scripts/` | `pack-ccx.mjs` (empacota o plugin UXP), `call.mjs` (chamada avulsa para depuração). |

## Instalação

Pré-requisitos: Node 20+ (aqui: `~/.nvm/versions/node/v24.21.0`), `npm install` na raiz do repositório.

### 1. Servidor no Claude Code

```bash
claude mcp add premiere-bridge --scope user -- ~/.nvm/versions/node/v24.21.0/bin/node /Volumes/SSD_CACHE_Macmini-01/SOFTS/claude_premiere_bridge/server/index.mjs
```

Conferir com `claude mcp list` (deve aparecer `premiere-bridge ... ✔ Connected`). No app desktop o binário
`claude` fica em `~/Library/Application Support/Claude/claude-code/<versão>/<hash>/claude.app/Contents/MacOS/claude`.

### 2. Plugin UXP (painel "Claude Bridge")

Opção A, instalação (usada nesta máquina, não precisa do UXP Developer Tool):

```bash
node scripts/pack-ccx.mjs
```

```bash
"/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent" --install /Volumes/SSD_CACHE_Macmini-01/SOFTS/claude_premiere_bridge/dist/com.sanar.claudebridge_PPRO.ccx
```

Use caminho **absoluto** (com caminho relativo o UPIA falha com `status = -160`). Depois, no Premiere:
**Window > UXP Plugins > Claude Bridge**. Se mudou o `manifest.json`, reinstale e reinicie o Premiere.

Opção B, desenvolvimento pelo UXP Developer Tool (UDT):

1. Instale o **UXP Developer Tools** pelo app Creative Cloud (aba *Todos os apps*).
2. No Premiere: *Settings > Plugins > Enable Developer Mode* e reinicie o Premiere.
3. No UDT: *Add Plugin* > selecione `uxp-plugin/manifest.json` > no menu `•••` do plugin, *Load*.
4. O painel abre sozinho; *Reload* no UDT recarrega após mudanças em `main.js`/`manifest.json`.
   (Para mudanças só em `handlers.js` basta a ferramenta `reload_panel_handlers`.)

O painel mostra a bolinha verde quando conectado, a lista de projetos liberados para escrita (com botão
*revogar*), o botão *Liberar projeto ativo* e um log. Se ficar vermelho, veja o log do UXP em
`~/Library/Logs/Adobe/Adobe Premiere Pro 2026/UXPLogs_*.log`.

### 3. Fallback ExtendScript (extensão CEP assinada)

Só necessário no Premiere 26.x (para trocar texto de MOGRT). A extensão é assinada com certificado próprio
(sem mexer no `PlayerDebugMode`) e não tem janela: inicia com o Premiere e conecta sozinha.

```bash
.tools/zxpsign/ZXPSignCmd -sign cep-fallback dist/com.sanar.claudebridge.es.zxp .tools/cert/claudebridge.p12 "$(cat .tools/cert/password.txt)"
```

```bash
"/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent" --install /Volumes/SSD_CACHE_Macmini-01/SOFTS/claude_premiere_bridge/dist/com.sanar.claudebridge.es.zxp
```

Depois reinicie o Premiere. `ZXPSignCmd` 4.1.3 (macOS, x86_64 via Rosetta) veio de
`github.com/Adobe-CEP/CEP-Resources/ZXPSignCMD/4.1.3/macOS`; o certificado e a senha ficam em `.tools/`
(fora do git). A assinatura não usa servidor de timestamp, para nada sair da máquina.

## Segurança e convivência com o trabalho do editor

- **Trava de escrita.** Toda ferramenta que altera um projeto checa se ele está liberado. Projetos criados por
  `create_project` nascem liberados. Qualquer outro projeto abre um **diálogo modal Permitir / Negar** por
  cima do Premiere (sem resposta em 90 s, o comando falha e nada é alterado). O usuário também pode liberar
  direto no painel: deixe o projeto ativo e clique em **Liberar projeto ativo**. A liberação fica salva no
  painel até alguém clicar em *revogar*. A liberação é por caminho do arquivo: uma cópia de um `.prproj`
  liberado é outro projeto e precisa ser liberada de novo.
- **Projeto alvo explícito.** As ferramentas aceitam `project_path`; com ele a ponte opera naquele projeto
  mesmo que o editor esteja com outro projeto em foco (UXP). Sem ele, usa o projeto ativo.
- **ExtendScript só no projeto ativo.** O fallback CEP confere se `app.project.path` é o projeto alvo e
  recusa caso contrário.
- **Desfazer.** As edições entram no histórico do Premiere como `Claude: ...` (Cmd+Z funciona).
- **Fila.** O painel executa um comando por vez.
- `close_project` só fecha projetos criados pela ponte.
- `debug_eval` / `debug_extendscript` só existem com `PPRO_BRIDGE_DEBUG=1` no ambiente do servidor.

## Ferramentas MCP

| Ferramenta | Faz | Via |
| --- | --- | --- |
| `bridge_status` | Painel/CEP conectados, versões, modo owner/relay | — |
| `list_projects`, `get_project_info` | Projetos abertos; sequências (tamanho, fps, duração) | UXP |
| `create_project`, `open_project`, `close_project` | Projeto novo (liberado); abrir (pede confirmação); fechar (só os criados pela ponte) | UXP |
| `list_items` | Bins, clipes e sequências com caminho de bin e de mídia | UXP |
| `import_media` | Arquivos e pastas; pasta vira bin, subpasta vira sub-bin; `bin` força destino (`A/B`) | UXP (+ Node lista as pastas) |
| `create_sequence` | `9:16` (2160x3840) ou `16:9` (3840x2160) a 23,976, ou qualquer `.sqpreset` | UXP |
| `set_active_sequence`, `get_sequence_info` | Ativar; ler faixas e clipes (início/fim, in/out, mídia) | UXP |
| `duplicate_sequence`, `rename_sequence`, `delete_sequence` | Clonar (clipes, efeitos, efeitos de faixa, submix, legendas) e renomear; apagar (sem perguntar só as criadas pela ponte) | UXP (`createCloneAction`, `createSetNameAction`, `deleteSequence`) |
| `list_caption_tracks`, `set_caption_track_enabled` | Listar faixas de legenda; ligar/desligar (a API não apaga faixa de legenda) | UXP |
| `place_clips` | Lista ordenada com in/out em segundos da mídia, faixa V/A, butt-join automático | UXP |
| `set_clip_transform` | Escala (%) e posição (pixels) de um clipe; keyframes opcionais | UXP |
| `import_mogrt` | Insere `.mogrt` na faixa/tempo; ajusta duração; devolve os Graphic Parameters | UXP |
| `inspect_clip` | Componentes e parâmetros de um clipe | UXP |
| `set_mogrt_text` | Troca textos do MOGRT | UXP no 27+, ExtendScript no 26.x |
| `set_audio_level` | Nível em dB (um clipe ou a faixa toda) e keyframes de volume | UXP |
| `add_marker` | Marcador na sequência | UXP |
| `export_frame` | PNG de um quadro da timeline (escala reduzida) e devolve a imagem ao Claude | UXP |
| `save_project` | Salva | UXP |
| `reload_panel_handlers` | Reenvia `handlers.js` ao painel | — |

Convenções: tempos em segundos; faixas como no Premiere (V1 = 1, A2 = 2). Em `place_clips`, `in`/`out` são
segundos **desde o início do arquivo** (a ponte soma o timecode inicial da mídia, testado com TC 01:00:00:00);
cortes são alinhados ao quadro da sequência.

## Teste ponta a ponta

```bash
/Volumes/SSD_CACHE_Macmini-01/SOFTS/claude_video_tools/venv/bin/python -I test/make_test_media.py test/media
```

```bash
node test/e2e.mjs
```

Cria `test/out/run_<data>/TESTE_bridge_<data>.prproj`, monta a sequência 9:16 (3 clipes cortados encostados,
punch-in de 125% no 2º, MOGRT do After Effects com o campo *Title* trocado, música a −21 dB na A2,
marcador), exporta `frame_3s.png`, salva e **fecha** o projeto (`E2E_KEEP_OPEN=1` para deixar aberto).
Relatório em `e2e_report.json`. Usa só mídia sintética (nada de material de cliente).

Ver [docs/LIMITACOES.md](docs/LIMITACOES.md) para o que a API UXP não cobre e o que ficou em ExtendScript.
