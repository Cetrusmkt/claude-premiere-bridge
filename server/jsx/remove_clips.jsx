// ExtendScript (ES3) enviado pelo servidor ao fallback CEP para remover clipes quando a UXP falha
// (Premiere 26.5.3: SequenceEditor.createRemoveItemsAction pode ficar "no longer valid" até reiniciar).
// Só no projeto ATIVO. Os clipes vêm já resolvidos e liberados pela UXP: {track: "V3"|"A4", start, end, media}.
(function (a) {
  if (!app.project) throw new Error("nenhum projeto ativo");
  if (String(app.project.path).toLowerCase() !== String(a.project_path).toLowerCase()) {
    throw new Error("o projeto ativo (" + app.project.path + ") não é o projeto alvo (" + a.project_path + "); o ExtendScript só atua no projeto ativo");
  }
  var seqs = app.project.sequences, seq = null;
  for (var i = 0; i < seqs.numSequences; i++) if (seqs[i].sequenceID === a.sequence_guid) seq = seqs[i];
  if (!seq) for (var j = 0; j < seqs.numSequences; j++) if (seqs[j].name === a.sequence) seq = seqs[j];
  if (!seq) throw new Error("sequência não encontrada no ExtendScript: " + a.sequence);
  // acha todos antes de remover
  var found = [], missing = [];
  for (var k = 0; k < a.clips.length; k++) {
    var c = a.clips[k];
    var isAudio = String(c.track).charAt(0) === "A";
    var idx = Number(String(c.track).substring(1)) - 1;
    var tr = isAudio ? seq.audioTracks[idx] : seq.videoTracks[idx];
    var hit = null;
    if (tr) {
      for (var m = 0; m < tr.clips.numItems; m++) {
        var x = tr.clips[m];
        if (Math.abs(x.start.seconds - c.start) < 0.003 && Math.abs(x.end.seconds - c.end) < 0.003) { hit = x; break; }
      }
    }
    if (hit) found.push(hit); else missing.push(c.track + "@" + c.start);
  }
  if (missing.length) throw new Error("clipes não encontrados no ExtendScript: " + missing.join(", "));
  for (var n = 0; n < found.length; n++) found[n].remove(!!a.ripple, true);
  return { removed: found.length };
})(__ARGS__);
