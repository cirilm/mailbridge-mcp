/**
 * Process runner for the OCR tools.
 *
 * `spawnRunner` is the production runner; tests inject their own `OcrRunner`. It starts one tool with an
 * argument array (`shell: false`), an explicit environment, no stdin, its own process group, a timeout and
 * hard caps on captured stdout and stderr. When the time is up, the caller aborts or the stdout cap is
 * exceeded while the tool runs, the whole process group is killed. When the leader exits (on its own or after
 * such a kill), the group is killed once more at once in the exit callback, so same-group helpers it left
 * behind die at the moment the group id is certainly still its own; the group is never signalled after that
 * callback. A helper that moved to its own group or session is out of reach of this and only stops holding
 * the job after a short pipe grace. The result never contains stderr text for the caller to surface, and
 * errors carry only a fixed code.
 *
 * POSIX only (process groups). Resource limits other than time, output size and the pre-validated page size
 * are not available from Node: run the server in a container or service unit with memory and CPU limits.
 */
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { OcrError } from "./ocr-errors.js";

export interface OcrCommand {
  /** Absolute path of the executable. */
  file: string;
  args: readonly string[];
  /** Working directory (the job's private directory). */
  cwd: string;
  /** The complete environment of the child. The parent's environment is never inherited. */
  env: Readonly<Record<string, string>>;
  timeoutMs: number;
  /** Captured stdout beyond this many bytes kills the process and sets `stdoutOverflow`. */
  maxStdoutBytes: number;
  /** Captured stderr beyond this many bytes is dropped (the process keeps running). */
  maxStderrBytes: number;
  signal?: AbortSignal;
}

export interface OcrCommandResult {
  /** The exit code, or null when the process was killed (output overflow). */
  exitCode: number | null;
  /** At most `maxStdoutBytes` bytes. */
  stdout: Buffer;
  stdoutOverflow: boolean;
  /** At most `maxStderrBytes` bytes. For diagnostics in tests; the service never returns or logs it. */
  stderr: Buffer;
}

/**
 * Runs one command. Resolves with the result of a process that exited or was stopped by an output overflow.
 * Rejects with `OcrError`: `ocr_timeout`, `ocr_aborted`, `ocr_unavailable` (could not start) or `ocr_failed`.
 */
export type OcrRunner = (command: OcrCommand) => Promise<OcrCommandResult>;

/** After the process exited, how long to wait for its pipes to close before giving up on them. */
const PIPE_GRACE_MS = 500;
/** After a kill, how long to wait for the exit before settling anyway. */
const KILL_GRACE_MS = 2_000;

export const spawnRunner: OcrRunner = (command) =>
  new Promise<OcrCommandResult>((resolve, reject) => {
    if (command.signal?.aborted) {
      reject(new OcrError("ocr_aborted"));
      return;
    }
    if (!isAbsolute(command.file)) {
      reject(new OcrError("ocr_unavailable"));
      return;
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command.file, [...command.args], {
        cwd: command.cwd,
        env: { ...command.env },
        shell: false,
        detached: true, // a new process group, so the whole group can be killed
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      reject(new OcrError("ocr_unavailable"));
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLength = 0;
    let stderrLength = 0;
    let stdoutOverflow = false;
    let timedOut = false;
    let aborted = false;
    let exited = false;
    let settled = false;
    let exitCode: number | null = null;
    let spawnFailed = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let graceTimer: NodeJS.Timeout | undefined;

    const cleanup = (): void => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      command.signal?.removeEventListener("abort", onAbort);
    };

    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      action();
    };

    const finish = (): void => {
      settle(() => {
        if (spawnFailed) reject(new OcrError("ocr_unavailable"));
        else if (aborted) reject(new OcrError("ocr_aborted"));
        else if (timedOut) reject(new OcrError("ocr_timeout"));
        else {
          resolve({
            exitCode,
            stdout: Buffer.concat(stdoutChunks),
            stdoutOverflow,
            stderr: Buffer.concat(stderrChunks),
          });
        }
      });
    };

    /** Sends SIGKILL to the process group of the leader. A group that is already empty (ESRCH) is ignored. */
    const signalGroup = (): boolean => {
      if (child.pid === undefined) return false;
      try {
        process.kill(-child.pid, "SIGKILL");
        return true;
      } catch {
        return false; // The group is empty or gone.
      }
    };

    /**
     * Kills the whole process group while the leader still runs (timeout, abort, output overflow). Once the
     * leader has exited this does nothing: its exit callback has already killed the group, and a later signal
     * to `-pid` could hit an unrelated process group that reused the id. Only when the group cannot be
     * signalled and the leader is still running is the leader killed directly.
     */
    const killGroup = (): void => {
      if (exited || child.pid === undefined) return;
      if (!signalGroup()) {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process is already gone.
        }
      }
      // If the exit is never reported, do not hang: settle with the reason we have.
      if (!graceTimer) graceTimer = setTimeout(finish, KILL_GRACE_MS);
    };

    function onAbort(): void {
      aborted = true;
      killGroup();
    }

    command.signal?.addEventListener("abort", onAbort, { once: true });
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, Math.max(1, Math.floor(command.timeoutMs)));

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutOverflow) return;
      const room = command.maxStdoutBytes - stdoutLength;
      if (chunk.length > room) {
        if (room > 0) stdoutChunks.push(chunk.subarray(0, room));
        stdoutLength = command.maxStdoutBytes;
        stdoutOverflow = true;
        killGroup();
        return;
      }
      stdoutChunks.push(chunk);
      stdoutLength += chunk.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const room = command.maxStderrBytes - stderrLength;
      if (room <= 0) return;
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
      stderrChunks.push(kept);
      stderrLength += kept.length;
    });

    child.on("error", () => {
      // Either the process could not start (no pid) or it could not be signalled.
      if (child.pid === undefined) {
        spawnFailed = true;
        exited = true;
        finish();
      }
    });
    child.on("exit", (code) => {
      exited = true;
      exitCode = code;
      // Kill the group once, right now, while its id cannot have been reused: a helper the tool left behind
      // in the same group (with ignored or inherited stdio) must not outlive the job. Output already
      // written is kept. This is the last time the group is signalled.
      signalGroup();
      // Normally "close" follows at once. A helper in another group that kept the pipes open must not hold
      // the job: when the grace is over, the job settles with what was captured. A grace timer started by an
      // earlier kill stays as it is.
      if (!graceTimer) graceTimer = setTimeout(finish, PIPE_GRACE_MS);
    });
    child.on("close", finish);
  });
