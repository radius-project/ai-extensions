import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/support/browser/fakes.js";
import { reconcileApplicationDelete } from "./application-delete-reconciliation.js";

describe("reconcileApplicationDelete", () => {
  afterEach(() => vi.useRealTimers());

  it("finds a correlated run that becomes visible after the first read", async () => {
    vi.useFakeTimers();
    const findRun = vi
      .fn<() => Promise<number | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(42);
    const result = reconcileApplicationDelete(findRun);
    await vi.advanceTimersByTimeAsync(250);
    await expect(result).resolves.toBe(42);
    expect(findRun).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("discards a stalled lookup's result after the budget", async () => {
    vi.useFakeTimers();
    const lookup = createDeferred<number>();
    const findRun = vi.fn(() => lookup.promise);
    const result = reconcileApplicationDelete(findRun);
    await vi.advanceTimersByTimeAsync(4000);
    await expect(result).resolves.toBeNull();
    lookup.resolve(42);
    await expect(result).resolves.toBeNull();
    expect(findRun).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops after three reads when no correlated run appears", async () => {
    vi.useFakeTimers();
    const findRun = vi.fn(async () => null);
    const result = reconcileApplicationDelete(findRun);
    await vi.advanceTimersByTimeAsync(999);
    expect(findRun).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBeNull();
    expect(findRun).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not start a follow-up read when its delay crosses the deadline", async () => {
    vi.useFakeTimers();
    const lookup = createDeferred<null>();
    const findRun = vi.fn(() => lookup.promise);
    const result = reconcileApplicationDelete(findRun);
    await vi.advanceTimersByTimeAsync(3950);
    lookup.resolve(null);
    await vi.advanceTimersByTimeAsync(50);
    await expect(result).resolves.toBeNull();
    expect(findRun).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up the deadline when lookup rejects", async () => {
    vi.useFakeTimers();
    await expect(
      reconcileApplicationDelete(async () => {
        throw new Error("Observation refused");
      })
    ).rejects.toThrow("Observation refused");
    expect(vi.getTimerCount()).toBe(0);
  });
});
