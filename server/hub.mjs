// Hub WebSocket local (127.0.0.1) entre o servidor MCP e o painel UXP do Premiere.
//
// - A primeira instância do servidor MCP que conseguir abrir a porta vira "dona" (owner):
//   o painel UXP conecta nela.
// - Instâncias seguintes (outras sessões do Claude Code) entram em modo "relay": conectam
//   na dona como cliente e as chamadas são repassadas ao painel.
// - Nada sai da máquina: o servidor só escuta em 127.0.0.1.

import { WebSocketServer, WebSocket } from "ws";
import fs from "node:fs";

const PANEL_MISSING =
  "Painel 'Claude Bridge' não está conectado. No Premiere: Window > UXP Plugins > Claude Bridge (o painel precisa estar aberto).";
const CEP_MISSING =
  "Fallback ExtendScript (extensão CEP 'Claude Bridge ExtendScript') não está conectado. Ele inicia sozinho com o Premiere depois de instalado (ver README).";

export const DEFAULT_PORT = Number(process.env.PPRO_BRIDGE_PORT || 47653);
const HOST = "127.0.0.1";

export class Hub {
  constructor({ port = DEFAULT_PORT, handlersPath, log = () => {} } = {}) {
    this.port = port;
    this.handlersPath = handlersPath;
    this.log = log;
    this.mode = "starting"; // owner | relay | starting
    this.panel = null; // WebSocket do painel (modo owner)
    this.panelInfo = null;
    this.cep = null; // WebSocket do fallback CEP/ExtendScript (modo owner)
    this.cepInfo = null;
    this.relays = new Set();
    this.upstream = null; // WebSocket até a dona (modo relay)
    this.pending = new Map(); // id -> {resolve, reject, timer}
    this.forwarded = new Map(); // id do painel -> {ws, origId}
    this.seq = 1;
  }

  async start() {
    try {
      await this.#listen();
      this.mode = "owner";
      this.log(`hub: dono da porta ${this.port}`);
    } catch (e) {
      if (e.code !== "EADDRINUSE") throw e;
      this.mode = "relay";
      this.log(`hub: porta ${this.port} em uso, entrando em modo relay`);
    }
  }

  #listen() {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ host: HOST, port: this.port });
      wss.once("listening", () => {
        this.wss = wss;
        wss.on("connection", (ws, req) => this.#onConnection(ws, req));
        resolve();
      });
      wss.once("error", reject);
    });
  }

  #onConnection(ws, req) {
    // Só aceita conexões de loopback (o bind já garante, isto é defesa extra).
    const ra = req.socket.remoteAddress || "";
    if (!/^(::ffff:)?127\.0\.0\.1$|^::1$/.test(ra)) {
      ws.close(1008, "only loopback");
      return;
    }
    let role = null;
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!role) {
        if (msg.type !== "hello") return ws.close(1008, "hello first");
        role = msg.role;
        if (role === "panel") {
          if (this.panel && this.panel !== ws) {
            try { this.panel.close(1000, "replaced"); } catch {}
          }
          this.panel = ws;
          this.panelInfo = { ...msg, connectedAt: new Date().toISOString() };
          this.log(`hub: painel conectado (${msg.plugin || "?"} ${msg.pluginVersion || ""}, Premiere ${msg.hostVersion || "?"})`);
          this.#pushHandlers();
        } else if (role === "cep") {
          if (this.cep && this.cep !== ws) {
            try { this.cep.close(1000, "replaced"); } catch {}
          }
          this.cep = ws;
          this.cepInfo = { ...msg, connectedAt: new Date().toISOString() };
          this.log(`hub: fallback CEP conectado (Premiere ${msg.hostVersion || "?"})`);
        } else if (role === "relay") {
          this.relays.add(ws);
          ws.send(JSON.stringify({ type: "hello_ack", panel: !!this.panel, panelInfo: this.panelInfo, cep: !!this.cep, cepInfo: this.cepInfo }));
        } else {
          ws.close(1008, "unknown role");
        }
        return;
      }
      if (role === "panel" || role === "cep") this.#fromPanel(msg);
      else if (role === "relay") this.#fromRelay(ws, msg);
    });
    ws.on("close", () => {
      if (ws === this.panel || ws === this.cep) {
        const target = ws === this.panel ? "panel" : "cep";
        if (target === "panel") this.panel = null;
        else this.cep = null;
        this.log(`hub: ${target === "panel" ? "painel" : "fallback CEP"} desconectado`);
        for (const [id, p] of this.pending) {
          if (p.target !== target) continue;
          p.reject(new Error(`${target === "panel" ? "painel do Premiere" : "fallback CEP"} desconectou durante a operação`));
          clearTimeout(p.timer);
          this.pending.delete(id);
        }
        for (const [id, f] of this.forwarded) {
          if (f.target !== target) continue;
          f.ws.send(JSON.stringify({ type: "result", id: f.origId, ok: false, error: "conexão com o Premiere caiu" }));
          this.forwarded.delete(id);
        }
      }
      this.relays.delete(ws);
    });
  }

  #pushHandlers() {
    if (!this.handlersPath || !this.panel) return;
    try {
      const source = fs.readFileSync(this.handlersPath, "utf8");
      this.panel.send(JSON.stringify({ type: "load_handlers", source }));
    } catch (e) {
      this.log(`hub: falha ao enviar handlers: ${e.message}`);
    }
  }

  reloadHandlers() {
    if (this.mode !== "owner") throw new Error("reload só na instância dona da porta");
    if (!this.panel) throw new Error("painel não conectado");
    this.#pushHandlers();
  }

  #fromPanel(msg) {
    if (msg.type === "result") {
      const fw = this.forwarded.get(msg.id);
      if (fw) {
        this.forwarded.delete(msg.id);
        if (fw.ws.readyState === WebSocket.OPEN) fw.ws.send(JSON.stringify({ ...msg, id: fw.origId }));
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error || "erro desconhecido no painel"));
    } else if (msg.type === "log") {
      this.log(`painel: ${msg.text}`);
    } else if (msg.type === "handlers_loaded") {
      this.log(`hub: painel carregou handlers (${msg.count} comandos)`);
      if (this.panelInfo) this.panelInfo.handlers = msg;
    }
  }

  #fromRelay(ws, msg) {
    if (msg.type !== "call") return;
    const target = msg.target === "cep" ? "cep" : "panel";
    const sock = target === "cep" ? this.cep : this.panel;
    if (!sock) {
      ws.send(JSON.stringify({ type: "result", id: msg.id, ok: false, error: target === "cep" ? CEP_MISSING : PANEL_MISSING }));
      return;
    }
    const id = `r${this.seq++}`;
    this.forwarded.set(id, { ws, origId: msg.id, target });
    sock.send(JSON.stringify({ type: "call", id, cmd: msg.cmd, args: msg.args }));
  }

  async #ensureUpstream() {
    if (this.upstream && this.upstream.readyState === WebSocket.OPEN) return;
    // Talvez a dona tenha saído: tenta virar dona.
    try {
      await this.#listen();
      this.mode = "owner";
      this.upstream = null;
      this.log("hub: assumiu a porta (dona anterior saiu)");
      return;
    } catch (e) {
      if (e.code !== "EADDRINUSE") throw e;
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://${HOST}:${this.port}`);
      const t = setTimeout(() => reject(new Error("timeout conectando ao hub dono")), 5000);
      ws.on("open", () => ws.send(JSON.stringify({ type: "hello", role: "relay" })));
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "hello_ack") {
          clearTimeout(t);
          this.upstream = ws;
          this.upstreamInfo = msg;
          resolve();
          return;
        }
        if (msg.type === "result") {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.result);
          else p.reject(new Error(msg.error));
        }
      });
      ws.on("error", (e) => {
        clearTimeout(t);
        reject(e);
      });
      ws.on("close", () => {
        if (this.upstream === ws) this.upstream = null;
      });
    });
  }

  status() {
    return {
      mode: this.mode,
      port: this.port,
      panelConnected: this.mode === "owner" ? !!this.panel : !!this.upstreamInfo?.panel,
      panel: this.mode === "owner" ? this.panelInfo : this.upstreamInfo?.panelInfo || null,
      cepConnected: this.mode === "owner" ? !!this.cep : !!this.upstreamInfo?.cep,
      cep: this.mode === "owner" ? this.cepInfo : this.upstreamInfo?.cepInfo || null,
      relays: this.relays.size,
    };
  }

  /** Chama um comando no painel UXP (target "panel") ou no fallback ExtendScript (target "cep"). */
  async call(cmd, args = {}, timeoutMs = 120000, target = "panel") {
    let sock;
    if (this.mode === "relay") {
      await this.#ensureUpstream();
    }
    if (this.mode === "owner") {
      sock = target === "cep" ? this.cep : this.panel;
      if (!sock) throw new Error(target === "cep" ? CEP_MISSING : PANEL_MISSING);
    } else {
      sock = this.upstream;
    }
    const id = `c${process.pid}_${this.seq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout (${Math.round(timeoutMs / 1000)} s) esperando o Premiere em '${cmd}'`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, target });
      sock.send(JSON.stringify({ type: "call", id, cmd, args, target }));
    });
  }
}
