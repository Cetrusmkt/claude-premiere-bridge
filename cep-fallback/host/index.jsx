// ExtendScript (ES3) do fallback da ponte Claude <-> Premiere.
// Só cobre o que a UXP da versão instalada não faz. Atua apenas no projeto ATIVO (app.project) e
// confere o caminho do projeto antes de escrever (a trava de escrita principal fica no painel UXP/servidor).

function cb_str(s) {
  s = String(s);
  var out = '"';
  for (var i = 0; i < s.length; i++) {
    var c = s.charAt(i), code = s.charCodeAt(i);
    if (c === '"') out += '\\"';
    else if (c === "\\") out += "\\\\";
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (c === "\t") out += "\\t";
    else if (code < 32 || code > 126) {
      var h = code.toString(16);
      while (h.length < 4) h = "0" + h;
      out += "\\u" + h;
    } else out += c;
  }
  return out + '"';
}

function cb_json(v) {
  if (v === null || v === undefined) return "null";
  var t = typeof v;
  if (t === "number") return isFinite(v) ? String(v) : "null";
  if (t === "boolean") return v ? "true" : "false";
  if (t === "string") return cb_str(v);
  if (v instanceof Array) {
    var a = [];
    for (var i = 0; i < v.length; i++) a.push(cb_json(v[i]));
    return "[" + a.join(",") + "]";
  }
  var parts = [];
  for (var k in v) if (v.hasOwnProperty(k)) parts.push(cb_str(k) + ":" + cb_json(v[k]));
  return "{" + parts.join(",") + "}";
}

function cb_parse(s) {
  // Só recebe JSON gerado pelo próprio painel (JSON.stringify) a partir do servidor local.
  return eval("(" + s + ")");
}

function cb_findSequence(ref) {
  var seqs = app.project.sequences;
  if (!ref) return app.project.activeSequence;
  for (var i = 0; i < seqs.numSequences; i++) {
    var s = seqs[i];
    if (s.name === ref || s.sequenceID === ref) return s;
  }
  return null;
}

function cb_pickClip(seq, a) {
  var tr = seq.videoTracks[a.track - 1];
  if (!tr) throw new Error("faixa V" + a.track + " não existe");
  var clips = tr.clips;
  if (a.at_time !== undefined && a.at_time !== null) {
    for (var i = 0; i < clips.numItems; i++) {
      var c = clips[i];
      if (a.at_time >= c.start.seconds - 0.000001 && a.at_time < c.end.seconds) return c;
    }
    throw new Error("nenhum clipe em " + a.at_time + "s na V" + a.track);
  }
  var idx = a.clip_index || 0;
  if (idx >= clips.numItems) throw new Error("clip_index " + idx + " não existe (faixa tem " + clips.numItems + ")");
  return clips[idx];
}

function cb_checkProject(a) {
  if (!app.project) throw new Error("nenhum projeto ativo");
  if (a.project_path && String(app.project.path).toLowerCase() !== String(a.project_path).toLowerCase()) {
    throw new Error("o projeto ativo (" + app.project.path + ") não é o projeto alvo (" + a.project_path + "); o ExtendScript só atua no projeto ativo");
  }
}

var CB_CMDS = {
  version: function () {
    return { version: app.version, project: app.project ? app.project.path : null };
  },

  mogrt_set_text: function (a) {
    cb_checkProject(a);
    var seq = cb_findSequence(a.sequence);
    if (!seq) throw new Error("sequência não encontrada: " + a.sequence);
    var clip = cb_pickClip(seq, a);
    var mgt = clip.getMGTComponent();
    if (!mgt) throw new Error("o clipe '" + clip.name + "' não tem Graphic Parameters (MOGRT do After Effects)");
    var results = [];
    for (var name in a.texts) {
      if (!a.texts.hasOwnProperty(name)) continue;
      var text = a.texts[name];
      var p = mgt.properties.getParamForDisplayName(name);
      if (!p) {
        results.push({ name: name, ok: false, error: "parâmetro não encontrado" });
        continue;
      }
      var cur = p.getValue();
      var next = text;
      if (typeof cur === "string" && cur.charAt(0) === "{") {
        var obj = cb_parse(cur);
        if (obj.hasOwnProperty("textEditValue")) {
          obj.textEditValue = text;
          next = cb_json(obj);
        }
      }
      p.setValue(next, true);
      var now = p.getValue();
      var nowText = now;
      if (typeof now === "string" && now.charAt(0) === "{") {
        try { nowText = cb_parse(now).textEditValue; } catch (e) {}
      }
      results.push({ name: name, ok: nowText === text, now: nowText });
    }
    return { clip: clip.name, results: results };
  },

  debug_eval: function (a) {
    return eval(a.code);
  },
};

function cb_dispatch(cmd, argsJson) {
  try {
    var fn = CB_CMDS[cmd];
    if (!fn) throw new Error("comando ExtendScript desconhecido: " + cmd);
    var r = fn(cb_parse(argsJson));
    return cb_json({ ok: true, result: r === undefined ? null : r });
  } catch (e) {
    return cb_json({ ok: false, error: String(e && e.message ? e.message : e) + (e && e.line ? " (linha " + e.line + ")" : "") });
  }
}
