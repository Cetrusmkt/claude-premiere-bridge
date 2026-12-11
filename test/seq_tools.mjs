// Teste das ferramentas de sequência (duplicate/rename/delete, faixas de legenda) num projeto TESTE novo.
// Uso: node test/seq_tools.mjs   (precisa do painel conectado; fecha o projeto TESTE no fim)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
const OUT = path.join(ROOT, "test", "out", `seq_${stamp}`);
const PROJECT = path.join(OUT, `TESTE_seq_${stamp}.prproj`);
const MEDIA = path.join(ROOT, "test", "media");
fs.mkdirSync(OUT, { recursive: true });

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(ROOT, "server", "index.mjs")],
  env: { ...process.env, PPRO_BRIDGE_LOG: path.join(OUT, "server.log") },
  stderr: "ignore",
});
const client = new Client({ name: "seq-test", version: "0.1.0" });
await client.connect(transport);

async function call(name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.find((c) => c.type === "text")?.text || "";
  console.log(`${r.isError ? "✗" : "✓"} ${name}`);
  if (r.isError) throw new Error(`${name}: ${text}`);
  try { return JSON.parse(text); } catch { return text; }
}
let fails = 0;
function check(name, cond, detail) {
  if (!cond) fails++;
  console.log(`  ${cond ? "OK  " : "FALHA"} ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
}
const clipsOf = (info) => info.video_tracks.flatMap((t) => t.clips.map((c) => `${t.track}:${c.name}@${c.start}`));

let created = false;
try {
  const tools = (await client.listTools()).tools.map((t) => t.name);
  check("ferramentas registradas", ["duplicate_sequence", "rename_sequence", "delete_sequence", "list_caption_tracks", "set_caption_track_enabled"].every((t) => tools.includes(t)));

  await call("create_project", { path: PROJECT });
  created = true;
  await call("import_media", { project_path: PROJECT, items: [{ path: MEDIA, bin: "MIDIA" }] });
  await call("create_sequence", { project_path: PROJECT, name: "SEQ_A", format: "9:16" });
  await call("place_clips", {
    project_path: PROJECT, sequence: "SEQ_A", start_at: 0, video_track: 1, audio_track: 1,
    clips: [{ item: "clip_A.mov", in: 1, out: 3 }, { item: "clip_B.mov", in: 2, out: 4 }],
  });
  await call("set_clip_transform", { project_path: PROJECT, sequence: "SEQ_A", track: 1, clip_index: 1, scale: 125 });

  // nome com quebra de linha no fim, como na sequência real do ADS 01
  const ren = await call("rename_sequence", { project_path: PROJECT, sequence: "SEQ_A", new_name: "SEQ_A\n" });
  check("rename_sequence aplica o nome", ren.name === "SEQ_A\n", ren);

  const dup = await call("duplicate_sequence", { project_path: PROJECT, sequence: "SEQ_A", new_name: "SEQ_B" });
  check("duplicate_sequence devolve nome e GUID novos", dup.name === "SEQ_B" && dup.guid && dup.guid !== dup.source_guid, dup);

  const a = await call("get_sequence_info", { project_path: PROJECT, sequence: dup.source_guid });
  const b = await call("get_sequence_info", { project_path: PROJECT, sequence: "SEQ_B" });
  check("cópia tem os mesmos clipes", JSON.stringify(clipsOf(a)) === JSON.stringify(clipsOf(b)), { a: clipsOf(a), b: clipsOf(b) });
  const tA = await call("inspect_clip", { project_path: PROJECT, sequence: dup.source_guid, track: 1, clip_index: 1 });
  const tB = await call("inspect_clip", { project_path: PROJECT, sequence: "SEQ_B", track: 1, clip_index: 1 });
  const scale = (x) => JSON.stringify(x).match(/"name":"Scale","value":([\d.]+)/)?.[1];
  check("cópia mantém o efeito (Scale 125)", scale(tA) === scale(tB) && Number(scale(tB)) === 125, { a: scale(tA), b: scale(tB) });

  const caps = await call("list_caption_tracks", { project_path: PROJECT, sequence: "SEQ_B" });
  check("list_caption_tracks responde", Array.isArray(caps.caption_tracks), caps);

  const del = await call("delete_sequence", { project_path: PROJECT, sequence: "SEQ_B" });
  const info = await call("get_project_info", { project_path: PROJECT });
  check("delete_sequence apaga a cópia (sem perguntar, criada pela ponte)", del.deleted && !info.sequences.some((s) => s.name === "SEQ_B"), info.sequences.map((s) => s.name));
} catch (e) {
  fails++;
  console.error("ERRO:", e.message);
} finally {
  if (created) {
    try { await call("close_project", { project_path: PROJECT }); } catch (e) { console.error("não fechou o projeto TESTE:", e.message); fails++; }
  }
  await client.close();
}
console.log(fails ? `\n${fails} falha(s)` : "\ntudo OK");
process.exit(fails ? 1 : 0);
