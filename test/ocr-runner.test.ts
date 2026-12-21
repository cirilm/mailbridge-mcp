/**
 * Tests of the production process runner. The "tools" are the Node binary itself running tiny inline
 * scripts, so nothing OCR-related is needed. Every helper process a test starts is killed in `finally`.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OcrError, type OcrErrorCode } from "../src/attachments/ocr-errors.js";
import { spawnRunner, type OcrCommand } from "../src/attachments/ocr-runner.js";

let dir: string;
const strayPids: number[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ocr-runner-"));
});
afterEach(() => {
  for (const pid of strayPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

const node = process.execPath;

function command(script: string, extra: Partial<OcrCommand> = {}, args: string[] = []): OcrCommand {
  return {
    file: node,
    args: ["-e", script, ...args],
    cwd: dir,
    env: { PATH: "/usr/bin:/bin" },
    timeoutMs: 10_000,
    maxStdoutBytes: 1024 * 1024,
    maxStderrBytes: 1024,
    ...extra,
  };
}

async function codeOf(promise: Promise<unknown>): Promise<OcrErrorCode> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof OcrError) return err.code;
    throw err;
  }
  throw new Error("expected an OcrError");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return predicate();
}

describe("spawnRunner", () => {
  it("passes arguments as an array, never through a shell", async () => {
    const hostile = "; echo pwned > injected.txt; $(touch injected2.txt) `id` | cat";
    const out = await spawnRunner(command("process.stdout.write(JSON.stringify(process.argv.slice(1)))", {}, [hostile, "a b", "*"]));
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.stdout.toString())).toEqual([hostile, "a b", "*"]);
    expect(existsSync(join(dir, "injected.txt"))).toBe(false);
    expect(existsSync(join(dir, "injected2.txt"))).toBe(false);
  });

  it("gives the child only the allow-listed environment and the given working directory", async () => {
    process.env.OCR_RUNNER_TEST_SECRET = "must-not-leak";
    try {
      const out = await spawnRunner(command("process.stdout.write(JSON.stringify({ env: process.env, cwd: process.cwd() }))", { env: { PATH: "/usr/bin:/bin", OCR_ALLOWED: "yes" } }));
      const seen = JSON.parse(out.stdout.toString()) as { env: Record<string, string>; cwd: string };
      expect(seen.env.OCR_ALLOWED).toBe("yes");
      expect(seen.env.OCR_RUNNER_TEST_SECRET).toBeUndefined();
      expect(seen.env.HOME).toBeUndefined();
      expect(seen.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(seen.cwd).toContain("ocr-runner-");
    } finally {
      delete process.env.OCR_RUNNER_TEST_SECRET;
    }
  });

  it("gives the child no stdin", async () => {
    const out = await spawnRunner(command("let n = 0; process.stdin.on('data', (c) => (n += c.length)); process.stdin.on('end', () => process.stdout.write(String(n)));"));
    expect(out.stdout.toString()).toBe("0");
  });

  it("returns a non-zero exit code instead of throwing", async () => {
    const out = await spawnRunner(command("process.stderr.write('boom'); process.exit(3)"));
    expect(out.exitCode).toBe(3);
    expect(out.stderr.toString()).toBe("boom");
    expect(out.stdoutOverflow).toBe(false);
  });

  it("caps stdout, kills the process and flags the overflow", async () => {
    const started = Date.now();
    const out = await spawnRunner(command("setInterval(() => process.stdout.write('x'.repeat(4096)), 1)", { maxStdoutBytes: 10_000 }));
    expect(out.stdoutOverflow).toBe(true);
    expect(out.stdout.length).toBe(10_000);
    expect(out.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("caps stderr without stopping the process", async () => {
    const out = await spawnRunner(command("process.stderr.write('e'.repeat(100000)); process.stdout.write('done')", { maxStderrBytes: 100 }));
    expect(out.exitCode).toBe(0);
    expect(out.stdout.toString()).toBe("done");
    expect(out.stderr.length).toBe(100);
  });

  it("keeps stdout exactly at the cap when the output fits", async () => {
    const out = await spawnRunner(command("process.stdout.write('y'.repeat(500))", { maxStdoutBytes: 500 }));
    expect(out.stdoutOverflow).toBe(false);
    expect(out.stdout.length).toBe(500);
  });

  it("kills the whole process group on timeout, including helpers", async () => {
    const pidFile = join(dir, "helper.pid");
    const script = `
      const { spawn } = require('node:child_process');
      const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid));
      setInterval(() => {}, 1000);
    `;
    const started = Date.now();
    expect(await codeOf(spawnRunner(command(script, { timeoutMs: 700 })))).toBe("ocr_timeout");
    expect(Date.now() - started).toBeLessThan(5000);
    const helperPid = Number(readFileSync(pidFile, "utf8"));
    strayPids.push(helperPid);
    expect(await waitUntil(() => !alive(helperPid))).toBe(true);
  });

  it("kills the process group when the caller aborts", async () => {
    const pidFile = join(dir, "main.pid");
    const controller = new AbortController();
    const running = spawnRunner(command(`require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`, { signal: controller.signal }));
    expect(await waitUntil(() => existsSync(pidFile))).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    strayPids.push(pid);
    controller.abort();
    expect(await codeOf(running)).toBe("ocr_aborted");
    expect(await waitUntil(() => !alive(pid))).toBe(true);
  });

  /**
   * A leader that starts a same-group helper, records both pids and exits after 100 ms. `helperStdio` is what
   * the helper gets: inherited pipes keep the job's pipes open, ignored stdio does not.
   */
  const leaderThatLeavesHelper = (pidFile: string, leaderFile: string, helperStdio = "['ignore', 'inherit', 'inherit']"): string => `
    const { spawn } = require('node:child_process');
    const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ${helperStdio} });
    require('node:fs').writeFileSync(${JSON.stringify(leaderFile)}, String(process.pid));
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid));
    setTimeout(() => process.exit(0), 100);
  `;

  it("kills a same-group helper as soon as the leader exits, before any abort or timeout", async () => {
    const pidFile = join(dir, "helper.pid");
    const leaderFile = join(dir, "leader.pid");
    const controller = new AbortController();
    const started = Date.now();
    const out = await spawnRunner(command(leaderThatLeavesHelper(pidFile, leaderFile), { signal: controller.signal }));
    const helperPid = Number(readFileSync(pidFile, "utf8"));
    strayPids.push(helperPid, Number(readFileSync(leaderFile, "utf8")));
    expect(out.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await waitUntil(() => !alive(helperPid), 2000)).toBe(true);
    controller.abort(); // after the job has settled: harmless
  });

  it("still reports the time as up when it ran out after the leader exited and a helper in another group held the pipes", async () => {
    const pidFile = join(dir, "daemon.pid");
    const script = `
      const { spawn } = require('node:child_process');
      const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
      helper.unref();
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid));
      setTimeout(() => process.exit(0), 100);
    `;
    const started = Date.now();
    // Either the time is up shortly before or shortly after the exit; both end in a timeout without waiting for the helper.
    expect(await codeOf(spawnRunner(command(script, { timeoutMs: 300 })))).toBe("ocr_timeout");
    expect(Date.now() - started).toBeLessThan(6000);
    strayPids.push(Number(readFileSync(pidFile, "utf8")));
  });

  it("kills a same-group helper with ignored stdio when the tool exits normally, keeping its output", async () => {
    const pidFile = join(dir, "helper.pid");
    const leaderFile = join(dir, "leader.pid");
    // With ignored stdio the helper holds no pipe, so "close" follows the exit at once; the helper must still die.
    const out = await spawnRunner(command(`${leaderThatLeavesHelper(pidFile, leaderFile, "'ignore'")}\nprocess.stdout.write('done');`));
    const helperPid = Number(readFileSync(pidFile, "utf8"));
    strayPids.push(helperPid, Number(readFileSync(leaderFile, "utf8")));
    expect(out.exitCode).toBe(0);
    expect(out.stdout.toString()).toBe("done");
    expect(out.stdoutOverflow).toBe(false);
    expect(await waitUntil(() => !alive(helperPid), 2000)).toBe(true);
  });

  it("kills same-group helpers that keep the pipes open after the tool exited normally", async () => {
    const pidFile = join(dir, "helper.pid");
    const leaderFile = join(dir, "leader.pid");
    const out = await spawnRunner(command(`${leaderThatLeavesHelper(pidFile, leaderFile)}\nprocess.stdout.write('done');`));
    strayPids.push(Number(readFileSync(pidFile, "utf8")));
    expect(out.exitCode).toBe(0);
    expect(out.stdout.toString()).toBe("done");
    expect(await waitUntil(() => !alive(Number(readFileSync(pidFile, "utf8"))))).toBe(true);
  });

  it("does not start anything when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await codeOf(spawnRunner(command(`require('node:fs').writeFileSync('started', '1')`, { signal: controller.signal })))).toBe("ocr_aborted");
    expect(existsSync(join(dir, "started"))).toBe(false);
  });

  it("reports a missing or relative executable as unavailable", async () => {
    expect(await codeOf(spawnRunner(command("", { file: join(dir, "no-such-tool") })))).toBe("ocr_unavailable");
    expect(await codeOf(spawnRunner(command("", { file: "node" })))).toBe("ocr_unavailable");
  });

  it("does not wait for a helper that outlives the tool and keeps the pipes open", async () => {
    const pidFile = join(dir, "daemon.pid");
    const script = `
      const { spawn } = require('node:child_process');
      const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
      helper.unref();
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid));
      process.stdout.write('result');
    `;
    const started = Date.now();
    const out = await spawnRunner(command(script));
    if (existsSync(pidFile)) strayPids.push(Number(readFileSync(pidFile, "utf8")));
    expect(out.exitCode).toBe(0);
    expect(out.stdout.toString()).toBe("result");
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("does not leak details in its errors", async () => {
    try {
      await spawnRunner(command("", { file: join(dir, "secret-tool-name") }));
      throw new Error("expected a rejection");
    } catch (err) {
      expect(err).toBeInstanceOf(OcrError);
      expect(String((err as Error).message)).not.toContain("secret-tool-name");
      expect(String((err as Error).message)).not.toContain(dir);
    }
  });

  it("writes only inside the directory it was given when the tool writes relative paths", async () => {
    writeFileSync(join(dir, "marker"), "x");
    await spawnRunner(command("require('node:fs').writeFileSync('out.txt', 'hello')"));
    expect(readFileSync(join(dir, "out.txt"), "utf8")).toBe("hello");
  });
});
