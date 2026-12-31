// Warm the local vocabulary on synthetic data first. Pass private response
// text to the counter via stdin only, with package resolution offline.
export function responseTokens(groups: string[][], offline = true): number[] {
  const counter = Bun.spawnSync(["uv", "run", ...(offline ? ["--offline"] : []),
    "--no-project", "--with", "tiktoken==0.14.0", "python", "-I", "-c", `
import json,sys,tiktoken
enc = tiktoken.get_encoding("o200k_base")
print(json.dumps([sum(len(enc.encode_ordinary(t)) for t in group) for group in json.load(sys.stdin)]))
`], { stdin: Buffer.from(JSON.stringify(groups)) });
  if (counter.exitCode !== 0) throw Error(offline
    ? "Warm the local counter with v4:verify --tokens first" : "Local token counter failed");
  return JSON.parse(counter.stdout.toString());
}
