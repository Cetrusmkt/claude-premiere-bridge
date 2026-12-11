# Limitações da API UXP do Premiere encontradas (26.5.3)

Fonte: documentação oficial `developer.adobe.com/premiere-pro/uxp` (repositório `AdobeDocs/uxp-premiere-pro`,
changelog até a 27.0) e testes reais no Premiere 26.5.3 desta máquina (2026-12-08).

## Ficou em ExtendScript (extensão CEP)

| Recurso | Por quê | Como |
| --- | --- | --- |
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
- **Timecode da mídia**: os in/out do `ClipProjectItem` são em tempo de mídia absoluto. A ponte soma
  `Media.getStart()`. Com TC 01:00:00:00 a 23,976 o início é 3603,6 s (86400 quadros × 1001/24000).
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
  apaga faixas de legenda (o ExtendScript também não).
- **Nome de sequência com quebra de linha no fim** (ex.: `..._01\n`): a busca por nome tolera espaços e
  quebras no fim; se houver ambiguidade, use o GUID.
- **Sequência vertical**: não há preset 2160x3840 da Adobe; o repositório traz um `.sqpreset` derivado do UHD 23,976.

## Não implementado no MVP (possível via UXP, documentado)

Transições (`VideoClipTrackItem.createAddVideoTransitionAction` + `TransitionFactory`), efeitos
(`VideoFilterFactory`), legendas (`CaptionTrack`, `Transcript`), exportação de vídeo (`EncoderManager`),
mover/remover clipes (`createMoveAction`, `createRemoveItemsAction`), velocidade (não exposta para escrita).
