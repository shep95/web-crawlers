/** Forwards `omnispider bw ...` to the Python Bluetooth/Wi-Fi crawler in bw/. */
import { spawn } from "node:child_process";
import { delimiter, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BW_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bw");
export const PYTHON = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");

export function runBw(args: string[], opts: { cwd?: string; stdio?: "inherit" | "ignore" } = {}): Promise<number> {
  const env = { ...process.env, PYTHONPATH: [BW_DIR, process.env.PYTHONPATH].filter(Boolean).join(delimiter) };
  return new Promise((done) => {
    const child = spawn(PYTHON, ["-m", "aureonwx", ...args], { cwd: opts.cwd, env, stdio: opts.stdio ?? "inherit" });
    child.on("error", () => {
      console.error(`bw needs Python 3.10+ (could not start "${PYTHON}"; set PYTHON to its path)`);
      done(127);
    });
    child.on("close", (code) => done(code ?? 1));
  });
}
