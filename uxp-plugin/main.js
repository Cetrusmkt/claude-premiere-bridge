// Kernel do painel "Claude Bridge" (UXP / Premiere Pro).
// - Conecta como cliente WebSocket no servidor MCP local (127.0.0.1:47653) e reconecta sozinho.
// - Executa um comando por vez (fila), para não sobrepor transações.
// - Trava de escrita: comandos que alteram um projeto chamam ctx.requireWrite(project); se o projeto
//   não estiver liberado, o painel pede confirmação ao usuário (Permitir/Negar).
// - Os handlers dos comandos vêm de handlers.js (cópia embutida) e podem ser substituídos pela versão
//   do repositório enviada pelo servidor ao conectar (sem reinstalar o plugin).

const ppro = require("premierepro");
const uxp = require("uxp");

const PORT = 47653;
const URLS = [`ws://127.0.0.1:${PORT}`, `ws://localhost:${PORT}`];
const PLUGIN_VERSION = "0.1.1";
const GRANTS_KEY = "claudeBridge.grants.v1";

const $ = (id) => document.getElementById(id);

// ---------------- log ----------------
function log(text, cls) {
  const el = $("log");
  const line = document.createElement("div");
  if (cls) line.className = cls;
  line.textContent = `${new Date().toLocaleTimeString()} ${text}`;
  el.appendChild(line);
  while (el.childNodes.length > 300) el.removeChild(el.firstChild);
  el.scrollTop = el.scrollHeight;
  console.log("[ClaudeBridge]", text);
}

// ---------------- liberações (grants) ----------------
const norm = (p) => String(p || "").trim().toLowerCase();
let grants = [];
try {
  grants = JSON.parse(localStorage.getItem(GRANTS_KEY) || "[]");
} catch (e) {
  grants = [];
}
function saveGrants() {
  try { localStorage.setItem(GRANTS_KEY, JSON.stringify(grants)); } catch (e) {}
  renderGrants();
}
function isGranted(path) {
  return grants.some((g) => norm(g.path) === norm(path));
}
function grant(path, why) {
  if (!path || isGranted(path)) return;
  grants.push({ path, why, at: new Date().toISOString() });
  saveGrants();
  log(`liberado: ${path} (${why})`);
}
function revoke(path) {
  grants = grants.filter((g) => norm(g.path) !== norm(path));
  saveGrants();
  log(`revogado: ${path}`);
}
function renderGrants() {
  const el = $("grants");
  el.innerHTML = "";
  if (!grants.length) {
    el.textContent = "nenhum";
    return;
  }
  for (const g of grants) {
    const row = document.createElement("div");
    row.className = "grant";
    const name = document.createElement("span");
    name.textContent = g.path.split("/").pop();
    name.title = g.path;
    const b = document.createElement("button");
    b.textContent = "revogar";
    b.addEventListener("click", () => revoke(g.path));
    row.appendChild(name);
    row.appendChild(b);
    el.appendChild(row);
  }
}

// ---------------- confirmação ----------------
let confirmQueue = Promise.resolve();
function askUser(message, timeoutMs = 180000) {
  // Serializa os pedidos de confirmação.
  const p = confirmQueue.then(
    () =>
      new Promise((resolve) => {
        const box = $("confirm");
        $("confirmMsg").textContent = message;
        box.style.display = "block";
        let done = false;
        const finish = (v) => {
          if (done) return;
          done = true;
          box.style.display = "none";
          $("btnAllow").onclick = null;
          $("btnDeny").onclick = null;
          clearTimeout(t);
          resolve(v);
        };
        $("btnAllow").onclick = () => finish(true);
        $("btnDeny").onclick = () => finish(false);
        const t = setTimeout(() => finish(false), timeoutMs);
        log(`aguardando confirmação: ${message.split("\n")[0]}`, "err");
      })
  );
  confirmQueue = p.catch(() => {});
  return p;
}

async function requireWrite(project, action) {
  const path = project && project.path;
  if (!path) throw new Error("não consegui identificar o caminho do projeto alvo");
  if (isGranted(path)) return true;
  const allowed = await askUser(
    `O Claude quer ALTERAR o projeto:\n${path}\n\nAção: ${action}\n\nPermitir alterações neste projeto (até revogar)?`
  );
  if (!allowed) throw new Error(`usuário negou (ou não respondeu) a escrita em ${path}`);
  grant(path, "confirmado no painel");
  return true;
}

// ---------------- handlers ----------------
const ctx = { ppro, uxp, log, requireWrite, askUser, grant, isGranted, revoke, grants: () => grants.slice() };
let handlers = {};
let handlersSource = "embutido";

function loadHandlersFromFactory(factory, source) {
  const h = factory(ctx);
  handlers = h;
  handlersSource = source;
  $("handlersInfo").textContent = ` handlers: ${source} (${Object.keys(h).length})`;
  log(`handlers carregados (${source}): ${Object.keys(h).length} comandos`);
  return Object.keys(h).length;
}

try {
  loadHandlersFromFactory(require("./handlers.js"), "embutido");
} catch (e) {
  log(`falha ao carregar handlers embutidos: ${e}`, "err");
}

function loadHandlersFromSource(src) {
  const module = { exports: {} };
  // eslint-disable-next-line no-new-func
  const fn = new Function("module", "exports", "require", src);
  fn(module, module.exports, require);
  return loadHandlersFromFactory(module.exports, "repositório");
}

// ---------------- WebSocket ----------------
let ws = null;
let urlIdx = 0;
let queue = Promise.resolve();

function setStatus(on, text) {
  $("dot").className = on ? "dot on" : "dot";
  $("status").textContent = text;
}

function send(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

let lastErr = "";
function connect() {
  const url = URLS[urlIdx % URLS.length];
  let opened = false;
  try {
    ws = new WebSocket(url);
  } catch (e) {
    const m = `WebSocket falhou (${url}): ${e}`;
    if (m !== lastErr) log(m, "err");
    lastErr = m;
    urlIdx++;
    setTimeout(connect, 3000);
    return;
  }
  ws.onopen = () => {
    opened = true;
    setStatus(true, `conectado (${url})`);
    log(`conectado em ${url}`);
    send({
      type: "hello",
      role: "panel",
      plugin: "com.sanar.claudebridge",
      pluginVersion: PLUGIN_VERSION,
      hostVersion: uxp.host && uxp.host.version,
      hostName: uxp.host && uxp.host.name,
      handlers: handlersSource,
    });
  };
  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch (e) {
      return;
    }
    if (msg.type === "load_handlers") {
      try {
        const count = loadHandlersFromSource(msg.source);
        send({ type: "handlers_loaded", count, source: "repositório" });
      } catch (e) {
        log(`handlers do repositório com erro, mantendo os atuais: ${e}`, "err");
        send({ type: "handlers_loaded", count: Object.keys(handlers).length, source: handlersSource, error: String(e) });
      }
    } else if (msg.type === "call") {
      queue = queue.then(() => handleCall(msg)).catch(() => {});
    }
  };
  ws.onclose = () => {
    setStatus(false, "desconectado (tentando de novo...)");
    if (opened) log("conexão fechada");
    ws = null;
    if (!opened) urlIdx++;
    setTimeout(connect, 3000);
  };
  ws.onerror = () => {};
}

async function handleCall(msg) {
  const { id, cmd, args } = msg;
  const h = handlers[cmd];
  const t0 = Date.now();
  if (!h) {
    send({ type: "result", id, ok: false, error: `comando desconhecido no painel: ${cmd}` });
    return;
  }
  log(`→ ${cmd}`);
  try {
    const result = await h.run(args || {});
    send({ type: "result", id, ok: true, result });
    log(`✓ ${cmd} (${Date.now() - t0} ms)`);
  } catch (e) {
    const err = e && e.message ? e.message : String(e);
    send({ type: "result", id, ok: false, error: err });
    log(`✗ ${cmd}: ${err}`, "err");
  }
}

renderGrants();
setStatus(false, "conectando...");
connect();
