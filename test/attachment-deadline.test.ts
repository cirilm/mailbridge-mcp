/** `withDeadline` releases its timer and its caller listener when the request ends, even if the work never settles. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdapterError } from "../src/adapters/errors.js";
import { withDeadline } from "../src/tools/read.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const never = (): Promise<never> => new Promise<never>(() => undefined);

describe("withDeadline cleanup", () => {
  it("clears the timer and the listener at the deadline, for work that never settles", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    const pending = withDeadline(never, 1000, caller.signal);
    const outcome = pending.catch((err: unknown) => err);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome).toBeInstanceOf(AdapterError);
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("clears the timer and the listener when the caller aborts, for work that never settles", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    const outcome = withDeadline(never, 60_000, caller.signal).catch((err: unknown) => err);
    caller.abort();
    expect(await outcome).toBeInstanceOf(AdapterError);
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("aborts the work's signal and reports expired() once stopped", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    let expired: (() => boolean) | undefined;
    const outcome = withDeadline(
      (e, s) => {
        signal = s;
        expired = e;
        return never();
      },
      50,
    ).catch((err: unknown) => err);
    expect(expired?.()).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    await outcome;
    expect(signal?.aborted).toBe(true);
    expect(expired?.()).toBe(true);
  });

  it("clears everything after normal completion and after a failure", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    expect(await withDeadline(async () => 5, 1000, caller.signal)).toBe(5);
    expect(vi.getTimerCount()).toBe(0);
    await expect(
      withDeadline(async () => {
        throw new AdapterError("not_found");
      }, 1000, caller.signal),
    ).rejects.toBeInstanceOf(AdapterError);
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it("never starts the work for a caller that is already aborted", async () => {
    const caller = new AbortController();
    caller.abort();
    const work = vi.fn(async () => 1);
    await expect(withDeadline(work, 1000, caller.signal)).rejects.toBeInstanceOf(AdapterError);
    expect(work).not.toHaveBeenCalled();
  });
});
