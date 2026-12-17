// ExtendScript (ES3) enviado pelo servidor ao fallback CEP para criar faixa de legenda a partir de um .srt.
// A UXP 26.5 não cria faixas de legenda (as ações aceitam o item .srt e não fazem nada); o ExtendScript sim,
// mas só no projeto ATIVO. Este arquivo é fixo no repositório: o servidor só troca __ARGS__ por JSON.
// Retorna um objeto (o fallback CEP serializa).
(function (a) {
  if (!app.project) throw new Error("nenhum projeto ativo");
  if (String(app.project.path).toLowerCase() !== String(a.project_path).toLowerCase()) {
    throw new Error("o projeto ativo (" + app.project.path + ") não é o projeto alvo (" + a.project_path + "); o ExtendScript só atua no projeto ativo");
  }
  var seqs = app.project.sequences;
  var seq = null;
  for (var i = 0; i < seqs.numSequences; i++) {
    if (seqs[i].sequenceID === a.sequence_guid) seq = seqs[i];
  }
  if (!seq) {
    for (var j = 0; j < seqs.numSequences; j++) {
      if (seqs[j].name === a.sequence) seq = seqs[j];
    }
  }
  if (!seq) throw new Error("sequência não encontrada no ExtendScript: " + a.sequence);

  var target = String(a.srt_path).toLowerCase();
  var item = null;
  function scan(bin) {
    for (var k = 0; k < bin.children.numItems && !item; k++) {
      var c = bin.children[k];
      if (c.type === ProjectItemType.BIN) scan(c);
      else {
        var mp = "";
        try { mp = String(c.getMediaPath()); } catch (e) {}
        if (mp.toLowerCase() === target) item = c;
      }
    }
  }
  scan(app.project.rootItem);
  if (!item) throw new Error("o .srt não está no projeto (importe antes): " + a.srt_path);

  var format = Sequence.CAPTION_FORMAT_SUBTITLE;
  if (a.format && a.format !== "subtitle") {
    format = Sequence[a.format];
    if (format === undefined) throw new Error("formato de legenda desconhecido: " + a.format + " (use subtitle ou uma constante Sequence.CAPTION_FORMAT_*)");
  }
  var ret = seq.createCaptionTrack(item, Number(a.start_at || 0), format);
  return { ok: ret === true || String(ret) === "true", sequence: seq.name, item: item.name };
})(__ARGS__);
