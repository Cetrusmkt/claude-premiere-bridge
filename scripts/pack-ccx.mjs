#!/usr/bin/env node
// Empacota uxp-plugin/ em dist/com.sanar.claudebridge_PPRO.ccx (um .ccx é um zip).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(ROOT, "dist", "com.sanar.claudebridge_PPRO.ccx");
fs.mkdirSync(path.dirname(out), { recursive: true });
try { fs.unlinkSync(out); } catch {}
execFileSync("zip", ["-r", "-X", out, ".", "-x", ".*", "*/.*"], { cwd: path.join(ROOT, "uxp-plugin"), stdio: "inherit" });
console.log(out);
