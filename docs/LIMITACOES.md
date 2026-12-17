# Limitações da API UXP do Premiere encontradas (26.5.3)

Fonte: documentação oficial `developer.adobe.com/premiere-pro/uxp` (repositório `AdobeDocs/uxp-premiere-pro`,
changelog até a 27.0) e testes reais no Premiere 26.5.3 desta máquina (2026-12-08 e 2026-12-12).

## Ficou em ExtendScript (extensão CEP)

| Recurso | Por quê | Como |
| --- | --- | --- |
| Criar faixa de legenda a partir de `.srt` | Na 26.5.3 a UXP importa o `.srt` (vira um `ClipProjectItem` comum), mas `SequenceEditor.createOverwriteItemAction` e `createInsertProjectItemAction` com esse item são aceitos e não fazem nada (nenhuma faixa de legenda, nenhum clipe). `CaptionTrack` só lista, renomeia e liga/desliga. `Transcript.createImportTextSegmentsAction` é transcrição, não legenda. | A UXP importa o `.srt` (bin `LEGENDAS`) e o ExtendScript faz `Sequence.createCaptionTrack(item, início, Sequence.CAPTION_FORMAT_SUBTITLE)`. Só no projeto **ativo**. O script é fixo, em `server/jsx/caption_from_srt.jsx`, e vai pelo canal de avaliação que a extensão CEP instalada já tem (assim não é preciso reinstalar a extensão nem reiniciar o Premiere). Testado: faixa *Subtitle* com 2 itens. |
| Trocar texto de MOGRT (After Effects) | Na 26.5, `ComponentParam.getStartValue()` devolve `null` para campos de texto, `getValueAtTime` diz *"not supported for these value types"* e `createKeyframe("texto")` (string pura ou JSON `{"textEditValue":…}`) dá *"Illegal Parameter type"*. A classe `MogrtText` (getText/setText) só existe a partir da **27.0**. | `clip.getMGTComponent().properties.getParamForDisplayName(nome).setValue(json, true)`, trocando `textEditValue`. Só no projeto **ativo**. No 27+ a ponte usa a UXP automaticamente. |

Tentativa descartada: gerar uma cópia do `.mogrt` com o texto padrão trocado no `definition.json`. O Premiere
renderiza o texto do `project.aegraphic`, não o do `definition.json`.

## Limitações e cuidados da UXP (contornados no código)

- **Não há ponte UXP → ExtendScript no Premiere.** Por isso o fallback é uma extensão CEP separada,
  ligada ao mesmo hub WebSocket.
- **Graphic Parameters aparecem com atraso.** Logo após `SequenceEditor.insertMogrtFromPath`, a cadeia de
  componentes do clipe só tem Opacity e Motion; o `AE.ADBE Capsule` aparece instantes depois.
  `import_mogrt` espera até 5 s.
- **MOGRT feito no Premiere** (`.prgraphic`, ex.: *Basic Title*): a UXP só expõe Opacity, Motion e
  *Vector Motion*; o texto da camada não aparece como parâmetro. Os templates da marca são do After
  Effects (`.aegraphic`) e funcionam pelo caminho acima.
- **Ações só dentro de `project.lockedAccess()`** (obrigatório desde a 26.3) e aplicadas por
  `executeTransaction` (entram no Desfazer).
- **Cortes**: não há "inserir subclipe com in/out". A ponte faz in/out no item do projeto
  (`createSetInOutPointsAction`), `createOverwriteItemAction` e depois limpa o in/out do item.
- **Timecode da mídia (corrigido em 12/12)**: `ClipProjectItem.createSetInOutPointsAction` já trabalha em
  tempo **relativo ao início do arquivo**, e `TrackItem.getInPoint()` também devolve tempo relativo. A versão
  antiga somava `Media.start` (o TC inicial) ao in/out, o que mandava o corte para depois do fim da mídia:
  quadro vazio/branco com XAVC Sony (TC 19:09:14:00) e também com o `clip_C` de teste (TC 01:00:00:00, que a
  UXP lê como `Media.start` = 3603,6 s). Agora `place_clips` usa in/out desde o 1º quadro do arquivo e recusa
  `out` além da duração da mídia (com dica se o valor parecer TC absoluto). O e2e confere pela cor do quadro.
  Quem calculava in/out por timecode deve continuar subtraindo o TC inicial antes de chamar.
- **Posição do Motion é normalizada (0–1)**; a ferramenta recebe pixels e converte pelo tamanho do quadro.
- **Volume**: o parâmetro *Level* usa a escala interna do ExtendScript (0 dB = 0,17783; +15 dB de
  headroom): `valor = 10^((dB − 15)/20)`. −21 dB = 0,015849 (conferido lendo de volta).
- **`ProjectItem.type`** é numérico na 26.x (`Constants.ProjectItemType` só na 27.0). Observado: 1 = clipe ou
  sequência, 2 = bin.
- **Lista de projetos abertos**: não há "todos os projetos"; a ponte junta `ProjectUtils.getProjectViewIds()`
  + `getProjectFromViewId()` + `Project.getActiveProject()`.
- **Permissão de rede do manifest**: `ws://127.0.0.1:47653` (com porta) é recusado ("Manifest entry not
  found"); é preciso listar o host sem porta (`ws://127.0.0.1`, `ws://localhost`).
- **Hooks `hide()`/`destroy()` de painel não funcionam na 26.x** (documentado). O painel precisa estar aberto
  (pode ficar encaixado numa aba qualquer) para a ponte funcionar.
- **Mudança no `manifest.json`** exige reinstalar o `.ccx` e reabrir o painel (às vezes reiniciar o
  Premiere). Mudanças em `handlers.js` não: o servidor reenvia o arquivo.
- **Caixa de confirmação dentro do painel não aparecia** (26.5.3): mostrar um elemento escondido com
  `style.display = "block"` não chegou à tela do usuário, e o pedido expirava como "negado". A confirmação
  agora usa um diálogo modal UXP (`<dialog>.uxpShowModal`), e o painel ganhou o botão *Liberar projeto ativo*.
- **Faixas de legenda**: a UXP lista, renomeia e liga/desliga (`CaptionTrack.setMute`), mas não cria nem
  apaga faixas de legenda. Criar só pelo ExtendScript (acima); apagar, nem pelo ExtendScript.
- **Estilo de legenda** (ex.: *SUBS 9-16*): não há API (nem UXP nem ExtendScript) para aplicar um estilo de
  legenda salvo. A faixa nasce com o estilo padrão do projeto; deixe o estilo como padrão no template.
- **Lumetri Auto Tone**: o botão *Auto* não existe na API. A cadeia do Lumetri só expõe
  `SemanticAutoTone Progress` e `Auto Tone Analytics Data` (estado interno). `apply_effect` aplica o Lumetri e
  ajusta valores numéricos (Exposure, Contrast, Highlights, Shadows, Whites, Blacks, Temperature, Tint,
  Saturation, Vibrance); o "auto" precisa ser calculado fora (ex.: medir o quadro exportado com `export_frame`).
  Nomes repetidos no Lumetri (Saturation aparece 4 vezes) pegam o 1º; use `{"#índice": valor}` para os outros.
- **Warp Stabilizer**: a análise começa sozinha ao aplicar; `Sequence.isDoneAnalyzingForVideoEffects()` diz se
  terminou (`apply_effect` devolve `analyzing`). Exportar antes do fim da análise sai com o banner de análise.
- **Ler parâmetros internos derruba o Premiere** (26.5.3, 12/12): `inspect_clip` lendo `getStartValue()` de todos
  os parâmetros de um clipe com Lumetri (que tem "Blob", LUTs, dados de Auto Tone e parâmetros sem nome) fechou o
  Premiere. `inspect_clip` agora só lê o valor de parâmetros com nome "seguro" fora de Opacity/Motion/Volume/
  Graphic Parameters/Drop Shadow; os outros aparecem com `skipped: "interno"`.
- **Drop Shadow**: `Opacity` vai de 0 a 255 (127,5 = 50 %), não 0–100.
- **Remover clipes**: `TrackItemSelection.createEmptySelection()` sem argumento dá *Not Enough Parameters*; a
  seleção vazia vem por **callback** (`createEmptySelection(cb)`). `SequenceEditor.createRemoveItemsAction` pede
  4 argumentos (seleção, ripple, `Constants.MediaType`, shiftOverlapping). Não usamos `sequence.getSelection()`
  para não arrastar o que o editor tiver selecionado.
- **"The script object is no longer valid"** (26.5.3): logo depois de uma transação, objetos lidos antes
  (TrackItems, parâmetros de efeito) podem ficar inválidos, às vezes por vários segundos, principalmente depois
  de aplicar Warp Stabilizer. A ponte (1) repete o comando inteiro se o erro vier antes de qualquer transação
  aplicada; (2) relê clipes e parâmetros a cada ajuste (`apply_effect`, `move_clip`, `trim_clip`). Nunca repete
  uma ação já aplicada.
- **Remover clipes pela UXP pode quebrar até reiniciar**: depois que o Premiere foi reaberto (12/12),
  `SequenceEditor.createRemoveItemsAction` passou a dar *no longer valid* sempre, em qualquer projeto e
  sequência, inclusive com seleção vazia, enquanto `createOverwriteItemAction` do mesmo editor funcionava. Antes
  do crash funcionou. `remove_clips` tenta a UXP e, nesse erro, cai no ExtendScript (`TrackItem.remove`, script
  fixo `server/jsx/remove_clips.jsx`, só no projeto **ativo**); a resposta diz `via`. A UXP ainda resolve os
  clipes e checa a liberação antes.
- **Mover clipe**: `createMoveAction(offset)` só move no tempo, na mesma faixa (não troca de faixa). Áudio e
  vídeo não andam juntos sozinhos: a ponte acha o "vinculado" (mesma mídia, mesmo início e fim na outra mídia)
  e aplica a mesma ação.
- **Aparar**: `createSetStartAction`/`createSetEndAction` aparam de verdade (o in/out da mídia acompanha).
  `createSetInPointAction` mexe no in mas também desloca o início em meio tick; a ponte não usa.
- **Recarregar handlers de outra sessão**: `reload_panel_handlers` só funciona na instância do servidor que é
  dona da porta. Quando a dona é de outra sessão, o painel pode ser forçado a reconectar (a dona reenvia o
  `handlers.js` do disco ao reconectar): `debug_eval` com `setTimeout(() => ws.close(), 500)`.
- **Nome de sequência com quebra de linha no fim** (ex.: `..._01\n`): a busca por nome tolera espaços e
  quebras no fim; se houver ambiguidade, use o GUID.
- **Sequência vertical**: não há preset 2160x3840 da Adobe; o repositório traz um `.sqpreset` derivado do UHD 23,976.

## Projetos a partir de template (zero clique)

`create_project_from_template` copia um `.prproj` de uma pasta da allowlist (`templates.allowlist.json`, ou
`PPRO_BRIDGE_TEMPLATE_DIRS`) para um caminho que **não existe**, com `COPYFILE_EXCL`, e abre a cópia já liberada.
Recusa: template fora da allowlist (o caminho real é conferido, então link simbólico não fura), destino
existente, destino dentro da pasta de templates, cópia que já esteja aberta ou já tenha liberação. Se o Premiere
não abrir a cópia, ela é apagada. Projetos de terceiros continuam pedindo *Permitir*.

## Não dá pela API (26.5)

- **Automação de faixa / mixer** (keyframes de Output Gain do Submix, volume/pan da faixa): a UXP só expõe nome,
  mute e itens das faixas de áudio (`AudioTrack`), sem mixer nem keyframes de faixa; o ExtendScript também não
  tem acesso à automação de faixa. Deslocar essa automação continua manual (ou via keyframes de clipe).
- **`copy_clip_effects`** copia só efeitos de **vídeo**. Cor (`Color`) e ponto (`PointF`) são recriados; parâmetros
  sem valor legível (cabeçalhos de grupo, texto de MOGRT na 26.x) aparecem em `skipped_params`.

## Ainda não implementado (possível via UXP)

Transições (`VideoClipTrackItem.createAddVideoTransitionAction` + `TransitionFactory`), dividir clipe (não há
"razor"; daria para clonar com `createCloneTrackItemAction` e aparar), trocar clipe de faixa, exportação de vídeo
(`EncoderManager`), velocidade (não exposta para escrita), efeitos de áudio (`AudioFilterFactory`).

## "The script object is no longer valid" (Premiere 26.5, UXP)

Depois de uma transação, o Premiere às vezes invalida objetos (projeto, sequência, clipe, parâmetro) que o comando
ainda vai usar. A ponte relê os objetos e repete a montagem da transação (`retryStale`, `txFresh`), e repete o comando
inteiro quando nada foi aplicado. Mesmo assim, comandos de várias transações podem falhar no meio:
em 17/12 o `test/clip_fx.mjs` passou em 8 de 13 rodadas, e o `test/e2e.mjs` passou 39/39 duas vezes.
O erro fica mais frequente depois de muitos ciclos de abrir/fechar projeto; reiniciar o Premiere ajuda.

**Para quem chama:** `copy_clip_effects` com `reuse: true` (padrão) é idempotente. Se ele voltar com
`no longer valid`, chame de novo. Conferir o resultado com `inspect_clip`.
