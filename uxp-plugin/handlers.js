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
  let txCount = 0; // quantas transações já foram aplicadas (para saber se um comando pode ser repetido)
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
    if (err) throw err; // erro ao montar as ações: nada foi aplicado
    txCount++; // a partir daqui o Premiere pode ter aplicado algo: o comando não é mais repetido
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

  /** Segundos -> ticks (número) alinhados ao quadro. */
  const alignTicks = (sec, tpf) => Math.round((Number(sec) * TPS) / tpf) * tpf;
  const ttTicks = (ticks) => ppro.TickTime.createWithTicks(String(ticks));
  const tk = (t) => Number(t.ticksNumber !== undefined ? t.ticksNumber : t.ticks);

  /** Seleção vazia, sem tocar na seleção do editor (createEmptySelection devolve a seleção por callback). */
  function emptySelection() {
    return new Promise((resolve, reject) => {
      let done = false;
      const fin = (s) => { if (!done && s && typeof s.addItem === "function") { done = true; resolve(s); } };
      try {
        const r = ppro.TrackItemSelection.createEmptySelection((s) => fin(s));
        if (r && typeof r.then === "function") r.then(fin, () => {});
        else fin(r);
      } catch (e) { reject(e); return; }
      setTimeout(() => { if (!done) reject(new Error("createEmptySelection não respondeu")); }, 5000);
    });
  }

  async function mediaPathOf(it) {
    try { return await ppro.ClipProjectItem.cast(await it.getProjectItem()).getMediaFilePath(); } catch (e) { return null; }
  }

  /** Clipes da outra mídia (áudio de um vídeo e vice-versa) com a mesma mídia e o mesmo início/fim: o "link" do Premiere. */
  async function linkedPartners(seq, it, kind) {
    const other = kind === "audio" ? "video" : "audio";
    const s = ticksToSec(await it.getStartTime());
    const e = ticksToSec(await it.getEndTime());
    const mp = await mediaPathOf(it);
    if (!mp) return [];
    const n = other === "audio" ? await seq.getAudioTrackCount() : await seq.getVideoTrackCount();
    const out = [];
    for (let t = 1; t <= n; t++) {
      for (const x of await trackItems(seq, other, t)) {
        const xs = ticksToSec(await x.getStartTime());
        const xe = ticksToSec(await x.getEndTime());
        if (Math.abs(xs - s) < 1e-3 && Math.abs(xe - e) < 1e-3 && (await mediaPathOf(x)) === mp) out.push(x);
      }
    }
    return out;
  }

  /** Clipe alvo (+ vinculados, se pedido). */
  async function targetsWithLinked(seq, kind, a) {
    return retryStale(async () => {
      const it = await pickClip(seq, kind, a);
      const list = [it];
      if (a.linked !== false) for (const x of await linkedPartners(seq, it, kind)) list.push(x);
      return list;
    });
  }

  // Logo depois de uma edição, os TrackItems lidos antes (e às vezes os relidos) ficam "The script object is no
  // longer valid" por alguns instantes. Só LEITURAS passam por aqui (nunca a ação), para não aplicar nada duas vezes.
  const isStale = (e) => /no longer valid/i.test(String(e && e.message ? e.message : e));
  async function retryStale(fn, tries = 8) {
    for (let i = 0; ; i++) {
      try { return await fn(); } catch (e) {
        if (!isStale(e) || i >= tries - 1) throw e;
        await new Promise((r) => setTimeout(r, 150 * (i + 1)));
      }
    }
  }
  /** Relê o clipe (e os vinculados) que começa em startSec na faixa, depois de uma edição. */
  async function describeAfter(seq, kind, a, startSec) {
    await new Promise((r) => setTimeout(r, 100));
    const list = await targetsWithLinked(seq, kind, { track: a.track, at_time: startSec + 0.001, linked: a.linked });
    return retryStale(async () => { const out = []; for (const x of list) out.push(await describeClip(x)); return out; });
  }

  const EFFECT_ALIASES = {
    lumetri: "AE.ADBE Lumetri",
    drop_shadow: "AE.ADBE Drop Shadow",
    warp_stabilizer: "AE.ADBE SubspaceStabilizer",
    gaussian_blur: "AE.ADBE Gaussian Blur 2",
    transform: "AE.ADBE Geometry2",
  };

  /** Converte o valor recebido em JSON para o tipo que o parâmetro espera. */
  function effectValue(v) {
    if (Array.isArray(v) && (v.length === 3 || v.length === 4) && v.every((x) => typeof x === "number")) {
      // cor [r,g,b(,a)] em 0..255
      const [r, g, b, al] = v;
      try { return new ppro.Color(r / 255, g / 255, b / 255, al === undefined ? 1 : al / 255); } catch (e) {}
      return v;
    }
    return v;
  }

  /** params = {nome: valor} ou {"#índice": valor}. Nome repetido (ex.: Saturation no Lumetri) pega o 1º. */
  async function setComponentParams(project, comp, params, refetch) {
    const results = [];
    const entries = Object.entries(params || {});
    if (!entries.length) return results;
    const pairs = [];
    for (const [key, raw] of entries) {
      const hit = key.startsWith("#") ? comp.params.find((x) => x.index === Number(key.slice(1))) : comp.params.find((x) => x.name === key);
      if (!hit) { results.push({ param: key, ok: false, error: "parâmetro não encontrado (veja inspect_clip)" }); continue; }
      pairs.push({ key, hit, value: effectValue(raw) });
    }
    for (const pr of pairs) {
      try {
        // Depois de uma transação os objetos de parâmetro podem ficar inválidos: relê o componente a cada ajuste.
        if (refetch) {
          const fresh = await retryStale(refetch);
          const h2 = fresh && fresh.params.find((x) => x.index === pr.hit.index);
          if (h2) pr.hit = h2;
        }
        tx(project, `${comp.displayName}: ${pr.key}`, () => {
          const acts = [];
          if (pr.hit.param.isTimeVarying()) acts.push(pr.hit.param.createSetTimeVaryingAction(false));
          acts.push(pr.hit.param.createSetValueAction(pr.hit.param.createKeyframe(pr.value), true));
          return acts;
        });
        let now = await paramValue(pr.hit.param);
        if (typeof now === "string" && /no longer valid/i.test(now) && refetch) {
          const fresh = await retryStale(refetch);
          now = await paramValue(fresh.params.find((x) => x.index === pr.hit.index).param);
        }
        results.push({ param: pr.key, index: pr.hit.index, ok: true, now: now && typeof now === "object" ? JSON.parse(JSON.stringify(now)) : now });
      } catch (e) {
        results.push({ param: pr.key, ok: false, error: String(e && e.message ? e.message : e) });
      }
    }
    return results;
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

  // Componentes cujos parâmetros todos já foram lidos sem problema.
  const SAFE_COMPONENTS = new Set(["AE.ADBE Opacity", "AE.ADBE Motion", "AE.ADBE Capsule", "AE.ADBE Drop Shadow"]);
  const UNSAFE_PARAM = /blob|lut|analytics|asset|progress|custom layer|unused|selector|curves|statuscounter|^key$|color$/i;
  function isSafeParam(comp, pr) {
    if (SAFE_COMPONENTS.has(comp.matchName) || /volume/i.test(comp.matchName)) return true;
    const n = String(pr.name || "").trim();
    if (!n) return false;
    return !UNSAFE_PARAM.test(n);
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

  /** Repete o comando inteiro se ele falhar com "no longer valid" ANTES de aplicar qualquer transação. */
  function withStaleRetry(cmds) {
    for (const [name, c] of Object.entries(cmds)) {
      const run = c.run;
      c.run = async (args) => {
        for (let i = 0; ; i++) {
          const before = txCount;
          try { return await run(args); } catch (e) {
            if (!isStale(e) || txCount !== before || i >= 7) throw e;
            const where = String((e && e.stack) || "").split("\n").slice(1, 4).map((l) => l.trim()).join(" | ");
            ctx.log(`${name}: objeto inválido logo após edição; repetindo (${i + 1}) [${where}]`);
            await new Promise((r) => setTimeout(r, 200 * (i + 1)));
          }
        }
      };
    }
    return cmds;
  }

  // ---------------- comandos ----------------
  return withStaleRetry({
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

    open_template_copy: {
      // Só é chamado pelo servidor (create_project_from_template) depois de COPIAR o template de uma pasta da
      // allowlist para um caminho que não existia. A cópia é um arquivo que a própria ponte criou: nasce
      // liberada, como em create_project. Nunca usar para projetos que já existiam.
      run: async (a) => {
        if (!a.path || !/\.prproj$/i.test(a.path)) throw new Error("caminho inválido para a cópia do template");
        const already = (await openProjects()).find((x) => String(x.path).toLowerCase() === a.path.toLowerCase());
        if (already) throw new Error(`a cópia já está aberta no Premiere (não é um arquivo novo): ${a.path}`);
        if (ctx.isGranted(a.path)) throw new Error(`já existia uma liberação para ${a.path}; a cópia precisa ser um arquivo novo`);
        ctx.grant(a.path, "criado pela ponte (template)");
        let opts;
        try {
          opts = new ppro.OpenProjectOptions();
          opts.setShowWarningDialog(false);
          opts.setShowConvertProjectDialog(false);
          opts.setAddToMRUList(true);
        } catch (e) { opts = undefined; }
        let p;
        try {
          p = await ppro.Project.open(a.path, opts);
        } catch (e) {
          ctx.revoke(a.path);
          throw e;
        }
        if (!p) { ctx.revoke(a.path); throw new Error("o Premiere não abriu a cópia do template"); }
        if (p.path && !ctx.isGranted(p.path)) ctx.grant(p.path, "criado pela ponte (template)");
        const seqs = [];
        try { for (const s of await p.getSequences()) seqs.push(s.name); } catch (e) {}
        return { name: p.name, path: p.path, template: a.template, write_granted: ctx.isGranted(p.path), sequences: seqs };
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
        if (!g || !String(g.why).startsWith("criado pela ponte")) throw new Error("só fecho projetos criados pela ponte (create_project / create_project_from_template)");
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
          // in/out em segundos desde o início do ARQUIVO. createSetInOutPointsAction já trabalha relativo ao
          // início da mídia: NÃO somar Media.start (timecode inicial). Somar mandava o corte para depois do fim
          // da mídia (quadro vazio/branco com XAVC TC 19:09:14 e com TC 01:00:00:00 no teste).
          let mediaDur = null;
          let mediaTc = 0;
          try {
            const media = await clip.getMedia();
            mediaDur = ticksToSec(media.duration);
            mediaTc = ticksToSec(media.start) || 0;
          } catch (e) {}
          if (mediaDur && c.out > mediaDur + 0.05) {
            const hint = mediaTc > 0 && c.in >= mediaTc - 1 ? ` (parece timecode absoluto: subtraia o TC inicial ${round3(mediaTc)} s)` : "";
            throw new Error(`out ${c.out}s passa do fim da mídia ${item.name} (${round3(mediaDur)} s)${hint}`);
          }
          const inT = ttf(c.in, tpf);
          const outT = ttf(c.out, tpf);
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
            // Ler o valor de parâmetros internos (sem nome, "Blob", LUT, dados de análise) derrubou o Premiere 26.5.3
            // (inspect_clip num clipe com Lumetri, 12/12). Esses ficam sem valor.
            if (!isSafeParam(c, pr)) { params.push({ index: pr.index, name: pr.name, value: null, skipped: "interno" }); continue; }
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
        const rotP = findParam(comps, isMotion, ["Rotation", "Rotação"]);
        if (!scaleP || !posP) throw new Error("não achei Motion > Scale/Position no clipe");
        const wantsRot = a.rotation !== undefined || (a.keyframes || []).some((k) => k.rotation !== undefined);
        if (wantsRot && !rotP) throw new Error("não achei Motion > Rotation no clipe");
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
            if (a.rotation !== undefined) {
              if (rotP.isTimeVarying()) acts.push(rotP.createSetTimeVaryingAction(false));
              acts.push(rotP.createSetValueAction(rotP.createKeyframe(Number(a.rotation)), true));
            }
            return acts;
          });
          if (a.scale !== undefined) changes.push(`scale=${a.scale}`);
          if (a.position) changes.push(`position=${a.position}`);
          if (a.rotation !== undefined) changes.push(`rotation=${a.rotation}`);
        } else {
          // keyframes: tempo da timeline -> tempo do clipe (relativo ao in point da mídia)
          const kTime = (t) => tt(clipIn + (Number(t) - clipStart));
          tx(p, "transform keyframes", () => {
            const acts = [];
            const needScale = a.keyframes.some((k) => k.scale !== undefined);
            const needPos = a.keyframes.some((k) => k.position);
            const needRot = a.keyframes.some((k) => k.rotation !== undefined);
            if (needScale && !scaleP.isTimeVarying()) acts.push(scaleP.createSetTimeVaryingAction(true));
            if (needPos && !posP.isTimeVarying()) acts.push(posP.createSetTimeVaryingAction(true));
            if (needRot && !rotP.isTimeVarying()) acts.push(rotP.createSetTimeVaryingAction(true));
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
              if (k.rotation !== undefined) {
                const kf = rotP.createKeyframe(Number(k.rotation));
                kf.position = kTime(k.time);
                acts.push(rotP.createAddKeyframeAction(kf));
              }
            }
            return acts;
          });
          changes.push(`${a.keyframes.length} keyframe(s)`);
        }
        return {
          clip: await describeClip(it),
          changes,
          scale_now: await paramValue(scaleP),
          position_now: await paramValue(posP),
          rotation_now: rotP ? await paramValue(rotP) : null,
        };
      },
    },

    move_clip: {
      // Move no tempo (mesma faixa). to = novo início (s timeline) ou offset (s). linked = leva o áudio/vídeo vinculado.
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        const kind = a.kind || "video";
        const list = await targetsWithLinked(seq, kind, a);
        const tpf = await frameTicks(seq);
        const cur = await retryStale(async () => tk(await list[0].getStartTime()));
        let target;
        if (a.to !== undefined && a.to !== null) target = alignTicks(a.to, tpf);
        else if (a.offset !== undefined && a.offset !== null) target = alignTicks(cur / TPS + Number(a.offset), tpf);
        else throw new Error("informe 'to' (novo início) ou 'offset' (segundos)");
        if (target < 0) throw new Error("o clipe iria para antes do início da sequência");
        const delta = target - cur;
        await requireWrite(p, `mover clipe ${await list[0].getName()} para ${round3(target / TPS)} s`);
        const name = await list[0].getName();
        if (delta !== 0) tx(p, `mover ${name}`, () => list.map((x) => x.createMoveAction(ttTicks(delta))));
        return { moved: list.length, delta: round3(delta / TPS), clips: await describeAfter(seq, kind, a, target / TPS) };
      },
    },

    trim_clip: {
      // Apara pelas bordas, em segundos da timeline: start = nova entrada (corta/estende a cabeça, ajusta o in),
      // end = nova saída (corta/estende a cauda). Não empurra os vizinhos (sem ripple).
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        const kind = a.kind || "video";
        const list = await targetsWithLinked(seq, kind, a);
        const tpf = await frameTicks(seq);
        if ((a.start === undefined || a.start === null) && (a.end === undefined || a.end === null)) throw new Error("informe start e/ou end (s da timeline)");
        const [s0, e0] = await retryStale(async () => [ticksToSec(await list[0].getStartTime()), ticksToSec(await list[0].getEndTime())]);
        const ns = a.start !== undefined && a.start !== null ? Number(a.start) : s0;
        const ne = a.end !== undefined && a.end !== null ? Number(a.end) : e0;
        if (ne - ns < 1 / 60) throw new Error(`o clipe ficaria sem duração (start ${ns}, end ${ne})`);
        const name = await list[0].getName();
        await requireWrite(p, `aparar clipe ${name} para ${round3(ns)}–${round3(ne)} s`);
        tx(p, `aparar ${name}`, () => {
          const acts = [];
          for (const x of list) {
            if (a.start !== undefined && a.start !== null) acts.push(x.createSetStartAction(ttTicks(alignTicks(ns, tpf))));
            if (a.end !== undefined && a.end !== null) acts.push(x.createSetEndAction(ttTicks(alignTicks(ne, tpf))));
          }
          return acts;
        });
        return { trimmed: list.length, clips: await describeAfter(seq, kind, a, alignTicks(ns, tpf) / TPS) };
      },
    },

    remove_clips: {
      // Remove clipes de uma faixa (clip_indexes e/ou at_times). ripple = fecha o buraco. linked = remove também o vinculado.
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        const kind = a.kind || "video";
        const refs = [];
        for (const i of a.clip_indexes || []) refs.push({ track: a.track, clip_index: i });
        for (const t of a.at_times || []) refs.push({ track: a.track, at_time: t });
        if (!refs.length) throw new Error("informe clip_indexes e/ou at_times");
        // resolve tudo ANTES de remover (os índices mudam depois)
        const items = [];
        const seen = new Set();
        for (const r of refs) {
          const group = await targetsWithLinked(seq, kind, { ...r, linked: a.linked });
          for (let gi = 0; gi < group.length; gi++) {
            const x = group[gi];
            const k = gi === 0 ? kind : kind === "audio" ? "video" : "audio";
            const key = `${k}|${await x.getTrackIndex()}|${tk(await x.getStartTime())}`;
            if (seen.has(key)) continue;
            seen.add(key);
            items.push({ x, k });
          }
        }
        const desc = [];
        for (const { x, k } of items) desc.push({ ...(await describeClip(x)), track: `${k === "audio" ? "A" : "V"}${(await x.getTrackIndex()) + 1}` });
        await requireWrite(p, `remover ${items.length} clipe(s) da timeline${a.ripple ? " (ripple)" : ""}`);
        // resolve_only: só resolve e checa a liberação (o servidor remove pelo ExtendScript quando a UXP falha).
        if (a.resolve_only) return { resolved: items.length, ripple: !!a.ripple, clips: desc, project: p.path, sequence: seq.name, sequence_guid: gstr(seq.guid) };
        const sel = await emptySelection();
        for (const { x } of items) sel.addItem(x);
        const editor = ppro.SequenceEditor.getEditor(seq);
        tx(p, `remover ${items.length} clipe(s)`, () => [editor.createRemoveItemsAction(sel, !!a.ripple, ppro.Constants.MediaType.ANY, false)]);
        return { removed: items.length, ripple: !!a.ripple, clips: desc };
      },
    },

    list_effects: {
      run: async (a) => {
        const names = await ppro.VideoFilterFactory.getMatchNames();
        let display = [];
        try { display = await ppro.VideoFilterFactory.getDisplayNames(); } catch (e) {}
        const rows = names.map((m, i) => ({ matchName: m, displayName: display[i] || null }));
        const q = a.filter ? String(a.filter).toLowerCase() : null;
        const hits = q ? rows.filter((r) => r.matchName.toLowerCase().includes(q) || String(r.displayName || "").toLowerCase().includes(q)) : rows;
        return { count: hits.length, aliases: EFFECT_ALIASES, effects: hits.slice(0, a.limit || 300) };
      },
    },

    apply_effect: {
      // Aplica efeito de vídeo (matchName ou apelido) em um clipe ou em todos da faixa e ajusta parâmetros.
      // reuse=true (padrão): se o clipe já tem esse efeito, só ajusta os parâmetros (não duplica).
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        const matchName = EFFECT_ALIASES[a.effect] || a.effect;
        const known = await ppro.VideoFilterFactory.getMatchNames();
        if (!known.includes(matchName)) throw new Error(`efeito desconhecido: ${a.effect} (use list_effects; apelidos: ${Object.keys(EFFECT_ALIASES).join(", ")})`);
        const clips = a.all_clips ? await trackItems(seq, "video", a.track) : [await pickClip(seq, "video", a)];
        if (!clips.length) throw new Error(`faixa V${a.track} está vazia`);
        await requireWrite(p, `aplicar ${matchName} em ${clips.length} clipe(s) da V${a.track}`);
        const out = [];
        for (let ci = 0; ci < clips.length; ci++) {
          const it = clips[ci];
          // referência para reler o clipe depois de uma transação (o objeto antigo pode ficar inválido)
          const ref = a.all_clips ? { track: a.track, clip_index: ci } : { track: a.track, clip_index: a.clip_index, at_time: a.at_time };
          let comps = await components(await it.getComponentChain());
          let comp = a.reuse !== false ? comps.filter((c) => c.matchName === matchName).pop() : null;
          let added = false;
          if (!comp) {
            const fx = await ppro.VideoFilterFactory.createComponent(matchName);
            const chain = await it.getComponentChain();
            tx(p, `efeito ${matchName}`, () => [chain.createAppendComponentAction(fx)]);
            added = true;
            comps = await retryStale(async () => components(await (await pickClip(await getSequence(p, gstr(seq.guid)), "video", ref)).getComponentChain()));
            comp = comps.filter((c) => c.matchName === matchName).pop();
            if (!comp) throw new Error(`o Premiere não adicionou ${matchName}`);
          }
          const compIndex = comp.index;
          const refetch = async () => {
            const s2 = await getSequence(p, gstr(seq.guid));
            const it2 = await pickClip(s2, "video", ref);
            return (await components(await it2.getComponentChain())).find((c) => c.index === compIndex);
          };
          const params = await setComponentParams(p, comp, a.params, refetch);
          out.push({ clip: await retryStale(async () => describeClip(await pickClip(await getSequence(p, gstr(seq.guid)), "video", ref))), effect: comp.displayName, matchName, component_index: comp.index, added, params });
        }
        let analyzing = null;
        try { analyzing = !(await seq.isDoneAnalyzingForVideoEffects()); } catch (e) {}
        return { sequence: seq.name, applied: out, analyzing };
      },
    },

    copy_clip_effects: {
      // Copia efeitos de vídeo (com os valores e keyframes) de um clipe para outros, como Copiar/Colar Atributos.
      // Por padrão copia só os efeitos aplicados (não Motion/Opacity); include_intrinsic copia também esses dois.
      // effects = filtro por matchName ou nome exibido. reuse=true: se o destino já tem o efeito, sobrescreve os valores.
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        const seqRef = gstr(seq.guid);
        const INTRINSIC = ["AE.ADBE Opacity", "AE.ADBE Motion"];
        for (const r of [a.from, ...(a.to || [])]) {
          if (r && r.track_type && r.track_type !== "video") throw new Error("copy_clip_effects só copia efeitos de vídeo (track_type video)");
        }
        if (!a.to || !a.to.length) throw new Error("informe 'to' (lista de clipes destino)");
        const wanted = (a.effects || []).map((x) => String(x).toLowerCase());
        const pick = (c) =>
          (a.include_intrinsic || !INTRINSIC.includes(c.matchName)) &&
          (!wanted.length || wanted.includes(String(c.matchName).toLowerCase()) || wanted.includes(String(c.displayName).toLowerCase()));

        // 1) lê a origem inteira para dados simples (os objetos da UXP podem ficar inválidos depois de uma edição)
        const plain = (v) => {
          if (v && v.constructor && v.constructor.name === "Color") return { color: [v.red, v.green, v.blue, v.alpha] };
          if (v && typeof v === "object" && v.constructor && v.constructor.name === "PointF") return { point: [v.x, v.y] };
          return { raw: v };
        };
        const revive = (pv) => {
          if (pv.color) return new ppro.Color(pv.color[0], pv.color[1], pv.color[2], pv.color[3]);
          if (pv.point) return new ppro.PointF(pv.point[0], pv.point[1]);
          return pv.raw;
        };
        const unwrapStart = (k) => {
          if (k && k.constructor && k.constructor.name === "Color") return k;
          const v = k && k.value !== undefined ? k.value : k;
          return v && typeof v === "object" && v.value !== undefined ? v.value : v;
        };
        const src = await retryStale(async () => {
          const it = await pickClip(seq, "video", a.from);
          const inSec = ticksToSec(await it.getInPoint());
          const comps = (await components(await it.getComponentChain())).filter(pick);
          const out = [];
          for (const c of comps) {
            const params = [];
            for (const pr of c.params) {
              const row = { index: pr.index, name: pr.name };
              try {
                let tv = false;
                try { tv = pr.param.isTimeVarying(); } catch (e) {}
                if (tv) {
                  row.keyframes = [];
                  for (const t of pr.param.getKeyframeListAsTickTimes() || []) {
                    const kf = pr.param.getKeyframePtr(t);
                    const val = kf && kf.value !== undefined ? kf.value : kf;
                    row.keyframes.push({ sec: ticksToSec(t) - inSec, v: plain(val && typeof val === "object" && val.value !== undefined ? val.value : val) });
                  }
                } else {
                  const v = unwrapStart(await pr.param.getStartValue());
                  if (v === null || v === undefined) row.skip = "sem valor legível (cabeçalho/grupo ou tipo não suportado)";
                  else row.v = plain(v);
                }
              } catch (e) {
                row.skip = String(e && e.message ? e.message : e);
              }
              params.push(row);
            }
            out.push({ matchName: c.matchName, displayName: c.displayName, params });
          }
          return { name: await it.getName(), effects: out };
        });
        if (!src.effects.length) throw new Error(`o clipe de origem não tem efeitos para copiar${wanted.length ? ` com o filtro ${a.effects.join(", ")}` : ""}`);

        await requireWrite(p, `copiar ${src.effects.map((e) => e.displayName).join(", ")} de ${src.name} para ${a.to.length} clipe(s)`);

        // 2) aplica em cada destino
        const results = [];
        for (const ref of a.to) {
          const dstRead = async () => {
            const s2 = await getSequence(p, seqRef);
            const it = await pickClip(s2, "video", ref);
            return { it, inSec: ticksToSec(await it.getInPoint()), comps: await components(await it.getComponentChain()) };
          };
          const row = { clip: null, effects: [] };
          try {
            let d = await retryStale(dstRead);
            row.clip = await retryStale(async () => (await dstRead()).it.getName());
            for (const fx of src.effects) {
              const fr = { effect: fx.displayName, added: false, set: 0, keyframed: 0, errors: [] };
              let comp = a.reuse !== false ? d.comps.filter((c) => c.matchName === fx.matchName).pop() : null;
              if (!comp) {
                if (INTRINSIC.includes(fx.matchName)) { fr.errors.push("o destino não tem esse componente fixo"); row.effects.push(fr); continue; }
                // Relê o clipe a cada tentativa: transações anteriores (outro destino, outro efeito) invalidam os objetos.
                for (let attempt = 1; ; attempt++) {
                  try {
                    const dd = await retryStale(dstRead);
                    const created = await ppro.VideoFilterFactory.createComponent(fx.matchName);
                    const chain = await dd.it.getComponentChain();
                    tx(p, `efeito ${fx.displayName}`, () => [chain.createAppendComponentAction(created)]);
                    break;
                  } catch (e) {
                    if (!isStale(e) || attempt >= 8) throw e;
                  }
                }
                fr.added = true;
                d = await retryStale(dstRead);
                comp = d.comps.filter((c) => c.matchName === fx.matchName).pop();
                if (!comp) { fr.errors.push("o Premiere não adicionou o efeito"); row.effects.push(fr); continue; }
              }
              const compIndex = comp.index;
              const dstIn = d.inSec;
              // 2a) liga/desliga o modo keyframe conforme a origem (transação própria: os parâmetros mudam de estado)
              const fresh = async () => (await retryStale(dstRead)).comps.find((c) => c.index === compIndex);
              // Monta e aplica a transação com o componente relido; se um parâmetro ficar inválido durante a montagem,
              // a transação é abortada antes de aplicar qualquer coisa e repetida com objetos novos.
              const txFresh = async (undo, build) => {
                for (let attempt = 1; ; attempt++) {
                  comp = await fresh();
                  try { return tx(p, undo, build); } catch (e) { if (!isStale(e) || attempt >= 8) throw e; }
                }
              };
              comp = await fresh();
              const isTV = (sp) => {
                const dp = comp.params.find((x) => x.index === sp.index);
                try { return !!(dp && dp.param.isTimeVarying()); } catch (e) { return false; }
              };
              if (fx.params.some((sp) => !sp.skip && (sp.keyframes || isTV(sp)))) await txFresh(`${fx.displayName}: modo keyframe`, () => {
                const acts = [];
                for (const sp of fx.params) {
                  if (sp.skip) continue;
                  const dp = comp.params.find((x) => x.index === sp.index);
                  if (!dp) continue;
                  let tv = false;
                  try { tv = dp.param.isTimeVarying(); } catch (e) {}
                  const want = !!sp.keyframes;
                  // ao religar, apaga keyframes antigos do destino desligando antes
                  if (tv) acts.push(dp.param.createSetTimeVaryingAction(false));
                  if (want) acts.push(dp.param.createSetTimeVaryingAction(true));
                }
                return acts;
              });
              // 2b) valores / keyframes
              comp = await fresh();
              if (!fx.params.some((sp) => !sp.skip)) { row.effects.push(fr); continue; }
              await txFresh(`${fx.displayName}: valores`, () => {
                const acts = [];
                fr.set = 0; fr.keyframed = 0;
                fr.errors = fr.errors.filter((m) => !/no longer valid/i.test(m));
                for (const sp of fx.params) {
                  if (sp.skip) continue;
                  const dp = comp.params.find((x) => x.index === sp.index);
                  if (!dp) { fr.errors.push(`${sp.name}: parâmetro não existe no destino`); continue; }
                  try {
                    if (sp.keyframes) {
                      for (const k of sp.keyframes) {
                        const kf = dp.param.createKeyframe(revive(k.v));
                        kf.position = tt(dstIn + k.sec);
                        acts.push(dp.param.createAddKeyframeAction(kf));
                      }
                      fr.keyframed++;
                    } else {
                      acts.push(dp.param.createSetValueAction(dp.param.createKeyframe(revive(sp.v)), true));
                      fr.set++;
                    }
                  } catch (e) {
                    if (isStale(e)) throw e; // aborta e repete a transação inteira com objetos novos
                    fr.errors.push(`${sp.name}: ${e && e.message ? e.message : e}`);
                  }
                }
                return acts;
              });
              row.effects.push(fr);
            }
          } catch (e) {
            row.error = String(e && e.message ? e.message : e);
          }
          results.push(row);
        }
        return {
          sequence: seq.name,
          from: src.name,
          copied: src.effects.map((e) => ({ effect: e.displayName, matchName: e.matchName, skipped_params: e.params.filter((x) => x.skip).map((x) => x.name) })),
          to: results,
        };
      },
    },

    caption_prepare: {
      // 1ª metade de create_captions_from_srt: checa a liberação, importa o .srt (bin LEGENDAS) e confirma que
      // o projeto é o ATIVO (a faixa de legenda só pode ser criada pelo ExtendScript, que só vê o projeto ativo).
      run: async (a) => {
        const p = await getProject(a.project_path);
        const seq = await getSequence(p, a.sequence);
        const active = await ppro.Project.getActiveProject();
        if (!active || String(active.path).toLowerCase() !== String(p.path).toLowerCase()) {
          throw new Error(`a legenda só pode ser criada no projeto ATIVO (ativo agora: ${active && active.path}); ative ${p.path} e tente de novo`);
        }
        await requireWrite(p, `criar faixa de legenda a partir de ${String(a.srt_path).split("/").pop()}`);
        const binName = a.bin || "LEGENDAS";
        let item = null;
        const all = await walk(await p.getRootItem(), "", true, []);
        for (const x of all.filter((x) => x.kind === "clip")) {
          try {
            const mp = await ppro.ClipProjectItem.cast(x.item).getMediaFilePath();
            if (mp && mp.toLowerCase() === String(a.srt_path).toLowerCase()) { item = x; break; }
          } catch (e) {}
        }
        if (!item) {
          const bin = await findBin(p, binName, true);
          const ok = await p.importFiles([a.srt_path], true, bin, false);
          if (!ok) throw new Error(`o Premiere não importou ${a.srt_path}`);
        }
        const captionTracks = await seq.getCaptionTrackCount();
        return { project: p.path, sequence: seq.name, sequence_guid: gstr(seq.guid), srt: a.srt_path, caption_tracks_before: captionTracks, imported: !item };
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
  });
};
