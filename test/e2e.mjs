#!/usr/bin/env node
// Teste ponta a ponta via MCP (o mesmo caminho que o Claude Code usa).
// Cria um projeto de TESTE novo, monta uma sequência 9:16 com 3 clipes cortados, 1 punch-in,
// 1 MOGRT com texto trocado, música a -21 dB, marcador, exporta 1 quadro e salva.
// Pré-requisitos: painel "Claude Bridge" aberto no Premiere; mídia em test/media (make_test_media.py).

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MEDIA = path.join(ROOT, "test", "media");
const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
const OUT = path.join(ROOT, "test", "out", `run_${stamp}`);
const PROJECT = path.join(OUT, `TESTE_bridge_${stamp}.prproj`);
const MOGRT =
  process.env.E2E_MOGRT ||
  "/Volumes/SSD_CACHE_Macmini-01/SOFTS/Adobe Premiere Pro 2026/Adobe Premiere Pro 2026.app/Contents/Essential Graphics/Basic Title.mogrt";
const NEW_TEXT = "TESTE CLAUDE BRIDGE";
fs.mkdirSync(OUT, { recursive: true });

const report = { project: PROJECT, steps: [], checks: [] };
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(ROOT, "server", "index.mjs")],
  env: { ...process.env, PPRO_BRIDGE_LOG: path.join(OUT, "server.log") },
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
    "export_frame", "save_project",
  ].every((t) => tools.includes(t)), tools.length);

  const st = (await call("bridge_status")).json;
  check("painel conectado", st.panelConnected, st.panel?.hostVersion);
  if (!st.panelConnected) throw new Error("abra o painel Claude Bridge no Premiere");

  const before = (await call("list_projects")).json;
  report.projects_before = before;

  await call("create_project", { path: PROJECT });
  const info0 = (await call("get_project_info", { project_path: PROJECT })).json;
  check("projeto de teste criado e liberado", info0.write_granted && info0.path === PROJECT, info0.path);

  const imp = (await call("import_media", { project_path: PROJECT, items: [{ path: MEDIA, bin: "MIDIA_TESTE" }] })).json;
  check("import ok", imp.groups.every((g) => g.ok), imp.groups);
  const items = (await call("list_items", { project_path: PROJECT })).json;
  const clips = items.items.filter((i) => i.kind === "clip");
  check("4 mídias no bin MIDIA_TESTE", clips.filter((c) => c.path.startsWith("MIDIA_TESTE/")).length === 4, clips.map((c) => c.path));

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

  const mg = (await call("import_mogrt", { project_path: PROJECT, sequence: "TESTE_9x16", mogrt_path: MOGRT, time: 2.5, video_track: 2, audio_track: 3, duration: 3 })).json;
  report.mogrt = mg;
  const insp = (await call("inspect_clip", { project_path: PROJECT, sequence: "TESTE_9x16", track: 2, clip_index: 0 })).json;
  report.mogrt_params = insp;
  // escolhe o primeiro parâmetro de texto (valor string JSON ou MogrtText)
  let textParam = null;
  for (const c of insp.components) for (const p of c.params) {
    if (!textParam && typeof p.value === "string" && /textEditValue|"mText|fontEditValue/.test(p.value)) textParam = p.name;
  }
  if (!textParam) for (const c of insp.components) for (const p of c.params) {
    if (!textParam && /text|título|title/i.test(p.name) && c.matchName !== "AE.ADBE Motion") textParam = p.name;
  }
  check("parâmetro de texto do MOGRT encontrado", !!textParam, textParam);
  const mt = (await call("set_mogrt_text", { project_path: PROJECT, sequence: "TESTE_9x16", track: 2, clip_index: 0, texts: { [textParam]: NEW_TEXT } })).json;
  report.mogrt_text = mt;
  check("texto do MOGRT trocado", mt.results.every((r) => r.ok) && JSON.stringify(mt.results).includes(NEW_TEXT), mt.results);

  const total = placed.end;
  await call("place_clips", { project_path: PROJECT, sequence: "TESTE_9x16", video_track: 3, audio_track: 2, clips: [{ item: "music.wav", in: 0, out: total }] });
  const vol = (await call("set_audio_level", { project_path: PROJECT, sequence: "TESTE_9x16", track: 2, db: -21 })).json;
  check("música a -21 dB", vol.clips.every((c) => c.db_now !== null && Math.abs(c.db_now + 21) < 0.1), vol.clips);

  await call("add_marker", { project_path: PROJECT, sequence: "TESTE_9x16", time: 2.5, name: "PUNCH-IN", comment: "teste da ponte" });

  const sinfo = (await call("get_sequence_info", { project_path: PROJECT, sequence: "TESTE_9x16" })).json;
  report.sequence = sinfo;
  const v1 = sinfo.video_tracks[0].clips;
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
