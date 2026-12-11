#!/usr/bin/env node
// Servidor MCP (stdio) que controla o Adobe Premiere Pro através do painel UXP "Claude Bridge".
// Tudo local: MCP via stdio com o Claude Code, WebSocket em 127.0.0.1 com o painel.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hub } from "./hub.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HANDLERS = path.join(ROOT, "uxp-plugin", "handlers.js");
const PRESETS = path.join(ROOT, "presets");
const DEBUG = process.env.PPRO_BRIDGE_DEBUG === "1";
const LOG_FILE = process.env.PPRO_BRIDGE_LOG || path.join(ROOT, "bridge.log");

function log(text) {
  const line = `${new Date().toISOString()} [${process.pid}] ${text}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch {}
  process.stderr.write(line);
}

const hub = new Hub({ handlersPath: HANDLERS, log });

const MEDIA_EXT = new Set([
  ".mov", ".mp4", ".m4v", ".mxf", ".avi", ".mts", ".m2ts", ".mkv", ".webm",
  ".wav", ".mp3", ".aif", ".aiff", ".m4a", ".aac", ".flac",
  ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".psd", ".gif", ".exr", ".dpx",
]);

const PRESET_BY_FORMAT = {
  "9:16": path.join(PRESETS, "Vertical 2160x3840 23.976.sqpreset"),
  "16:9": path.join(PRESETS, "UHD 3840x2160 23.976.sqpreset"),
};

// ---------- helpers ----------
const ok = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: "text", text: `ERRO: ${e?.message || e}` }] });

async function run(cmd, args, timeoutMs) {
  try {
    return ok(await hub.call(cmd, args, timeoutMs));
  } catch (e) {
    return fail(e);
  }
}

function assertAbs(p, what) {
  if (!p || !path.isAbsolute(p)) throw new Error(`${what} precisa ser um caminho absoluto: ${p}`);
}

/** Expande arquivos/pastas em grupos {bin, files[]} para importação. */
function expandImport(items, recursive) {
  const groups = new Map(); // bin -> files
  const add = (bin, f) => {
    const k = bin || "";
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  };
  const skipped = [];
  const walk = (dir, bin) => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (name.startsWith(".") || name.startsWith("._")) continue;
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) {
        if (recursive) walk(full, bin ? `${bin}/${name}` : name);
      } else if (MEDIA_EXT.has(path.extname(name).toLowerCase())) {
        add(bin, full);
      } else {
        skipped.push(full);
      }
    }
  };
  for (const it of items) {
    assertAbs(it.path, "path");
    if (!fs.existsSync(it.path)) throw new Error(`não existe: ${it.path}`);
    const st = fs.statSync(it.path);
    if (st.isDirectory()) walk(it.path, it.bin ?? path.basename(it.path));
    else add(it.bin ?? "", it.path);
  }
  return { groups: [...groups].map(([bin, files]) => ({ bin, files })), skipped };
}

// ---------- schemas reutilizáveis ----------
const projectPath = z
  .string()
  .optional()
  .describe("Caminho absoluto do .prproj alvo. Omitido = projeto ativo no Premiere.");
const sequenceRef = z
  .string()
  .optional()
  .describe("Nome ou GUID da sequência. Omitido = sequência ativa do projeto.");
const clipRef = {
  track: z.number().int().min(1).describe("Número da faixa como aparece no Premiere (V1 = 1, A2 = 2)."),
  clip_index: z.number().int().min(0).optional().describe("Índice do clipe na faixa (0 = primeiro, por ordem de tempo)."),
  at_time: z.number().optional().describe("Alternativa a clip_index: segundo da timeline dentro do clipe."),
};

// ---------- servidor MCP ----------
const server = new McpServer(
  { name: "premiere-bridge", version: "0.1.0" },
  {
    instructions:
      "Controla o Adobe Premiere Pro local via painel UXP 'Claude Bridge'. Regras: (1) operações de escrita só " +
      "acontecem em projetos liberados; projetos criados por create_project já nascem liberados, os demais pedem " +
      "confirmação no painel do Premiere (o usuário clica Permitir). Nunca tente contornar isso. (2) Tempos em " +
      "segundos (float). Faixas numeradas como no Premiere (V1=1, A1=1). (3) Para conferir o resultado visualmente use export_frame.",
  }
);

server.registerTool(
  "bridge_status",
  { description: "Estado da ponte: se o painel do Premiere está conectado, versões e modo (owner/relay).", inputSchema: {} },
  async () => {
    let ping;
    try {
      ping = await hub.call("ping", {}, 5000);
    } catch (e) {
      ping = `falhou: ${e.message}`;
    }
    // status depois do ping: em modo relay a conexão com a instância dona só existe após a 1ª chamada
    let cepPing;
    try {
      cepPing = await hub.call("version", {}, 5000, "cep");
    } catch (e) {
      cepPing = `indisponível: ${e.message}`;
    }
    const st = hub.status();
    st.ping = ping;
    st.panelConnected = typeof ping === "object" && ping?.pong === true;
    st.extendscript = cepPing;
    st.cepConnected = typeof cepPing === "object" && !!cepPing?.version;
    return ok(st);
  }
);

server.registerTool(
  "list_projects",
  { description: "Lista os projetos abertos no Premiere (nome, caminho, se é o ativo, se está liberado para escrita).", inputSchema: {} },
  async () => run("list_projects", {})
);

server.registerTool(
  "get_project_info",
  {
    description: "Informações do projeto: caminho, sequências (tamanho, fps, duração), sequência ativa e se está liberado para escrita.",
    inputSchema: { project_path: projectPath },
  },
  async (a) => run("get_project_info", a)
);

server.registerTool(
  "create_project",
  {
    description: "Cria um projeto NOVO (.prproj) e o abre no Premiere. Projetos criados aqui ficam liberados para escrita. O arquivo não pode existir.",
    inputSchema: { path: z.string().describe("Caminho absoluto do novo .prproj") },
  },
  async ({ path: p }) => {
    try {
      assertAbs(p, "path");
      if (!p.toLowerCase().endsWith(".prproj")) throw new Error("o caminho deve terminar em .prproj");
      if (fs.existsSync(p)) throw new Error(`já existe: ${p} (use open_project)`);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      return ok(await hub.call("create_project", { path: p }, 120000));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "open_project",
  {
    description: "Abre um .prproj existente no Premiere (pede confirmação no painel se o projeto não estiver liberado).",
    inputSchema: { path: z.string().describe("Caminho absoluto do .prproj") },
  },
  async ({ path: p }) => {
    try {
      assertAbs(p, "path");
      if (!fs.existsSync(p)) throw new Error(`não existe: ${p}`);
      return ok(await hub.call("open_project", { path: p }, 300000));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "close_project",
  {
    description: "Fecha um projeto que foi criado pela ponte (salva antes). Não fecha projetos que o usuário abriu.",
    inputSchema: { project_path: z.string().describe("Caminho absoluto do .prproj"), save: z.boolean().default(true) },
  },
  async (a) => run("close_project", a, 120000)
);

server.registerTool(
  "list_items",
  {
    description: "Lista itens do painel Project (bins, clipes, sequências) com caminho de bin e caminho de mídia.",
    inputSchema: {
      project_path: projectPath,
      bin: z.string().optional().describe("Bin inicial, ex.: 'BRT/CAM A'. Omitido = raiz."),
      recursive: z.boolean().default(true),
    },
  },
  async (a) => run("list_items", a, 120000)
);

server.registerTool(
  "import_media",
  {
    description:
      "Importa arquivos e/ou pastas. Pastas viram bins (subpastas viram sub-bins se recursive). 'bin' força o bin de destino (criado se não existir, aceita 'A/B').",
    inputSchema: {
      project_path: projectPath,
      items: z
        .array(z.object({ path: z.string(), bin: z.string().optional() }))
        .min(1)
        .describe("Arquivos ou pastas (caminhos absolutos)."),
      recursive: z.boolean().default(true),
    },
  },
  async ({ project_path, items, recursive }) => {
    try {
      const { groups, skipped } = expandImport(items, recursive);
      const res = await hub.call("import_media", { project_path, groups }, 600000);
      return ok({ ...res, skipped_non_media: skipped.length, skipped_sample: skipped.slice(0, 10) });
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "create_sequence",
  {
    description: "Cria sequência a partir de preset. format '9:16' = 2160x3840 23,976; '16:9' = 3840x2160 23,976; ou preset_path para um .sqpreset qualquer.",
    inputSchema: {
      project_path: projectPath,
      name: z.string(),
      format: z.enum(["9:16", "16:9"]).optional(),
      preset_path: z.string().optional(),
      bin: z.string().optional().describe("Bin onde a sequência deve ficar (criado se não existir)."),
      make_active: z.boolean().default(true),
    },
  },
  async (a) => {
    try {
      const preset = a.preset_path || PRESET_BY_FORMAT[a.format || "9:16"];
      if (!fs.existsSync(preset)) throw new Error(`preset não encontrado: ${preset}`);
      return ok(await hub.call("create_sequence", { ...a, preset_path: preset }, 120000));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "set_active_sequence",
  {
    description: "Torna uma sequência ativa (abre na timeline).",
    inputSchema: { project_path: projectPath, sequence: z.string().describe("Nome ou GUID") },
  },
  async (a) => run("set_active_sequence", a)
);

server.registerTool(
  "duplicate_sequence",
  {
    description:
      "Duplica uma sequência (clone do Premiere: clipes, efeitos, efeitos de faixa, mixagem/submix e faixas de legenda) e, se pedido, renomeia a cópia. Devolve nome e GUID da cópia.",
    inputSchema: {
      project_path: projectPath,
      sequence: z.string().describe("Nome ou GUID da sequência de origem (espaços/quebra de linha no fim do nome são tolerados)"),
      new_name: z.string().optional().describe("Nome da cópia (padrão do Premiere: '<nome> Copy')"),
    },
  },
  async (a) => run("duplicate_sequence", a, 180000)
);

server.registerTool(
  "rename_sequence",
  {
    description: "Renomeia uma sequência.",
    inputSchema: { project_path: projectPath, sequence: z.string().describe("Nome ou GUID"), new_name: z.string() },
  },
  async (a) => run("rename_sequence", a, 120000)
);

server.registerTool(
  "delete_sequence",
  {
    description:
      "Apaga uma sequência do projeto. Sequências criadas pela ponte (duplicate_sequence) são apagadas direto; as demais pedem confirmação ao usuário no Premiere.",
    inputSchema: { project_path: projectPath, sequence: z.string().describe("Nome ou GUID") },
  },
  async (a) => run("delete_sequence", a, 120000)
);

server.registerTool(
  "list_caption_tracks",
  {
    description: "Lista as faixas de legenda da sequência (índice a partir de 1, nome, ligada/desligada, nº de itens).",
    inputSchema: { project_path: projectPath, sequence: sequenceRef },
  },
  async (a) => run("list_caption_tracks", a, 60000)
);

server.registerTool(
  "set_caption_track_enabled",
  {
    description:
      "Liga ou desliga uma faixa de legenda (olho da faixa). A API do Premiere não permite apagar faixas de legenda.",
    inputSchema: {
      project_path: projectPath,
      sequence: sequenceRef,
      track: z.number().int().min(1).default(1).describe("Faixa de legenda, a partir de 1"),
      enabled: z.boolean(),
    },
  },
  async (a) => run("set_caption_track_enabled", a, 60000)
);

server.registerTool(
  "get_sequence_info",
  {
    description: "Conteúdo da sequência: faixas e clipes (nome, início/fim na timeline, in/out na mídia, caminho da mídia).",
    inputSchema: { project_path: projectPath, sequence: sequenceRef },
  },
  async (a) => run("get_sequence_info", a, 120000)
);

server.registerTool(
  "place_clips",
  {
    description:
      "Monta clipes na timeline em overwrite. Cada clipe usa in/out em segundos da mídia (0 = início do arquivo). Sem 'start', o clipe encosta no fim do anterior (butt-join) a partir de start_at.",
    inputSchema: {
      project_path: projectPath,
      sequence: sequenceRef,
      start_at: z.number().default(0).describe("Segundo da timeline onde começa o primeiro clipe."),
      video_track: z.number().int().min(1).default(1),
      audio_track: z.number().int().min(1).default(1),
      clips: z
        .array(
          z.object({
            item: z.string().describe("Nome do item no projeto, caminho absoluto da mídia, ou id."),
            in: z.number().min(0).describe("Ponto de entrada em segundos da mídia"),
            out: z.number().positive().describe("Ponto de saída em segundos da mídia"),
            start: z.number().optional().describe("Força o início na timeline (s)."),
            video_track: z.number().int().min(1).optional(),
            audio_track: z.number().int().min(1).optional(),
          })
        )
        .min(1),
    },
  },
  async (a) => run("place_clips", a, 600000)
);

server.registerTool(
  "set_clip_transform",
  {
    description:
      "Ajusta Motion de um clipe de vídeo: escala (%) e posição (pixels da sequência, [x,y]; centro = metade do quadro). Use para punch-in. Opcional: keyframes [{time (s timeline), scale?, position?}].",
    inputSchema: {
      project_path: projectPath,
      sequence: sequenceRef,
      ...clipRef,
      scale: z.number().positive().optional(),
      position: z.tuple([z.number(), z.number()]).optional(),
      keyframes: z
        .array(z.object({ time: z.number(), scale: z.number().optional(), position: z.tuple([z.number(), z.number()]).optional() }))
        .optional(),
    },
  },
  async (a) => run("set_clip_transform", a)
);

server.registerTool(
  "import_mogrt",
  {
    description: "Insere um .mogrt na timeline (overwrite) em 'time' na faixa de vídeo indicada. 'duration' ajusta a duração.",
    inputSchema: {
      project_path: projectPath,
      sequence: sequenceRef,
      mogrt_path: z.string(),
      time: z.number().min(0),
      video_track: z.number().int().min(1).default(2),
      audio_track: z.number().int().min(1).default(1),
      duration: z.number().positive().optional(),
    },
  },
  async (a) => {
    try {
      assertAbs(a.mogrt_path, "mogrt_path");
      if (!fs.existsSync(a.mogrt_path)) throw new Error(`não existe: ${a.mogrt_path}`);
      return ok(await hub.call("import_mogrt", a, 180000));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "inspect_clip",
  {
    description: "Lista componentes (efeitos) e parâmetros de um clipe da timeline com valores atuais. Útil para descobrir os campos de texto de um MOGRT.",
    inputSchema: { project_path: projectPath, sequence: sequenceRef, kind: z.enum(["video", "audio"]).default("video"), ...clipRef },
  },
  async (a) => run("inspect_clip", a)
);

server.registerTool(
  "set_mogrt_text",
  {
    description:
      "Troca textos de um MOGRT (do After Effects) na timeline. texts = {nome do parâmetro em Essential Graphics: novo texto}. " +
      "Usa a UXP no Premiere 27+; no 26.x cai no fallback ExtendScript (só no projeto ATIVO).",
    inputSchema: {
      project_path: projectPath,
      sequence: sequenceRef,
      ...clipRef,
      texts: z.record(z.string(), z.string()),
    },
  },
  async (a) => {
    try {
      const uxpRes = await hub.call("set_mogrt_text", a, 120000);
      const pending = uxpRes.results.filter((r) => r.needs_fallback);
      if (!pending.length) return ok({ ...uxpRes, via: "uxp" });
      // Fallback ExtendScript: só para os campos que a UXP não conseguiu.
      const texts = Object.fromEntries(pending.map((r) => [r.name, a.texts[r.name]]));
      const info = await hub.call("get_project_info", { project_path: a.project_path }, 30000);
      const seqName = a.sequence || info.active_sequence;
      const es = await hub.call(
        "mogrt_set_text",
        { project_path: info.path, sequence: seqName, track: a.track, clip_index: a.clip_index, at_time: a.at_time, texts },
        120000,
        "cep"
      );
      const merged = uxpRes.results.map((r) => {
        const e = r.needs_fallback ? es.results.find((x) => x.name === r.name) : null;
        return e ? { ...e, via: "extendscript" } : { ...r, via: "uxp" };
      });
      return ok({ clip: uxpRes.clip, results: merged });
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "set_audio_level",
  {
    description:
      "Nível de áudio (Volume > Level) de um ou todos os clipes de uma faixa de áudio, em dB. Opcional: keyframes [{time (s timeline), db}].",
    inputSchema: {
      project_path: projectPath,
      sequence: sequenceRef,
      track: z.number().int().min(1),
      clip_index: z.number().int().min(0).optional().describe("Omitido = todos os clipes da faixa"),
      at_time: z.number().optional(),
      db: z.number().optional(),
      keyframes: z.array(z.object({ time: z.number(), db: z.number() })).optional(),
    },
  },
  async (a) => run("set_audio_level", a)
);

server.registerTool(
  "add_marker",
  {
    description: "Adiciona marcador na sequência (tempo em segundos da timeline).",
    inputSchema: {
      project_path: projectPath,
      sequence: sequenceRef,
      time: z.number().min(0),
      duration: z.number().min(0).default(0),
      name: z.string().default(""),
      comment: z.string().default(""),
      type: z.enum(["Comment", "Chapter", "Segmentation", "WebLink"]).default("Comment"),
    },
  },
  async (a) => run("add_marker", a)
);

server.registerTool(
  "export_frame",
  {
    description:
      "Exporta um quadro da sequência como PNG (para checagem visual) e devolve a imagem. scale reduz a resolução (0.25 = 1/4 do quadro).",
    inputSchema: {
      project_path: projectPath,
      sequence: sequenceRef,
      time: z.number().min(0),
      out_path: z.string().describe("Caminho absoluto do .png de saída"),
      scale: z.number().positive().max(1).default(0.25),
      return_image: z.boolean().default(true),
    },
  },
  async (a) => {
    try {
      assertAbs(a.out_path, "out_path");
      fs.mkdirSync(path.dirname(a.out_path), { recursive: true });
      try { fs.unlinkSync(a.out_path); } catch {}
      const res = await hub.call("export_frame", a, 120000);
      // A gravação do arquivo pode terminar um pouco depois da promessa.
      const file = res.file || a.out_path;
      for (let i = 0; i < 40 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 250));
      if (!fs.existsSync(file)) throw new Error(`Premiere respondeu ${JSON.stringify(res)} mas o arquivo não apareceu: ${file}`);
      await new Promise((r) => setTimeout(r, 300));
      const size = fs.statSync(file).size;
      const content = [{ type: "text", text: JSON.stringify({ ...res, file, bytes: size }, null, 2) }];
      if (a.return_image && size < 4_000_000) {
        content.push({ type: "image", mimeType: "image/png", data: fs.readFileSync(file).toString("base64") });
      }
      return { content };
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "save_project",
  { description: "Salva o projeto (precisa estar liberado para escrita).", inputSchema: { project_path: projectPath } },
  async (a) => run("save_project", a, 120000)
);

server.registerTool(
  "reload_panel_handlers",
  { description: "Reenvia uxp-plugin/handlers.js do repositório para o painel (após editar o código, sem reinstalar o plugin).", inputSchema: {} },
  async () => {
    try {
      hub.reloadHandlers();
      return ok({ reloaded: true });
    } catch (e) {
      return fail(e);
    }
  }
);

if (DEBUG) {
  server.registerTool(
    "debug_eval",
    {
      description: "[DEBUG] Executa JS assíncrono no painel UXP (variáveis: ppro, uxp, ctx). Só existe com PPRO_BRIDGE_DEBUG=1.",
      inputSchema: { code: z.string() },
    },
    async ({ code }) => run("debug_eval", { code }, 120000)
  );
  server.registerTool(
    "debug_extendscript",
    {
      description: "[DEBUG] Avalia ExtendScript no fallback CEP (projeto ativo). Só existe com PPRO_BRIDGE_DEBUG=1.",
      inputSchema: { code: z.string() },
    },
    async ({ code }) => {
      try {
        return ok(await hub.call("debug_eval", { code }, 120000, "cep"));
      } catch (e) {
        return fail(e);
      }
    }
  );
}

await hub.start();
const transport = new StdioServerTransport();
await server.connect(transport);
log(`servidor MCP pronto (modo ${hub.mode}, debug=${DEBUG})`);
