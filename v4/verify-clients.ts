// Optional local handshake tests. No model requests, user settings or private DB.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../src/db.ts";

export async function verifyClients(dir: string) {
  const home = join(realpathSync(dir), "isolated-home");
  const cwd = join(realpathSync(dir), "client-project");
  mkdirSync(home);
  mkdirSync(cwd);
  const binary = join(import.meta.dir, "brain-preview");
  const db = join(cwd, "client.db");
  const env = {
    PATH: process.env.PATH, HOME: home, PWD: cwd,
    CLAUDE_CONFIG_DIR: join(home, ".claude"), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"), XDG_CACHE_HOME: join(home, ".cache"),
    OPENCODE_PASSWORD: crypto.randomUUID(),
  };
  const run = (cmd: string[]): string => {
    const work = cmd[0] === "claude" ? home : cwd;
    const result = Bun.spawnSync(cmd, { env: { ...env, PWD: work }, cwd: work, stdin: "ignore", timeout: 15000 });
    assert.equal(result.exitCode, 0, `${cmd[0]}: ${result.stderr}`);
    return result.stdout.toString();
  };
  openDb(`${db}.v3`).close();
  run([binary, "migrate", `${db}.v3`, db]);
  const args = ["--write", db];
  const name = "brain-preview";
  run(["claude", "mcp", "add-json", "-s", "user", name, JSON.stringify({ type: "stdio", command: binary, args })]);
  assert.match(run(["claude", "mcp", "get", name]), /Status:.*\bConnected\b/);
  console.log(`${run(["claude", "--version"]).trim()}: connected`);

  writeFileSync(join(cwd, "opencode.json"), JSON.stringify({
    mcp: { servers: { [name]: { type: "local", command: [binary, ...args] } } },
  }));
  // A one-shot `mcp list --standalone` can exit before discovery finishes.
  const server = Bun.spawn(["opencode", "serve", "--hostname", "127.0.0.1", "--port", "0"], {
    env, cwd, stdin: "ignore", stdout: "pipe", stderr: "inherit", timeout: 30000,
  });
  try {
    const reader = server.stdout.getReader();
    const decoder = new TextDecoder();
    let line = "";
    while (!line.includes("\n")) {
      const { value, done } = await reader.read();
      assert(!done, "OpenCode exited before announcing a port");
      line += decoder.decode(value);
    }
    const url = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert(url);
    const until = Date.now() + 12000;
    while (Date.now() < until) {
      const response: { data: { name: string; status: { status: string } }[] } =
        JSON.parse(run(["opencode", "api", "mcp.list", "--server", url, "--param", `location[directory]=${cwd}`]));
      const state: string | undefined = response.data.find(s => s.name === name)?.status.status;
      if (state === "connected") {
        console.log(`${run(["opencode", "--version"]).trim()}: connected`);
        return;
      }
      assert(!state || state === "pending" || state === "connecting", `OpenCode MCP status: ${state}`);
      await Bun.sleep(150);
    }
    assert.fail("OpenCode did not connect to the isolated preview");
  } finally {
    server.kill();
    await server.exited;
  }
}
