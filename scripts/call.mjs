#!/usr/bin/env node
// Chamada avulsa para testes: node scripts/call.mjs <comando> '<json args>'
// Usa o mesmo Hub (vira relay se já houver um servidor dono da porta).
import { Hub } from "../server/hub.mjs";
const TARGET = process.env.TARGET || "panel"; // "cep" para o fallback ExtendScript
const [cmd, json] = process.argv.slice(2);
if (!cmd) { console.error("uso: call.mjs <comando> '<json>'"); process.exit(2); }
const hub = new Hub({ log: (t) => process.stderr.write(t + "\n") });
await hub.start();
if (hub.mode === "owner") {
  // ninguém dono: espera o painel conectar (até 15 s)
  for (let i = 0; i < 60 && !hub.status().panelConnected; i++) await new Promise((r) => setTimeout(r, 250));
}
try {
  const r = await hub.call(cmd, json ? JSON.parse(json) : {}, 600000, TARGET);
  console.log(JSON.stringify(r, null, 2));
  process.exit(0);
} catch (e) {
  console.error("ERRO:", e.message);
  process.exit(1);
}
