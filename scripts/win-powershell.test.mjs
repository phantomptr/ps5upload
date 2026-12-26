// The engine's PowerShell calls on Windows (win_net.rs, net_doctor.rs): in plain text, and read right.
//
// A hidden PowerShell with -EncodedCommand or -ExecutionPolicy Bypass is what malware does, and an
// antivirus that watches behaviour may stop the whole app for it (#1359).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8").replace(/\r\n/g, "\n");
const code = (text) =>
  text
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");

test("no program of ours starts PowerShell hidden behind an encoding or past its policy", () => {
  const files = execFileSync("git", ["grep", "-lie", "powershell", "--", "engine/crates", "client/src-tauri/src"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter((f) => f.endsWith(".rs"));
  assert.ok(files.some((f) => f.endsWith("win_net.rs")));
  for (const f of files) {
    assert.doesNotMatch(code(read(f)), /"-e(nc|ncodedcommand)?"|EncodedCommand|"-ExecutionPolicy"/i, f);
  }
});

/** The body of `fn <name>` 's format string, with its values put in. */
function script(name, values) {
  const src = read("engine/crates/ps5upload-engine/src/win_net.rs");
  const from = src.indexOf(`fn ${name}(`);
  const open = src.indexOf('r#"', from) + 3;
  let text = src.slice(open, src.indexOf('"#', open));
  text = text.replaceAll("{{", "\u0001").replaceAll("}}", "\u0002");
  for (const [k, v] of Object.entries(values)) text = text.replaceAll(`{${k}}`, v);
  assert.doesNotMatch(text, /\{\w+\}/, "a value is missing");
  return text.replaceAll("\u0001", "{").replaceAll("\u0002", "}");
}

// Node passes arguments on Windows the way Rust's std does (the C runtime's quoting).
const powershell = (text) =>
  spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", text], {
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
  });

test("the scripts reach Windows PowerShell whole, and it answers them", { skip: process.platform !== "win32" }, () => {
  const quotes = powershell("$a = 'one \"two\" three'\n$b = 'C:\\Program Files\\x.exe'\n\"$a|$b\"; exit 7");
  assert.equal(quotes.stdout.trim(), 'one "two" three|C:\\Program Files\\x.exe', quotes.stderr);
  assert.equal(quotes.status, 7);
  const exe = "'C:\\Program Files\\PS5Upload\\ps5upload-engine.exe'";
  for (const [name, values] of [
    ["udp_probe_script", { exe }],
    ["probe_script", { exe, port: "19113" }],
  ]) {
    const r = powershell(script(name, values));
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    const said = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(said.firewall).sort(), ["Domain", "Private", "Public"], name);
  }
});
