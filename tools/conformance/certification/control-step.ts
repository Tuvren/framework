import { readFileSync } from "node:fs";

import { spawn } from "bun";

import { CONTROL_INVOCATION } from "../meta-conformance/control-invocation.ts";

// Bun.spawn without an explicit env inherits the original OS environment even
// after delete process.env[name]. Keep the credential out of that environment.
if (import.meta.main) {
  const [bun, action, ...args] = process.argv.slice(2);
  const { [CONTROL_INVOCATION]: address, ...env } = process.env;
  if (!address) {
    throw new Error("missing control invocation");
  }
  const preload = ["--preload", import.meta.path];
  const command =
    action === "test"
      ? [bun, action, ...preload, ...args]
      : [bun, ...preload, action, ...args];
  const child = spawn(command, {
    env,
    stdin: Buffer.from(address),
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await child.exited;
  process.exit(child.signalCode ? 1 : code);
} else {
  process.env[CONTROL_INVOCATION] = readFileSync(0, "utf8");
  await import("./control-command.ts");
}
