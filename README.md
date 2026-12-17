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
| `cep-fallback/` | Extensão CEP sem janela que executa ExtendScript. Cobre a troca de texto de MOGRT no Premiere 26.x e (com o script fixo `server/jsx/caption_from_srt.jsx`) a criação de faixa de legenda. |
| `templates.allowlist.json` | Pastas de onde `create_project_from_template` aceita templates (padrão: `/Volumes/SSD_CACHE_Macmini-01/_TEMPLATES`). `PPRO_BRIDGE_TEMPLATE_DIRS` (separadas por `:`) substitui a lista. |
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
- **Templates sem clique.** `create_project_from_template` só aceita templates de uma pasta da allowlist,
  copia para um caminho que **não existe** (nunca sobrescreve), recusa destino dentro da pasta de templates e
  libera apenas essa cópia nova (arquivo criado pela ponte). Projetos já existentes continuam pedindo *Permitir*.
- **ExtendScript com scripts fixos.** `create_captions_from_srt` e o plano B de `remove_clips` mandam ao fallback
  CEP só scripts fixos do repositório (`server/jsx/`), com os argumentos em JSON; o script confere que o projeto
  ativo é o alvo. A liberação de escrita é checada antes pela UXP.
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
| `create_project_from_template` | Copia um template da allowlist para um caminho novo e abre a cópia já liberada (mantém sequências, trilhas, submix/FX, estilos, bins) | Node (cópia) + UXP |
| `list_items` | Bins, clipes e sequências com caminho de bin e de mídia | UXP |
| `import_media` | Arquivos e pastas; pasta vira bin, subpasta vira sub-bin; `bin` força destino (`A/B`) | UXP (+ Node lista as pastas) |
| `create_sequence` | `9:16` (2160x3840) ou `16:9` (3840x2160) a 23,976, ou qualquer `.sqpreset` | UXP |
| `set_active_sequence`, `get_sequence_info` | Ativar; ler faixas e clipes (início/fim, in/out, mídia) | UXP |
| `duplicate_sequence`, `rename_sequence`, `delete_sequence` | Clonar (clipes, efeitos, efeitos de faixa, submix, legendas) e renomear; apagar (sem perguntar só as criadas pela ponte) | UXP (`createCloneAction`, `createSetNameAction`, `deleteSequence`) |
| `list_caption_tracks`, `set_caption_track_enabled` | Listar faixas de legenda; ligar/desligar (a API não apaga faixa de legenda) | UXP |
| `place_clips` | Lista ordenada com in/out em segundos da mídia, faixa V/A, butt-join automático | UXP |
| `set_clip_transform` | Escala (%), posição (pixels) e rotação (graus) de um clipe; keyframes opcionais | UXP |
| `move_clip`, `trim_clip`, `remove_clips` | Mover no tempo (`to`/`offset`), aparar cabeça/cauda (s da timeline), remover (com ou sem ripple); por padrão levam junto o áudio/vídeo vinculado | UXP (`createMoveAction`, `createSetStart/EndAction`, `createRemoveItemsAction`); remoção cai no ExtendScript (projeto ativo) se a UXP falhar |
| `list_effects`, `apply_effect` | Listar efeitos de vídeo; aplicar por matchName ou apelido (`lumetri`, `drop_shadow`, `warp_stabilizer`, `gaussian_blur`, `transform`) em um clipe ou na faixa toda, com parâmetros | UXP (`VideoFilterFactory`) |
| `copy_clip_effects` | Copiar efeitos de vídeo de um clipe para outros, com valores e keyframes (como Colar Atributos); filtro `effects`, `include_intrinsic` para Motion/Opacity, `reuse` sobrescreve sem duplicar | UXP (`VideoFilterFactory`, `createAppendComponentAction`, `createAddKeyframeAction`) |
| `create_captions_from_srt` | Faixa de legenda *Subtitle* a partir de `.srt` (só no projeto ativo) | UXP (importa) + ExtendScript (`createCaptionTrack`) |
| `import_mogrt` | Insere `.mogrt` na faixa/tempo; ajusta duração; devolve os Graphic Parameters | UXP |
| `inspect_clip` | Componentes e parâmetros de um clipe | UXP |
| `set_mogrt_text` | Troca textos do MOGRT | UXP no 27+, ExtendScript no 26.x |
| `set_audio_level` | Nível em dB (um clipe ou a faixa toda) e keyframes de volume | UXP |
| `add_marker` | Marcador na sequência | UXP |
| `export_frame` | PNG de um quadro da timeline (escala reduzida) e devolve a imagem ao Claude | UXP |
| `save_project` | Salva | UXP |
| `reload_panel_handlers` | Reenvia `handlers.js` ao painel | — |

Convenções: tempos em segundos; faixas como no Premiere (V1 = 1, A2 = 2). Em `place_clips`, `in`/`out` são
segundos **desde o 1º quadro do arquivo**, nunca timecode absoluto: com XAVC de TC 19:09:14:00, o 1º quadro é
`in = 0` (quem calcula por TC subtrai o TC inicial). Até 12/12 a ponte somava o TC de novo e o clipe saía vazio;
agora `place_clips` também recusa `out` depois do fim da mídia. Cortes são alinhados ao quadro da sequência.

## Teste ponta a ponta

```bash
/Volumes/SSD_CACHE_Macmini-01/SOFTS/claude_video_tools/venv/bin/python -I test/make_test_media.py test/media
```

```bash
node test/e2e.mjs
```

Monta um template de teste em `test/out/run_<data>/_TEMPLATES/` (liberado só para o servidor do teste), confere
as recusas de `create_project_from_template` e cria `TESTE_bridge_<data>.prproj` a partir dele, sem clique. Monta a
sequência 9:16 (3 clipes cortados encostados; o `clip_C` tem TC 01:00:00:00 e o quadro é conferido pela cor),
punch-in de 125% e rotação de 90°, MOGRT do After Effects com o campo *Title* trocado, Lumetri/Drop Shadow/Warp,
música a −21 dB na A2, marcador, mover/aparar/remover com áudio vinculado e legenda a partir de SRT. Exporta
quadros, salva e **fecha** o projeto (`E2E_KEEP_OPEN=1` para deixar aberto).
Relatório em `e2e_report.json`. Usa só mídia sintética (nada de material de cliente).

Ver [docs/LIMITACOES.md](docs/LIMITACOES.md) para o que a API UXP não cobre e o que ficou em ExtendScript.
