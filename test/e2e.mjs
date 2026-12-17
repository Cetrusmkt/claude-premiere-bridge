#!/usr/bin/env node
// Teste ponta a ponta via MCP (o mesmo caminho que o Claude Code usa).
// 1) Monta um TEMPLATE de teste (projeto novo com a sequência MASTER_9x16) numa pasta _TEMPLATES própria do teste,
//    liberada só para este servidor (PPRO_BRIDGE_TEMPLATE_DIRS), e cria o projeto de TESTE com
//    create_project_from_template (sem clique). Confere as recusas (template fora da allowlist, destino existente).
// 2) Monta uma sequência 9:16 com 3 clipes cortados (o clip_C tem TC 01:00:00:00 e o quadro é conferido pela cor),
//    punch-in, rotação, MOGRT com texto trocado, efeitos (Lumetri, Drop Shadow, Warp), música a -21 dB, marcador,
//    mover/aparar/remover clipe com áudio vinculado, legenda a partir de SRT, exporta quadros e salva.
// Pré-requisitos: painel "Claude Bridge" aberto no Premiere; mídia em test/media (make_test_media.py).

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPng, medianColor } from "./png.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MEDIA = path.join(ROOT, "test", "media");
const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
const OUT = path.join(ROOT, "test", "out", `run_${stamp}`);
const PROJECT = path.join(OUT, `TESTE_bridge_${stamp}.prproj`);
const TEMPLATES = path.join(OUT, "_TEMPLATES");
const TEMPLATE = path.join(TEMPLATES, "TEMPLATE_9x16.prproj");
const MOGRT =
  process.env.E2E_MOGRT ||
  // MOGRT do After Effects (mesmo tipo dos templates da marca, .aegraphic), que vem com o Premiere
  "/Volumes/SSD_CACHE_Macmini-01/SOFTS/Adobe Premiere Pro 2026/Adobe Premiere Pro 2026.app/Contents/Essential Graphics/[AE] Sports Package/Sports Lower Third Side.mogrt";
const TEXT_PARAM = process.env.E2E_TEXT_PARAM || "Title";
const NEW_TEXT = "TESTE CLAUDE BRIDGE";
fs.mkdirSync(OUT, { recursive: true });

const report = { project: PROJECT, steps: [], checks: [] };
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(ROOT, "server", "index.mjs")],
  env: { ...process.env, PPRO_BRIDGE_LOG: path.join(OUT, "server.log"), PPRO_BRIDGE_TEMPLATE_DIRS: TEMPLATES },
  stderr: "ignore",
});
const client = new Client({ name: "e2e", version: "0.1.0" });
await client.connect(transport);

async function call(name, args = {}) {
  const t0 = Date.now();
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.find((c) => c.type === "text")?.text || "";
  const ms = Date.now() - t0;
  report.steps.push({ tool: name, ms, isError: !!r.isError, out: text.slice(0, 2000) });
  console.log(`${r.isError ? "✗" : "✓"} ${name} (${ms} ms)`);
  if (r.isError) throw new Error(`${name}: ${text}`);
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { json, raw: r };
}
async function callFails(name, args, pattern) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.find((c) => c.type === "text")?.text || "";
  report.steps.push({ tool: name, expectedError: true, isError: !!r.isError, out: text.slice(0, 500) });
  console.log(`${r.isError ? "✓ (recusou)" : "✗ (aceitou!)"} ${name}`);
  return !!r.isError && (!pattern || pattern.test(text));
}
const near = (a, b, tol = 0.05) => Math.abs(Number(a) - Number(b)) < tol;
/** Cor dominante de um PNG: "red" | "green" | "blue" | "other" (cores do make_test_media.py). */
function dominant(file) {
  const [r, g, b] = medianColor(readPng(file));
  if (b > 120 && b > r + 60 && b > g + 60) return { color: "blue", rgb: [r, g, b] };
  if (r > 120 && r > g + 60 && r > b + 60) return { color: "red", rgb: [r, g, b] };
  if (g > 100 && g > r + 40 && g > b + 40) return { color: "green", rgb: [r, g, b] };
  return { color: "other", rgb: [r, g, b] };
}
function check(name, cond, detail) {
  report.checks.push({ name, ok: !!cond, detail });
  console.log(`  ${cond ? "OK  " : "FALHA"} ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
}

let exitCode = 0;
try {
  const tools = (await client.listTools()).tools.map((t) => t.name);
  check("ferramentas MVP registradas", [
    "get_project_info", "open_project", "list_items", "import_media", "create_sequence", "set_active_sequence",
    "place_clips", "set_clip_transform", "import_mogrt", "set_mogrt_text", "set_audio_level", "add_marker",
    "export_frame", "save_project", "create_project_from_template", "move_clip", "trim_clip", "remove_clips",
    "list_effects", "apply_effect", "create_captions_from_srt",
  ].every((t) => tools.includes(t)), tools.length);

  const st = (await call("bridge_status")).json;
  check("painel conectado", st.panelConnected, st.panel?.hostVersion);
  if (!st.panelConnected) throw new Error("abra o painel Claude Bridge no Premiere");

  const before = (await call("list_projects")).json;
  report.projects_before = before;

  // ---- template de teste (fica numa _TEMPLATES própria do teste) ----
  await call("create_project", { path: TEMPLATE });
  await call("create_sequence", { project_path: TEMPLATE, name: "MASTER_9x16", format: "9:16", bin: "SEQUENCIAS" });
  await call("save_project", { project_path: TEMPLATE });
  await call("close_project", { project_path: TEMPLATE, save: true });

  // recusas
  const outside = path.join(OUT, "fora_da_allowlist.prproj");
  fs.copyFileSync(TEMPLATE, outside);
  check("recusa template fora da allowlist", await callFails("create_project_from_template", { template_path: outside, path: path.join(OUT, "x1.prproj") }, /fora das pastas liberadas/));
  check("recusa destino que já existe", await callFails("create_project_from_template", { template_path: TEMPLATE, path: outside }, /já existe/));
  check("recusa destino dentro da pasta de templates", await callFails("create_project_from_template", { template_path: TEMPLATE, path: path.join(TEMPLATES, "copia.prproj") }, /pasta de templates/));
  check("nenhuma cópia criada nas recusas", !fs.existsSync(path.join(OUT, "x1.prproj")) && !fs.existsSync(path.join(TEMPLATES, "copia.prproj")));

  const fromTpl = (await call("create_project_from_template", { template_path: TEMPLATE, path: PROJECT })).json;
  report.from_template = fromTpl;
  check("cópia do template aberta e liberada sem clique", fromTpl.write_granted && fs.existsSync(PROJECT), fromTpl);
  check("cópia traz a sequência do template", (fromTpl.sequences || []).some((n) => n === "MASTER_9x16"), fromTpl.sequences);
  const info0 = (await call("get_project_info", { project_path: PROJECT })).json;
  check("projeto de teste liberado", info0.write_granted && info0.path === PROJECT, info0.path);

  const imp = (await call("import_media", { project_path: PROJECT, items: [{ path: MEDIA, bin: "MIDIA_TESTE" }] })).json;
  check("import ok", imp.groups.every((g) => g.ok), imp.groups);
  const items = (await call("list_items", { project_path: PROJECT })).json;
  const clips = items.items.filter((i) => i.kind === "clip");
  check("4 mídias no bin MIDIA_TESTE", clips.filter((c) => c.path.startsWith("MIDIA_TESTE/") && !c.path.endsWith(".srt")).length === 4, clips.map((c) => c.path));

  const seq = (await call("create_sequence", { project_path: PROJECT, name: "TESTE_9x16", format: "9:16" })).json;
  check("sequência 2160x3840 23,976", seq.width === 2160 && seq.height === 3840 && Math.abs(seq.fps - 23.976) < 0.01, seq);
  await call("set_active_sequence", { project_path: PROJECT, sequence: "TESTE_9x16" });

  const placed = (await call("place_clips", {
    project_path: PROJECT, sequence: "TESTE_9x16", start_at: 0, video_track: 1, audio_track: 1,
    clips: [
      { item: "clip_A.mov", in: 1.0, out: 3.5 },
      { item: "clip_B.mov", in: 2.0, out: 4.0 },
      { item: "clip_C.mov", in: 0.5, out: 3.0 },
    ],
  })).json;
  report.placed = placed;

  await call("set_clip_transform", { project_path: PROJECT, sequence: "TESTE_9x16", track: 1, clip_index: 1, scale: 125, position: [1080, 1800] });
  const rot = (await call("set_clip_transform", { project_path: PROJECT, sequence: "TESTE_9x16", track: 1, clip_index: 0, rotation: 90 })).json;
  check("rotação 90° no 1º clipe", near(rot.rotation_now, 90, 0.01), rot.rotation_now);

  // mídia com timecode != 0 (clip_C, TC 01:00:00:00): in=0.5 é 0,5 s depois do 1º quadro do arquivo
  const cInfo = placed.placed[2];
  const fC = path.join(OUT, "frame_clipC.png");
  await call("export_frame", { project_path: PROJECT, sequence: "TESTE_9x16", time: cInfo.timeline_start + 1.0, out_path: fC, scale: 0.1, return_image: false });
  const domC = dominant(fC);
  check("clip_C (TC 01:00:00:00) aparece no quadro (azul), sem quadro vazio", domC.color === "blue", domC);

  const mg = (await call("import_mogrt", { project_path: PROJECT, sequence: "TESTE_9x16", mogrt_path: MOGRT, time: 2.5, video_track: 2, audio_track: 3, duration: 3 })).json;
  report.mogrt = mg;
  const textParam = TEXT_PARAM;
  check("Graphic Parameters do MOGRT disponíveis", (mg.graphic_params || []).includes(textParam), mg.graphic_params);
  const mt = (await call("set_mogrt_text", { project_path: PROJECT, sequence: "TESTE_9x16", track: 2, clip_index: 0, texts: { [textParam]: NEW_TEXT } })).json;
  report.mogrt_text = mt;
  check("texto do MOGRT trocado", mt.results.every((r) => r.ok) && JSON.stringify(mt.results).includes(NEW_TEXT), mt.results);

  // efeitos
  const lum = (await call("apply_effect", { project_path: PROJECT, sequence: "TESTE_9x16", track: 1, clip_index: 0, effect: "lumetri", params: { Exposure: 0.5, Saturation: 120 } })).json;
  const lp = lum.applied[0].params;
  check("Lumetri aplicado (Exposure 0.5, Saturation 120)", lum.applied[0].added && lp.every((x) => x.ok) && near(lp[0].now, 0.5, 0.001) && near(lp[1].now, 120, 0.01), lp);
  const lum2 = (await call("apply_effect", { project_path: PROJECT, sequence: "TESTE_9x16", track: 1, clip_index: 0, effect: "lumetri", params: { Exposure: 0.25 } })).json;
  check("reaplicar Lumetri ajusta sem duplicar", !lum2.applied[0].added && near(lum2.applied[0].params[0].now, 0.25, 0.001), lum2.applied[0]);
  const ds = (await call("apply_effect", { project_path: PROJECT, sequence: "TESTE_9x16", track: 2, clip_index: 0, effect: "drop_shadow", params: { Distance: 20, Opacity: 200, Softness: 30, "Shadow Color": [0, 0, 0] } })).json;
  const dsp = ds.applied[0].params;
  check("Drop Shadow no MOGRT (Distance/Opacity/Softness)", dsp.filter((x) => x.param !== "Shadow Color").every((x) => x.ok) && near(dsp[0].now, 20, 0.01), dsp);
  report.shadow_color = dsp.find((x) => x.param === "Shadow Color");
  const warp = (await call("apply_effect", { project_path: PROJECT, sequence: "TESTE_9x16", track: 1, clip_index: 1, effect: "warp_stabilizer", params: { Smoothness: 20 } })).json;
  check("Warp Stabilizer aplicado (Smoothness 20)", warp.applied[0].added && near(warp.applied[0].params[0].now, 20, 0.01), warp.applied[0]);
  const insA = (await call("inspect_clip", { project_path: PROJECT, sequence: "TESTE_9x16", track: 1, clip_index: 0 })).json;
  check("cadeia do 1º clipe tem Lumetri uma vez", insA.components.filter((c) => c.matchName === "AE.ADBE Lumetri").length === 1, insA.components.map((c) => c.matchName));

  const total = placed.end;
  await call("place_clips", { project_path: PROJECT, sequence: "TESTE_9x16", video_track: 3, audio_track: 2, clips: [{ item: "music.wav", in: 0, out: total }] });
  const vol = (await call("set_audio_level", { project_path: PROJECT, sequence: "TESTE_9x16", track: 2, db: -21 })).json;
  check("música a -21 dB", vol.clips.every((c) => c.db_now !== null && Math.abs(c.db_now + 21) < 0.1), vol.clips);

  await call("add_marker", { project_path: PROJECT, sequence: "TESTE_9x16", time: 2.5, name: "PUNCH-IN", comment: "teste da ponte" });

  // mover / aparar / remover (V3 + A4 vinculados; a V3 só tem a música, que é só áudio)
  const after4 = total + 1;
  await call("place_clips", { project_path: PROJECT, sequence: "TESTE_9x16", video_track: 3, audio_track: 4, clips: [{ item: "clip_A.mov", in: 0, out: 2, start: after4 }] });
  const mv = (await call("move_clip", { project_path: PROJECT, sequence: "TESTE_9x16", track: 3, clip_index: 0, to: after4 + 1 })).json;
  check("move_clip leva vídeo e áudio vinculado", mv.moved === 2 && mv.clips.every((c) => near(c.start, after4 + 1)), mv.clips);
  const mvo = (await call("move_clip", { project_path: PROJECT, sequence: "TESTE_9x16", track: 3, clip_index: 0, offset: -0.5 })).json;
  check("move_clip com offset negativo", mvo.clips.every((c) => near(c.start, after4 + 0.5)), mvo.clips);
  const tr = (await call("trim_clip", { project_path: PROJECT, sequence: "TESTE_9x16", track: 3, clip_index: 0, start: after4 + 1, end: after4 + 2 })).json;
  check("trim_clip apara cabeça e cauda (in acompanha)", tr.trimmed === 2 && tr.clips.every((c) => near(c.start, after4 + 1) && near(c.end, after4 + 2) && near(c.in, 0.5)), tr.clips);
  const rm = (await call("remove_clips", { project_path: PROJECT, sequence: "TESTE_9x16", track: 3, clip_indexes: [0] })).json;
  const s4 = (await call("get_sequence_info", { project_path: PROJECT, sequence: "TESTE_9x16" })).json;
  check("remove_clips remove vídeo e áudio vinculado", rm.removed === 2 && s4.video_tracks[2].clips.length === 0 && s4.audio_tracks[3].clips.length === 0, rm.clips);
  check("remove_clips não mexe nos outros clipes", s4.video_tracks[0].clips.length === 3 && s4.audio_tracks[1].clips.length === 1, s4.video_tracks.map((t) => t.clips.length));

  // legenda a partir de SRT
  const srt = path.join(OUT, "legenda_teste.srt");
  fs.writeFileSync(srt, "1\n00:00:00,500 --> 00:00:02,000\nPrimeira legenda\n\n2\n00:00:02,500 --> 00:00:04,000\nSegunda legenda\n");
  const cap = (await call("create_captions_from_srt", { project_path: PROJECT, sequence: "TESTE_9x16", srt_path: srt })).json;
  report.captions = cap;
  check("faixa de legenda criada com 2 itens", cap.caption_tracks.length === 1 && cap.caption_tracks[0].items === 2, cap.caption_tracks);

  const sinfo = (await call("get_sequence_info", { project_path: PROJECT, sequence: "TESTE_9x16" })).json;
  report.sequence = sinfo;
  const v1 = sinfo.video_tracks[0].clips;
  check("clip_C: in 0,5 s relativo ao início do arquivo (não ao TC)", near(v1[2].in, 0.5), v1[2]);
  check("V1 com 3 clipes encostados", v1.length === 3 && Math.abs(v1[0].end - v1[1].start) < 0.05 && Math.abs(v1[1].end - v1[2].start) < 0.05, v1);
  check("cortes respeitam in/out (±1 quadro)", Math.abs(v1[0].end - v1[0].start - 2.5) < 0.05 && Math.abs(v1[1].end - v1[1].start - 2.0) < 0.05 && Math.abs(v1[2].end - v1[2].start - 2.5) < 0.05, v1.map((c) => [c.start, c.end]));
  check("MOGRT na V2", sinfo.video_tracks[1].clips.length === 1, sinfo.video_tracks[1].clips);
  check("música na A2", sinfo.audio_tracks[1].clips.length === 1, sinfo.audio_tracks[1].clips);

  const insV1 = (await call("inspect_clip", { project_path: PROJECT, sequence: "TESTE_9x16", track: 1, clip_index: 1 })).json;
  const motion = insV1.components.find((c) => c.matchName === "AE.ADBE Motion");
  const scale = motion?.params.find((p) => p.name === "Scale")?.value;
  check("punch-in (escala 125) no 2º clipe", Math.abs(Number(scale) - 125) < 0.01, scale);

  const frame = path.join(OUT, "frame_3s.png");
  const ex = await call("export_frame", { project_path: PROJECT, sequence: "TESTE_9x16", time: 3.0, out_path: frame, scale: 0.25 });
  check("PNG exportado", fs.existsSync(frame) && fs.statSync(frame).size > 1000, fs.existsSync(frame) ? fs.statSync(frame).size : 0);
  check("imagem devolvida ao Claude", ex.raw.content.some((c) => c.type === "image"));

  const sv = (await call("save_project", { project_path: PROJECT })).json;
  check("projeto salvo", sv.saved && fs.existsSync(PROJECT), PROJECT);

  const after = (await call("list_projects")).json;
  const untouched = before.filter((p) => p.path !== PROJECT);
  check("projetos do usuário continuam abertos", untouched.every((u) => after.some((a) => a.path === u.path)), untouched.map((u) => u.name));

  // Fecha o projeto de teste para não disputar o projeto ativo com outras sessões/plugins.
  if (process.env.E2E_KEEP_OPEN !== "1") {
    const cl = (await call("close_project", { project_path: PROJECT, save: true })).json;
    const final = (await call("list_projects")).json;
    check("projeto TESTE fechado", cl.closed !== false && !final.some((p) => p.path === PROJECT), final.map((p) => p.name));
  }
} catch (e) {
  exitCode = 1;
  report.error = String(e.message || e);
  console.error("ERRO:", report.error);
} finally {
  report.passed = report.checks.filter((c) => c.ok).length;
  report.failed = report.checks.filter((c) => !c.ok).length;
  fs.writeFileSync(path.join(OUT, "e2e_report.json"), JSON.stringify(report, null, 2));
  console.log(`\n${report.passed} ok, ${report.failed} falha(s). Relatório: ${path.join(OUT, "e2e_report.json")}`);
  await client.close();
  process.exit(exitCode || (report.failed ? 1 : 0));
}
