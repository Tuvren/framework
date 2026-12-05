import { cp, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const packageDirectories = [
  "typescript/core",
  "typescript/kernel/protocol",
  "typescript/kernel/runtime",
  "typescript/kernel/backends/shared",
  "typescript/kernel/backends/memory",
  "typescript/kernel/testkit",
];

export const isInside = (parent: string, child: string): boolean => {
  const relative = path.relative(parent, child);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

const run = async (
  command: string[],
  cwd: string,
  signal: AbortSignal,
  quiet = false
): Promise<void> => {
  signal.throwIfAborted();
  const child = Bun.spawn(command, {
    cwd,
    stdin: "ignore",
    stdout: quiet ? "ignore" : "inherit",
    stderr: "pipe",
    env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" },
  });
  const stop = () => {
    child.kill("SIGTERM");
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const [code, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
    ]);
    if (stderr.length > 0) {
      process.stderr.write(
        stderr.replaceAll(root, "<workspace>").replaceAll(homedir(), "<home>")
      );
    }
    signal.throwIfAborted();
    if (code !== 0) {
      throw new Error(`${command[0]} exited with status ${code}`);
    }
  } finally {
    signal.removeEventListener("abort", stop);
  }
};

const main = async (): Promise<void> => {
  const cache = path.join(
    homedir(),
    ".cache",
    "tuvren",
    "backend-testkit-consumer"
  );
  await mkdir(cache, { recursive: true });
  const scratchRoot = await realpath(cache);
  if (isInside(await realpath(root), scratchRoot)) {
    throw new Error("The packed consumer cache must be outside the workspace");
  }
  const scratch = await mkdtemp(path.join(scratchRoot, "probe-"));
  const cancellation = new AbortController();
  const { signal } = cancellation;
  const abort = () => {
    cancellation.abort(new Error("Packed consumer smoke interrupted"));
  };
  process.on("SIGTERM", abort);
  process.on("SIGINT", abort);
  try {
    const tarballs: string[] = [];
    for (const directory of packageDirectories) {
      const filename = `${directory.replaceAll("/", "-")}.tgz`;
      // oxlint-disable-next-line no-await-in-loop -- Finish each pack before any later failure can clean up the scratch directory.
      await run(
        [
          "bun",
          "pm",
          "pack",
          "--quiet",
          "--ignore-scripts",
          "--filename",
          path.join(scratch, filename),
        ],
        path.join(root, directory),
        signal,
        true
      );
      tarballs.push(`./${filename}`);
    }
    await run(
      [
        "bun",
        "add",
        "--ignore-scripts",
        "--linker",
        "hoisted",
        "--backend",
        "copyfile",
        ...tarballs,
      ],
      scratch,
      signal
    );
    await run(["bun", "pm", "pkg", "set", "type=module"], scratch, signal);
    await cp(
      path.join(root, "typescript/kernel/testkit/smoke/packed-consumer"),
      scratch,
      { recursive: true }
    );
    await run(
      ["node", "--disallow-code-generation-from-strings", "consumer.ts"],
      scratch,
      signal
    );
  } finally {
    process.off("SIGTERM", abort);
    process.off("SIGINT", abort);
    await rm(scratch, { recursive: true, force: true });
  }
};

if (import.meta.main) {
  try {
    await main();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `${message.replaceAll(root, "<workspace>").replaceAll(homedir(), "<home>")}\n`
    );
    process.exitCode = 1;
  }
}
