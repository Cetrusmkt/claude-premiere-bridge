// Teste de trim_clip (estender/encurtar na timeline), apply_effect e copy_clip_effects num projeto TESTE novo.
// Uso: node test/clip_fx.mjs   (precisa do painel conectado; fecha o projeto TESTE no fim)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
const OUT = path.join(ROOT, "test", "out", `fx_${stamp}`);
const PROJECT = path.join(OUT, `TESTE_fx_${stamp}.prproj`);
const MEDIA = path.join(ROOT, "test", "media");
fs.mkdirSync(OUT, { recursive: true });

const client = new Client({ name: "fx-test", version: "0.1.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, "server", "index.mjs")],
    env: { ...process.env, PPRO_BRIDGE_DEBUG: "1", PPRO_BRIDGE_LOG: path.join(OUT, "server.log") },
    stderr: "ignore",
  })
);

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
const S = { project_path: PROJECT, sequence: "SEQ" };
const dsParams = async (track, clip_index) => {
  const r = await call("inspect_clip", { ...S, track, clip_index });
  const ds = r.components.filter((c) => c.matchName === "AE.ADBE Drop Shadow");
  return { count: ds.length, p: ds.length ? Object.fromEntries(ds[ds.length - 1].params.map((x) => [x.name, { v: x.value, tv: x.time_varying }])) : null };
};

let created = false;
try {
  const tools = (await client.listTools()).tools.map((t) => t.name);
  check("ferramentas registradas", ["trim_clip", "apply_effect", "copy_clip_effects"].every((t) => tools.includes(t)));

  await call("create_project", { path: PROJECT });
  created = true;
  await call("import_media", { project_path: PROJECT, items: [{ path: MEDIA, bin: "MIDIA" }] });
  await call("create_sequence", { project_path: PROJECT, name: "SEQ", format: "9:16" });
  await call("place_clips", { ...S, start_at: 0, video_track: 1, audio_track: 1, clips: [{ item: "clip_A.mov", in: 1, out: 3 }, { item: "clip_B.mov", in: 2, out: 4 }] });
  await call("place_clips", { ...S, start_at: 0, video_track: 2, audio_track: 2, clips: [{ item: "clip_C.mov", in: 0, out: 1.5 }] });

  // 1) trim_clip: estende o fim do clipe na timeline (o caso do Adjustment Layer de 30 s → 46 s) e encurta de novo
  const ext = await call("trim_clip", { ...S, track: 2, clip_index: 0, end: 4.0 });
  const v = ext.clips.find((c) => c.media && /clip_C/.test(c.media)) || ext.clips[0];
  check("trim_clip estende o fim na timeline", Math.abs(v.end - 4.0) < 0.05 && v.start === 0, ext.clips);
  const shr = await call("trim_clip", { ...S, track: 2, clip_index: 0, start: 0.5, end: 3.0 });
  check("trim_clip encurta início e fim", Math.abs(shr.clips[0].start - 0.5) < 0.05 && Math.abs(shr.clips[0].end - 3.0) < 0.05, shr.clips);

  // 2) apply_effect: Drop Shadow com os valores dos GFX_Hooks
  const ap = await call("apply_effect", { ...S, track: 2, clip_index: 0, effect: "drop_shadow", params: { Opacity: 191.25, Direction: 135, Distance: 5, Softness: 15 } });
  check("apply_effect aplica Drop Shadow", ap.applied[0].params.every((x) => x.ok), ap.applied[0].params);
  const src = await dsParams(2, 0);
  check("origem com Opacity 191.25 / Softness 15", src.p && src.p.Opacity.v === 191.25 && src.p.Softness.v === 15, src.p);

  // keyframes em Distance na origem (para testar a cópia de keyframes)
  // Montagem do teste (não é o produto): repete se o Premiere invalidar os objetos entre as duas transações.
  for (let attempt = 1; ; attempt++) {
    try {
  await call("debug_eval", {
    code: `const p = await h.getProject(${JSON.stringify(PROJECT)}); const seq = await h.getSequence(p, "SEQ");
      const it = (await h.trackItems(seq, "video", 2))[0]; const inS = h.ticksToSec(await it.getInPoint());
      const c = (await h.components(await it.getComponentChain())).find((x) => x.matchName === "AE.ADBE Drop Shadow");
      const d = c.params.find((x) => x.name === "Distance").param;
      h.tx(p, "tv", () => [d.createSetTimeVaryingAction(true)]);
      const c2 = (await h.components(await ((await h.trackItems(seq, "video", 2))[0]).getComponentChain())).find((x) => x.matchName === "AE.ADBE Drop Shadow");
      const d2 = c2.params.find((x) => x.name === "Distance").param;
      h.tx(p, "kf", () => { const a = d2.createKeyframe(5); a.position = h.tt(inS + 0.2); const b = d2.createKeyframe(20); b.position = h.tt(inS + 1.0); return [d2.createAddKeyframeAction(a), d2.createAddKeyframeAction(b)]; });
      return true;`,
  });
      break;
    } catch (e) {
      if (!/no longer valid/i.test(String(e.message)) || attempt >= 5) throw e;
      console.log(`  (montagem: objeto inválido, tentativa ${attempt + 1})`);
    }
  }

  // 3) copy_clip_effects: V2 → os dois clipes da V1
  const cp = await call("copy_clip_effects", { ...S, from: { track: 2, clip_index: 0 }, to: [{ track: 1, clip_index: 0 }, { track: 1, clip_index: 1 }], effects: ["Drop Shadow"] });
  check("copy_clip_effects sem erros", cp.to.every((t) => !t.error && t.effects.every((e) => !e.errors.length)), cp);
  for (const i of [0, 1]) {
    const d = await dsParams(1, i);
    check(`V1 clipe ${i}: Drop Shadow copiado com valores`, d.count === 1 && d.p.Opacity.v === 191.25 && d.p.Softness.v === 15 && d.p.Direction.v === 135, d.p);
    check(`V1 clipe ${i}: Distance com keyframes`, d.p && d.p.Distance.tv === true, d.p && d.p.Distance);
  }
  // 4) de novo: reuse não duplica o efeito
  await call("copy_clip_effects", { ...S, from: { track: 2, clip_index: 0 }, to: [{ track: 1, clip_index: 0 }] });
  const again = await dsParams(1, 0);
  check("reuse não duplica o efeito", again.count === 1, again.count);

  await call("export_frame", { ...S, time: 1.0, out_path: path.join(OUT, "frame_1s.png"), scale: 0.25 });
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
