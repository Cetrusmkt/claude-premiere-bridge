// Handlers dos comandos da ponte (rodam dentro do painel UXP no Premiere).
// Este arquivo é embutido no plugin E reenviado pelo servidor ao conectar (hot reload).
// Formato: module.exports = (ctx) => ({ comando: { run: async (args) => resultado } })
//
// Convenções:
// - Tempos de entrada em segundos; convertidos para ticks alinhados ao quadro da sequência.
// - Faixas numeradas como no Premiere (V1 = 1); a API UXP usa índice 0.
// - Toda escrita chama requireWrite(project, descrição) antes de mexer no projeto (diálogo modal de confirmação).

module.exports = function createHandlers(ctx) {
  const { ppro, uxp } = ctx;
  const TPS = 254016000000; // ticks por segundo no Premiere

  // ---------------- utilidades ----------------
  const tt = (sec) => ppro.TickTime.createWithSeconds(Number(sec));
  const ticksToSec = (t) => (t ? Number(t.ticksNumber !== undefined ? t.ticksNumber : t.ticks) / TPS : null);
  const round3 = (x) => (x === null || x === undefined ? x : Math.round(x * 1000) / 1000);
  const gstr = (g) => (g && g.toString ? g.toString() : String(g));

  async function frameTicks(seq) {
    try {
      const tb = await seq.getTimebase();
      const n = Number(tb);
      if (n > 0) return n;
    } catch (e) {}
    return Math.round(TPS / 23.976);
  }
  /** segundos -> TickTime alinhado ao quadro da sequência */
  function ttf(sec, tpf) {
    const frames = Math.round((Number(sec) * TPS) / tpf);
    return ppro.TickTime.createWithTicks(String(frames * tpf));
  }

  /** Executa ações numa transação desfazível. build() roda dentro do lockedAccess e devolve Action[]. */
  function tx(project, undo, build) {
    let ok = false;
    let err = null;
    project.lockedAccess(() => {
      try {
        const actions = [].concat(build() || []).filter(Boolean);
        ok = project.executeTransaction((compound) => {
          for (const a of actions) compound.addAction(a);
        }, `Claude: ${undo}`);
      } catch (e) {
        err = e;
      }
    });
    if (err) throw err;
    if (!ok) throw new Error(`a transação '${undo}' não foi aplicada pelo Premiere`);
    return ok;
  }

  async function openProjects() {
    const out = [];
    const seen = new Set();
    const push = (p) => {
      if (!p) return;
      const key = p.path || gstr(p.guid);
      if (seen.has(key)) return;
      seen.add(key);
      out.push(p);
    };
    try {
      const ids = await ppro.ProjectUtils.getProjectViewIds();
      for (const id of ids || []) {
        try { push(await ppro.ProjectUtils.getProjectFromViewId(id)); } catch (e) {}
      }
    } catch (e) {}
    try { push(await ppro.Project.getActiveProject()); } catch (e) {}
    return out;
  }

  async function getProject(projectPath) {
    if (projectPath) {
      const all = await openProjects();
      const p = all.find((x) => String(x.path).toLowerCase() === String(projectPath).toLowerCase());
      if (!p) throw new Error(`projeto não está aberto no Premiere: ${projectPath}`);
      return p;
    }
    const p = await ppro.Project.getActiveProject();
    if (!p) throw new Error("nenhum projeto ativo no Premiere");
    return p;
  }

  async function getSequence(project, ref) {
    if (!ref) {
      const s = await project.getActiveSequence();
      if (!s) throw new Error("o projeto não tem sequência ativa; informe 'sequence'");
      return s;
    }
    const seqs = await project.getSequences();
    let s = seqs.find((x) => x.name === ref || gstr(x.guid) === ref);
    if (!s) {
      // tolera espaços/quebras de linha no fim do nome (ex.: "..._01\n")
      const trimmed = seqs.filter((x) => String(x.name).trim() === String(ref).trim());
      if (trimmed.length > 1) throw new Error(`mais de uma sequência chamada "${String(ref).trim()}"; use o GUID`);
      s = trimmed[0];
    }
    if (!s) throw new Error(`sequência não encontrada: ${ref} (existem: ${seqs.map((x) => x.name).join(", ")})`);
    return s;
  }

  // Tipo de um ProjectItem: "bin" | "clip" (inclui sequências) | "other"
  function isBin(item) {
    try {
      const f = ppro.FolderItem.cast(item);
      return !!(f && typeof f.getItems === "function" && kindHint(item) !== "clip");
    } catch (e) {
      return false;
    }
  }
  // Na 26.x ProjectItem.type é numérico; as constantes nomeadas (ProjectItemType) só existem na 27.0.
  function kindHint(item) {
    const C = ppro.Constants && ppro.Constants.ProjectItemType;
    const t = item.type;
    if (C) {
      if (t === C.BIN || t === C.ROOT) return "bin";
      if (t === C.CLIP || t === C.COMPOUND || t === C.FILE) return "clip";
    }
    // Valores observados na 26.5.3: 1 = clip/sequência, 2 = bin. (3 = root e 4 = file são suposição.)
    if (t === 2 || t === 3) return "bin";
    if (t === 1 || t === 4) return "clip";
    return null;
  }
  function binLike(item) {
    const k = kindHint(item);
    if (k) return k === "bin";
    return isBin(item);
  }

  async function walk(folder, prefix, recursive, out) {
    const items = await folder.getItems();
    for (const it of items) {
      const binPath = prefix ? `${prefix}/${it.name}` : it.name;
      if (binLike(it)) {
        out.push({ kind: "bin", name: it.name, path: binPath, item: it });
        if (recursive) await walk(ppro.FolderItem.cast(it), binPath, recursive, out);
      } else {
        out.push({ kind: "clip", name: it.name, path: binPath, bin: prefix || "", item: it });
      }
    }
    return out;
  }

  async function findBin(project, binPath, create) {
    let folder = await project.getRootItem();
    if (!binPath) return folder;
    for (const part of binPath.split("/").filter(Boolean)) {
      let items = await folder.getItems();
      let found = items.find((i) => i.name === part && binLike(i));
      if (!found) {
        if (!create) throw new Error(`bin não encontrado: ${binPath}`);
        const parent = folder;
        tx(project, `criar bin ${part}`, () => parent.createBinAction(part, false));
        items = await folder.getItems();
        found = items.find((i) => i.name === part && binLike(i));
        if (!found) throw new Error(`não consegui criar o bin ${part}`);
      }
      folder = ppro.FolderItem.cast(found);
    }
    return folder;
  }

  async function findItem(project, ref) {
    const all = await walk(await project.getRootItem(), "", true, []);
    const clips = all.filter((x) => x.kind === "clip");
    let hit = clips.find((x) => x.item.getId && x.item.getId() === ref);
    if (!hit && ref.startsWith("/")) {
      for (const x of clips) {
        try {
          const c = ppro.ClipProjectItem.cast(x.item);
          const mp = await c.getMediaFilePath();
          if (mp && mp.toLowerCase() === ref.toLowerCase()) { hit = x; break; }
        } catch (e) {}
      }
    }
    if (!hit) hit = clips.find((x) => x.name === ref) || clips.find((x) => x.path === ref);
    if (!hit) {
      const base = ref.split("/").pop();
      hit = clips.find((x) => x.name === base);
    }
    if (!hit) throw new Error(`item não encontrado no projeto: ${ref}`);
    return hit.item;
  }

  async function trackItems(seq, kind, track) {
    const tr = kind === "audio" ? await seq.getAudioTrack(track - 1) : await seq.getVideoTrack(track - 1);
    if (!tr) throw new Error(`faixa ${kind === "audio" ? "A" : "V"}${track} não existe`);
    const items = await tr.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    const rows = [];
    for (const it of items) rows.push({ it, start: ticksToSec(await it.getStartTime()) });
    rows.sort((a, b) => a.start - b.start);
    return rows.map((r) => r.it);
  }

  async function pickClip(seq, kind, a) {
    const items = await trackItems(seq, kind, a.track);
    if (!items.length) throw new Error(`faixa ${kind === "audio" ? "A" : "V"}${a.track} está vazia`);
    if (a.at_time !== undefined && a.at_time !== null) {
      for (const it of items) {
        const s = ticksToSec(await it.getStartTime());
        const e = ticksToSec(await it.getEndTime());
        if (a.at_time >= s - 1e-6 && a.at_time < e) return it;
      }
      throw new Error(`nenhum clipe em ${a.at_time}s na faixa ${a.track}`);
    }
    const i = a.clip_index || 0;
    if (!items[i]) throw new Error(`clip_index ${i} não existe (faixa tem ${items.length})`);
    return items[i];
  }

  async function describeClip(it) {
    const out = {
      name: await it.getName(),
      start: round3(ticksToSec(await it.getStartTime())),
      end: round3(ticksToSec(await it.getEndTime())),
      in: round3(ticksToSec(await it.getInPoint())),
      out: round3(ticksToSec(await it.getOutPoint())),
    };
    try {
      const pi = await it.getProjectItem();
      const c = ppro.ClipProjectItem.cast(pi);
      out.media = await c.getMediaFilePath();
    } catch (e) {}
    return out;
  }

  async function paramValue(param) {
    try {
      const kf = await param.getStartValue();
      if (kf && kf.value !== undefined) {
        const v = kf.value;
        return v && v.value !== undefined ? v.value : v;
      }
      return kf;
    } catch (e) {
      return `?(${e.message || e})`;
    }
  }

  async function components(chain) {
    const list = [];
    const n = chain.getComponentCount();
    for (let i = 0; i < n; i++) {
      const comp = chain.getComponentAtIndex(i);
      const params = [];
      const pc = comp.getParamCount();
      for (let j = 0; j < pc; j++) {
        const p = comp.getParam(j);
        params.push({ index: j, name: p.displayName, param: p });
      }
      list.push({ index: i, matchName: await comp.getMatchName(), displayName: await comp.getDisplayName(), comp, params });
    }
    return list;
  }

  function findParam(comps, compMatch, names) {
    for (const c of comps) {
      if (!compMatch(c)) continue;
      for (const p of c.params) if (names.includes(p.name)) return p.param;
    }
    return null;
  }

  async function seqInfoBasic(seq) {
    const r = { name: seq.name, guid: gstr(seq.guid) };
    try {
      const f = await seq.getFrameSize();
      r.width = f.width;
      r.height = f.height;
    } catch (e) {}
    try {
      const tpf = await frameTicks(seq);
      r.fps = Math.round((TPS / tpf) * 1000) / 1000;
    } catch (e) {}
    try { r.duration = round3(ticksToSec(await seq.getEndTime())); } catch (e) {}
    return r;
  }

  // dB <-> valor interno do parâmetro Level (mesma escala do ExtendScript: 0 dB = 0.17783, +15 dB de headroom)
  const dbToLevel = (db) => Math.pow(10, (Number(db) - 15) / 20);
  const levelToDb = (v) => 20 * Math.log10(Number(v)) + 15;

  // ---------------- permissões (confirmação do usuário) ----------------
  // A caixa de confirmação dentro do painel (main.js askUser) não aparecia para o usuário no Premiere 26.5
  // (o painel não redesenhava). Agora: (1) um diálogo modal UXP (uxpShowModal), que aparece por cima do
  // Premiere mesmo com o painel escondido; (2) o botão "Liberar projeto ativo" no painel, para o usuário
  // liberar a escrita sem depender de pedido. Sem resposta em CONFIRM_MS, o pedido falha sem travar a fila.
  const CONFIRM_MS = 90000; // abaixo do timeout do hub (120 s)

  async function confirmDialog(title, message) {
    let dlg;
    try {
      dlg = document.createElement("dialog");
      const form = document.createElement("form");
      form.setAttribute("method", "dialog");
      form.style.width = "460px";
      const h = document.createElement("h2");
      h.textContent = title;
      const p = document.createElement("p");
      p.textContent = message;
      p.style.whiteSpace = "pre-wrap";
      const foot = document.createElement("footer");
      foot.style.display = "flex";
      foot.style.justifyContent = "flex-end";
      const deny = document.createElement("button");
      deny.textContent = "Negar";
      deny.setAttribute("uxp-variant", "secondary");
      const allow = document.createElement("button");
      allow.textContent = "Permitir";
      allow.setAttribute("uxp-variant", "cta");
      foot.appendChild(deny);
      foot.appendChild(allow);
      form.appendChild(h);
      form.appendChild(p);
      form.appendChild(foot);
      dlg.appendChild(form);
      document.body.appendChild(dlg);
      deny.addEventListener("click", (e) => { e.preventDefault(); dlg.close("deny"); });
      allow.addEventListener("click", (e) => { e.preventDefault(); dlg.close("allow"); });
      const timer = setTimeout(() => { try { dlg.close("timeout"); } catch (e) {} }, CONFIRM_MS);
      ctx.log(`pedindo confirmação (diálogo): ${message.split("\n")[0]}`, "err");
      let r;
      try {
        r = await dlg.uxpShowModal({ title: "Claude Bridge", resize: "none", size: { width: 500, height: 280 } });
      } finally {
        clearTimeout(timer);
        try { dlg.remove(); } catch (e) {}
      }
      return r === "allow" ? "allow" : r === "timeout" ? "timeout" : "deny";
    } catch (e) {
      // Sem diálogo modal: cai na caixa do painel, com o mesmo limite de tempo.
      try { if (dlg) dlg.remove(); } catch (e2) {}
      ctx.log(`diálogo modal indisponível (${e}); usando a caixa do painel`, "err");
      const ok = await ctx.askUser(`${title}\n\n${message}`, CONFIRM_MS);
      return ok ? "allow" : "timeout";
    }
  }

  const HOW_TO_GRANT = "o usuário pode liberar pelo painel Claude Bridge (botão 'Liberar projeto ativo', com o projeto ativo) e você tenta de novo";

  async function requireWrite(project, action) {
    const path = project && project.path;
    if (!path) throw new Error("não consegui identificar o caminho do projeto alvo");
    if (ctx.isGranted(path)) return true;
    const r = await confirmDialog(
      "O Claude quer ALTERAR um projeto",
      `${path}\n\nAção: ${action}\n\nPermitir alterações neste projeto (até revogar no painel)?`
    );
    if (r === "allow") {
      ctx.grant(path, "confirmado no diálogo");
      return true;
    }
    if (r === "timeout") throw new Error(`sem resposta do usuário em ${CONFIRM_MS / 1000} s para liberar a escrita em ${path}; ${HOW_TO_GRANT}`);
    throw new Error(`usuário negou a escrita em ${path}`);
  }

  // Botão "Liberar projeto ativo" no painel (injetado aqui para valer também no hot reload, sem reinstalar).
  function installPanelUI() {
    try {
      const grantsEl = document.getElementById("grants");
      if (!grantsEl) return;
      const old = document.getElementById("cbGrantActive");
      if (old) old.remove();
      const btn = document.createElement("button");
      btn.id = "cbGrantActive";
      btn.textContent = "Liberar projeto ativo";
      btn.style.marginTop = "6px";
      btn.addEventListener("click", async () => {
        try {
          const p = await ppro.Project.getActiveProject();
          if (!p || !p.path) { ctx.log("nenhum projeto ativo para liberar", "err"); return; }
          if (ctx.isGranted(p.path)) { ctx.log(`já liberado: ${p.path}`); return; }
          ctx.grant(p.path, "liberado no painel (projeto ativo)");
        } catch (e) {
          ctx.log(`falha ao liberar o projeto ativo: ${e}`, "err");
        }
      });
      grantsEl.parentNode.appendChild(btn);
    } catch (e) {
      ctx.log(`não consegui montar o botão 'Liberar projeto ativo': ${e}`, "err");
    }
  }
  const BRIDGE_SEQ_KEY = "claudeBridge.sequences.v1";
  const bridgeSeqs = () => { try { return JSON.parse(localStorage.getItem(BRIDGE_SEQ_KEY) || "[]"); } catch (e) { return []; } };
  const isBridgeSequence = (guid) => bridgeSeqs().includes(guid);
  function rememberBridgeSequence(guid) {
    const l = bridgeSeqs(); if (!l.includes(guid)) l.push(guid);
    try { localStorage.setItem(BRIDGE_SEQ_KEY, JSON.stringify(l.slice(-500))); } catch (e) {}
  }
  function forgetBridgeSequence(guid) {
    try { localStorage.setItem(BRIDGE_SEQ_KEY, JSON.stringify(bridgeSeqs().filter((g) => g !== guid))); } catch (e) {}
  }

  installPanelUI();

  // ---------------- comandos ----------------
  return {
    ping: {
      run: async () => ({ pong: true, host: uxp.host && uxp.host.version, time: new Date().toISOString() }),
    },

    list_projects: {
      run: async () => {
        const active = await ppro.Project.getActiveProject();
        const all = await openProjects();
        return all.map((p) => ({
          name: p.name,
          path: p.path,
          active: !!active && p.path === active.path,
          write_granted: ctx.isGranted(p.path),
        }));
      },
    },

    get_project_info: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seqs = await p.getSequences();
        const active = await p.getActiveSequence();
        const sequences = [];
        for (const s of seqs) sequences.push(await seqInfoBasic(s));
        return {
          name: p.name,
          path: p.path,
          write_granted: ctx.isGranted(p.path),
          active_sequence: active ? active.name : null,
          sequences,
          premiere: uxp.host && uxp.host.version,
        };
      },
    },

    create_project: {
      run: async (a) => {
        const p = await ppro.Project.createProject(a.path);
        if (!p) throw new Error("createProject não devolveu projeto");
        ctx.grant(p.path || a.path, "criado pela ponte");
        return { name: p.name, path: p.path, write_granted: true };
      },
    },

    open_project: {
      run: async (a) => {
        const already = (await openProjects()).find((x) => String(x.path).toLowerCase() === a.path.toLowerCase());
        if (already) return { name: already.name, path: already.path, already_open: true, write_granted: ctx.isGranted(already.path) };
        if (!ctx.isGranted(a.path)) {
          const r = await confirmDialog("O Claude quer ABRIR um projeto", `${a.path}\n\nPermitir? (abrir não libera escrita)`);
          if (r === "timeout") throw new Error(`sem resposta do usuário em ${CONFIRM_MS / 1000} s para abrir ${a.path}; peça ao usuário para abrir o projeto no Premiere ou tente de novo`);
          if (r !== "allow") throw new Error("usuário negou abrir o projeto");
        }
        let opts;
        try {
          opts = new ppro.OpenProjectOptions();
          opts.setShowWarningDialog(false);
          opts.setShowConvertProjectDialog(false);
          opts.setAddToMRUList(true);
        } catch (e) { opts = undefined; }
        const p = await ppro.Project.open(a.path, opts);
        return { name: p && p.name, path: p && p.path, write_granted: ctx.isGranted(a.path) };
      },
    },

    close_project: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        const g = ctx.grants().find((x) => x.path.toLowerCase() === p.path.toLowerCase());
        if (!g || g.why !== "criado pela ponte") throw new Error("só fecho projetos criados pela ponte (create_project)");
        if (a.save !== false) await p.save();
        let opts;
        try {
          opts = new ppro.CloseProjectOptions();
          opts.setPromptIfDirty(false);
          opts.setShowCancelButton(false);
        } catch (e) { opts = undefined; }
        const ok = await p.close(opts);
        return { closed: ok, path: a.project_path };
      },
    },

    list_items: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        const start = a.bin ? await findBin(p, a.bin, false) : await p.getRootItem();
        const all = await walk(start, a.bin || "", a.recursive !== false, []);
        const out = [];
        for (const x of all) {
          const row = { kind: x.kind, name: x.name, path: x.path };
          if (x.kind === "clip") {
            try { row.id = x.item.getId(); } catch (e) {}
            try {
              const c = ppro.ClipProjectItem.cast(x.item);
              if (await c.isSequence()) row.kind = "sequence";
              else row.media = await c.getMediaFilePath();
            } catch (e) {}
          }
          out.push(row);
        }
        return { project: p.path, count: out.length, items: out };
      },
    },

    import_media: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        await requireWrite(p, "importar mídia");
        const results = [];
        for (const g of a.groups || []) {
          const bin = await findBin(p, g.bin, true);
          const ok = await p.importFiles(g.files, true, bin, false);
          results.push({ bin: g.bin || "(raiz)", files: g.files.length, ok });
        }
        return { project: p.path, groups: results };
      },
    },

    create_sequence: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        await requireWrite(p, `criar sequência ${a.name}`);
        const seq = await p.createSequenceWithPresetPath(a.name, a.preset_path);
        if (!seq) throw new Error("createSequenceWithPresetPath não devolveu sequência");
        if (a.bin) {
          const bin = await findBin(p, a.bin, true);
          const seqItem = await seq.getProjectItem();
          const root = await p.getRootItem();
          tx(p, `mover ${a.name} para ${a.bin}`, () => root.createMoveItemAction(seqItem, bin));
        }
        if (a.make_active !== false) {
          try { await p.openSequence(seq); } catch (e) {}
          await p.setActiveSequence(seq);
        }
        return await seqInfoBasic(seq);
      },
    },

    set_active_sequence: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        try { await p.openSequence(seq); } catch (e) {}
        const ok = await p.setActiveSequence(seq);
        return { ok, sequence: seq.name };
      },
    },

    duplicate_sequence: {
      // Clona a sequência (UXP Sequence.createCloneAction): mantém clipes, efeitos, efeitos de faixa,
      // mixagem/submix e faixas de legenda. Opcionalmente renomeia a cópia.
      run: async (a) => {
        const p = await getProject(a.project_path);
        const src = await getSequence(p, a.sequence);
        await requireWrite(p, `duplicar a sequência ${src.name.trim()}`);
        const before = new Set((await p.getSequences()).map((s) => gstr(s.guid)));
        tx(p, `duplicar sequência ${src.name.trim()}`, () => [src.createCloneAction()]);
        let created = [];
        for (let i = 0; i < 20 && !created.length; i++) {
          created = (await p.getSequences()).filter((s) => !before.has(gstr(s.guid)));
          if (!created.length) await new Promise((r) => setTimeout(r, 250));
        }
        if (created.length !== 1) throw new Error(`clone aplicado, mas não identifiquei a cópia (${created.length} sequências novas)`);
        const copy = created[0];
        if (a.new_name) {
          const item = await copy.getProjectItem();
          tx(p, `renomear sequência para ${a.new_name}`, () => [item.createSetNameAction(a.new_name)]);
        }
        rememberBridgeSequence(gstr(copy.guid));
        return { source: src.name, source_guid: gstr(src.guid), name: copy.name, guid: gstr(copy.guid) };
      },
    },

    rename_sequence: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        if (!a.new_name) throw new Error("informe new_name");
        await requireWrite(p, `renomear a sequência ${seq.name.trim()} para ${a.new_name}`);
        const old = seq.name;
        const item = await seq.getProjectItem();
        tx(p, `renomear sequência para ${a.new_name}`, () => [item.createSetNameAction(a.new_name)]);
        return { old_name: old, name: (await getSequence(p, gstr(seq.guid))).name, guid: gstr(seq.guid) };
      },
    },

    delete_sequence: {
      // Apagar só sem pergunta se a sequência foi criada pela ponte (duplicate_sequence); senão pede confirmação.
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        await requireWrite(p, `apagar a sequência ${seq.name.trim()}`);
        const guid = gstr(seq.guid);
        if (!isBridgeSequence(guid)) {
          const r = await confirmDialog("O Claude quer APAGAR uma sequência", `${seq.name.trim()}\nem ${p.path}\n\nEsta sequência não foi criada pela ponte. Apagar?`);
          if (r !== "allow") throw new Error(r === "timeout" ? "sem resposta do usuário para apagar a sequência" : "usuário negou apagar a sequência");
        }
        const name = seq.name;
        const ok = await p.deleteSequence(seq);
        const still = (await p.getSequences()).some((s) => gstr(s.guid) === guid);
        if (still) throw new Error(`o Premiere não apagou a sequência ${name.trim()} (retorno: ${ok})`);
        forgetBridgeSequence(guid);
        return { deleted: true, name, guid };
      },
    },

    list_caption_tracks: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        const n = await seq.getCaptionTrackCount();
        const out = [];
        for (let i = 0; i < n; i++) {
          const t = await seq.getCaptionTrack(i);
          let items = null;
          try { items = (await t.getTrackItems(1, false)).length; } catch (e) {}
          out.push({ index: i + 1, name: t.name, enabled: !(await t.isMuted()), items });
        }
        return { sequence: seq.name, caption_tracks: out };
      },
    },

    set_caption_track_enabled: {
      // Liga/desliga uma faixa de legenda (equivale ao olho/"mute" da faixa). A API não apaga faixas de legenda.
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        const n = await seq.getCaptionTrackCount();
        const idx = Number(a.track || 1);
        if (!(idx >= 1 && idx <= n)) throw new Error(`faixa de legenda ${idx} não existe (a sequência tem ${n})`);
        await requireWrite(p, `${a.enabled ? "ligar" : "desligar"} a faixa de legenda ${idx} em ${seq.name.trim()}`);
        const t = await seq.getCaptionTrack(idx - 1);
        await t.setMute(!a.enabled);
        return { sequence: seq.name, track: idx, name: t.name, enabled: !(await t.isMuted()) };
      },
    },

    get_sequence_info: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        const info = await seqInfoBasic(seq);
        info.video_tracks = [];
        info.audio_tracks = [];
        const vc = await seq.getVideoTrackCount();
        const ac = await seq.getAudioTrackCount();
        for (let i = 1; i <= vc; i++) {
          const clips = [];
          for (const it of await trackItems(seq, "video", i)) clips.push(await describeClip(it));
          info.video_tracks.push({ track: `V${i}`, clips });
        }
        for (let i = 1; i <= ac; i++) {
          const clips = [];
          for (const it of await trackItems(seq, "audio", i)) clips.push(await describeClip(it));
          info.audio_tracks.push({ track: `A${i}`, clips });
        }
        return info;
      },
    },

    place_clips: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        await requireWrite(p, `montar ${a.clips.length} clipe(s) na timeline`);
        const seq = await getSequence(p, a.sequence);
        const tpf = await frameTicks(seq);
        const editor = ppro.SequenceEditor.getEditor(seq);
        let cursorTicks = Math.round((Number(a.start_at || 0) * TPS) / tpf) * tpf;
        const placed = [];
        for (const c of a.clips) {
          const item = await findItem(p, c.item);
          const clip = ppro.ClipProjectItem.cast(item);
          // in/out relativos ao início da mídia (somamos o timecode inicial do arquivo, se houver)
          let mediaStart = 0;
          try {
            const media = await clip.getMedia();
            const st = media.getStart ? media.getStart() : await media.start;
            mediaStart = ticksToSec(st) || 0;
          } catch (e) {}
          const inT = ttf(mediaStart + c.in, tpf);
          const outT = ttf(mediaStart + c.out, tpf);
          const durTicks = Number(outT.ticksNumber) - Number(inT.ticksNumber);
          if (durTicks <= 0) throw new Error(`out <= in para ${c.item}`);
          const startTicks = c.start !== undefined && c.start !== null ? Math.round((c.start * TPS) / tpf) * tpf : cursorTicks;
          const at = ppro.TickTime.createWithTicks(String(startTicks));
          const vIdx = (c.video_track || a.video_track || 1) - 1;
          const aIdx = (c.audio_track || a.audio_track || 1) - 1;
          tx(p, `in/out ${item.name}`, () => clip.createSetInOutPointsAction(inT, outT));
          tx(p, `overwrite ${item.name}`, () => editor.createOverwriteItemAction(item, at, vIdx, aIdx));
          try { tx(p, `limpar in/out ${item.name}`, () => clip.createClearInOutPointsAction()); } catch (e) {}
          cursorTicks = startTicks + durTicks;
          placed.push({
            item: item.name,
            timeline_start: round3(startTicks / TPS),
            timeline_end: round3((startTicks + durTicks) / TPS),
            media_in: c.in,
            media_out: c.out,
            V: vIdx + 1,
            A: aIdx + 1,
          });
        }
        return { sequence: seq.name, placed, end: round3(cursorTicks / TPS) };
      },
    },

    inspect_clip: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        const it = await pickClip(seq, a.kind || "video", a);
        const chain = await it.getComponentChain();
        let comps;
        p.lockedAccess(() => {});
        comps = await components(chain);
        const out = [];
        for (const c of comps) {
          const params = [];
          for (const pr of c.params) {
            let tv = null;
            try { tv = pr.param.isTimeVarying(); } catch (e) {}
            params.push({ index: pr.index, name: pr.name, value: await paramValue(pr.param), time_varying: tv });
          }
          out.push({ index: c.index, matchName: c.matchName, displayName: c.displayName, params });
        }
        return { clip: await describeClip(it), components: out };
      },
    },

    set_clip_transform: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        await requireWrite(p, "ajustar transformação (Motion) de clipe");
        const seq = await getSequence(p, a.sequence);
        const it = await pickClip(seq, "video", a);
        const frame = await seq.getFrameSize();
        const comps = await components(await it.getComponentChain());
        const isMotion = (c) => c.matchName === "AE.ADBE Motion" || c.displayName === "Motion";
        const scaleP = findParam(comps, isMotion, ["Scale", "Escala"]);
        const posP = findParam(comps, isMotion, ["Position", "Posição"]);
        if (!scaleP || !posP) throw new Error("não achei Motion > Scale/Position no clipe");
        // A API UXP usa posição normalizada (0..1); a ferramenta recebe pixels.
        const toPoint = (xy) => new ppro.PointF(xy[0] / frame.width, xy[1] / frame.height);
        const clipStart = ticksToSec(await it.getStartTime());
        const clipIn = ticksToSec(await it.getInPoint());
        const changes = [];
        if (!a.keyframes || !a.keyframes.length) {
          tx(p, "transform", () => {
            const acts = [];
            if (a.scale !== undefined) {
              if (scaleP.isTimeVarying()) acts.push(scaleP.createSetTimeVaryingAction(false));
              acts.push(scaleP.createSetValueAction(scaleP.createKeyframe(Number(a.scale)), true));
            }
            if (a.position) {
              if (posP.isTimeVarying()) acts.push(posP.createSetTimeVaryingAction(false));
              acts.push(posP.createSetValueAction(posP.createKeyframe(toPoint(a.position)), true));
            }
            return acts;
          });
          if (a.scale !== undefined) changes.push(`scale=${a.scale}`);
          if (a.position) changes.push(`position=${a.position}`);
        } else {
          // keyframes: tempo da timeline -> tempo do clipe (relativo ao in point da mídia)
          const kTime = (t) => tt(clipIn + (Number(t) - clipStart));
          tx(p, "transform keyframes", () => {
            const acts = [];
            const needScale = a.keyframes.some((k) => k.scale !== undefined);
            const needPos = a.keyframes.some((k) => k.position);
            if (needScale && !scaleP.isTimeVarying()) acts.push(scaleP.createSetTimeVaryingAction(true));
            if (needPos && !posP.isTimeVarying()) acts.push(posP.createSetTimeVaryingAction(true));
            return acts;
          });
          tx(p, "transform keyframes", () => {
            const acts = [];
            for (const k of a.keyframes) {
              if (k.scale !== undefined) {
                const kf = scaleP.createKeyframe(Number(k.scale));
                kf.position = kTime(k.time);
                acts.push(scaleP.createAddKeyframeAction(kf));
              }
              if (k.position) {
                const kf = posP.createKeyframe(toPoint(k.position));
                kf.position = kTime(k.time);
                acts.push(posP.createAddKeyframeAction(kf));
              }
            }
            return acts;
          });
          changes.push(`${a.keyframes.length} keyframe(s)`);
        }
        return { clip: await describeClip(it), changes, scale_now: await paramValue(scaleP), position_now: await paramValue(posP) };
      },
    },

    import_mogrt: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        await requireWrite(p, `inserir MOGRT ${a.mogrt_path.split("/").pop()}`);
        const seq = await getSequence(p, a.sequence);
        const tpf = await frameTicks(seq);
        const editor = ppro.SequenceEditor.getEditor(seq);
        let items = null;
        let err = null;
        p.lockedAccess(() => {
          try {
            items = editor.insertMogrtFromPath(a.mogrt_path, ttf(a.time, tpf), (a.video_track || 2) - 1, (a.audio_track || 1) - 1);
          } catch (e) {
            err = e;
          }
        });
        if (err) throw err;
        if (!items || !items.length) throw new Error("insertMogrtFromPath não devolveu itens");
        const v = items.find((x) => x.getComponentChain && x.constructor && /Video/i.test(x.constructor.name)) || items[0];
        if (a.duration) {
          const end = ttf(Number(a.time) + Number(a.duration), tpf);
          try {
            tx(p, "duração do MOGRT", () => items.map((x) => x.createSetEndAction(end)));
          } catch (e) {
            ctx.log(`não ajustei duração do MOGRT: ${e}`);
          }
        }
        // Os "Graphic Parameters" (AE.ADBE Capsule) só aparecem na cadeia de componentes alguns
        // instantes depois da inserção: espera até 5 s para o clipe já sair editável.
        let comps = [];
        for (let i = 0; i < 20; i++) {
          try {
            const ch = await v.getComponentChain();
            comps = await components(ch);
            if (comps.some((c) => c.matchName === "AE.ADBE Capsule" || (c.matchName !== "AE.ADBE Opacity" && c.matchName !== "AE.ADBE Motion"))) break;
          } catch (e) {}
          await new Promise((r) => setTimeout(r, 250));
        }
        const params = [];
        for (const c of comps) if (c.matchName !== "AE.ADBE Opacity" && c.matchName !== "AE.ADBE Motion") for (const pr of c.params) if (pr.name) params.push(pr.name);
        return { inserted: items.length, clip: await describeClip(v), graphic_params: params };
      },
    },

    set_mogrt_text: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        await requireWrite(p, "trocar texto de MOGRT");
        const seq = await getSequence(p, a.sequence);
        const it = await pickClip(seq, "video", a);
        const comps = await components(await it.getComponentChain());
        const results = [];
        for (const [name, text] of Object.entries(a.texts || {})) {
          let target = null;
          for (const c of comps) for (const pr of c.params) if (pr.name === name) target = pr.param;
          if (!target) {
            results.push({ name, ok: false, error: "parâmetro não encontrado (use inspect_clip)" });
            continue;
          }
          const cur = await target.getStartValue();
          // 27.0+: o valor é um MogrtText (getText/setText). Na 26.x getStartValue devolve null para
          // texto e createKeyframe(string) dá "Illegal Parameter type": não há como editar pela UXP.
          if (!(cur && typeof cur.setText === "function")) {
            results.push({
              name,
              ok: false,
              needs_fallback: true,
              error: `a UXP do Premiere ${uxp.host && uxp.host.version} não edita texto de MOGRT (MogrtText só existe a partir do 27.0)`,
            });
            continue;
          }
          try {
            cur.setText(text);
            tx(p, `texto ${name}`, () => [target.createSetValueAction(target.createKeyframe(cur), true)]);
            const now = await target.getStartValue();
            results.push({ name, ok: true, now: now && now.getText ? now.getText() : null });
          } catch (e) {
            results.push({ name, ok: false, error: String(e && e.message ? e.message : e) });
          }
        }
        return { clip: await describeClip(it), results };
      },
    },

    set_audio_level: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        await requireWrite(p, "ajustar nível de áudio");
        const seq = await getSequence(p, a.sequence);
        let targets;
        if (a.clip_index !== undefined || a.at_time !== undefined) targets = [await pickClip(seq, "audio", a)];
        else targets = await trackItems(seq, "audio", a.track);
        if (!targets.length) throw new Error(`faixa A${a.track} vazia`);
        const done = [];
        for (const it of targets) {
          const comps = await components(await it.getComponentChain());
          const isVol = (c) => /volume/i.test(c.matchName) || /volume/i.test(c.displayName);
          const level = findParam(comps, isVol, ["Level", "Nível"]);
          if (!level) throw new Error("não achei Volume > Level no clipe de áudio");
          const clipStart = ticksToSec(await it.getStartTime());
          const clipIn = ticksToSec(await it.getInPoint());
          if (a.keyframes && a.keyframes.length) {
            if (!level.isTimeVarying()) tx(p, "volume time-varying", () => level.createSetTimeVaryingAction(true));
            tx(p, "volume keyframes", () =>
              a.keyframes.map((k) => {
                const kf = level.createKeyframe(dbToLevel(k.db));
                kf.position = tt(clipIn + (Number(k.time) - clipStart));
                return level.createAddKeyframeAction(kf);
              })
            );
          } else if (a.db !== undefined) {
            tx(p, "volume", () => {
              const acts = [];
              if (level.isTimeVarying()) acts.push(level.createSetTimeVaryingAction(false));
              acts.push(level.createSetValueAction(level.createKeyframe(dbToLevel(a.db)), true));
              return acts;
            });
          }
          const raw = await paramValue(level);
          done.push({ clip: await it.getName(), level_raw: raw, db_now: typeof raw === "number" ? round3(levelToDb(raw)) : null });
        }
        return { track: `A${a.track}`, clips: done };
      },
    },

    add_marker: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        await requireWrite(p, "adicionar marcador");
        const seq = await getSequence(p, a.sequence);
        const tpf = await frameTicks(seq);
        const markers = await ppro.Markers.getMarkers(seq);
        tx(p, `marcador ${a.name || ""}`, () =>
          markers.createAddMarkerAction(a.name || "", a.type || "Comment", ttf(a.time, tpf), tt(a.duration || 0), a.comment || "")
        );
        const all = (await ppro.Markers.getMarkers(seq)).getMarkers();
        return { sequence: seq.name, markers_now: all.length };
      },
    },

    export_frame: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        const tpf = await frameTicks(seq);
        const f = await seq.getFrameSize();
        const scale = a.scale || 0.25;
        const w = Math.round((f.width * scale) / 2) * 2;
        const h = Math.round((f.height * scale) / 2) * 2;
        const full = a.out_path;
        const dir = full.substring(0, full.lastIndexOf("/") + 1);
        const name = full.substring(full.lastIndexOf("/") + 1);
        const ok = await ppro.Exporter.exportSequenceFrame(seq, ttf(a.time, tpf), name, dir, w, h);
        return { ok, file: full, width: w, height: h, sequence: seq.name, time: a.time };
      },
    },

    save_project: {
      run: async (a) => {
        const p = await getProject(a.project_path);
        await requireWrite(p, "salvar projeto");
        const ok = await p.save();
        return { saved: ok, path: p.path };
      },
    },

    debug_eval: {
      run: async (a) => {
        // eslint-disable-next-line no-new-func
        const fn = new Function("ppro", "uxp", "ctx", "h", `return (async () => { ${a.code} })();`);
        const r = await fn(ppro, uxp, ctx, { getProject, getSequence, walk, trackItems, components, ticksToSec, tx, tt, ttf, frameTicks });
        return r === undefined ? null : JSON.parse(JSON.stringify(r, (k, v) => (typeof v === "bigint" ? String(v) : v)));
      },
    },
  };
};
