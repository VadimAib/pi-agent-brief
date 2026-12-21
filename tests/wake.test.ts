/**
 * tests/wake.test.ts — Q108: the wake-up lifecycle, extracted to `src/wake.ts` (Q104/Q111).
 *
 * `tests/wakeup.test.ts` pins the same behaviour through the extension; this file pins the
 * module directly: the debounce, the busy/dialog gates and the quiet-after-abort rule.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  takeUnreported: vi.fn(),
}));

vi.mock("../src/jobs.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/jobs.ts")>();
  return { ...actual, takeUnreported: mocks.takeUnreported };
});

import { createWake } from "../src/wake.ts";

const ready = [{ jobId: "job1", job: { status: "completed", label: "x", durationMs: 100, content: "digest" } }];

function api(): { sendMessage: ReturnType<typeof vi.fn> } {
  return { sendMessage: vi.fn() };
}

afterEach(() => {
  vi.useRealTimers();
  mocks.takeUnreported.mockReset();
});

describe("createWake (Q108)", () => {
  it("flushes a finished job with triggerTurn true", () => {
    mocks.takeUnreported.mockReturnValue(ready);
    const pi = api();
    createWake(pi as never, { busy: () => false, quiet: () => false, uiPrompts: () => 0 }).flush();

    expect(pi.sendMessage).toHaveBeenCalledOnce();
    const [, options] = pi.sendMessage.mock.calls[0]!;
    expect(options.triggerTurn).toBe(true);
  });

  it("does not start a turn after an abort", () => {
    mocks.takeUnreported.mockReturnValue(ready);
    const pi = api();
    createWake(pi as never, { busy: () => false, quiet: () => true, uiPrompts: () => 0 }).flush();

    const [, options] = pi.sendMessage.mock.calls[0]!;
    expect(options.triggerTurn).toBe(false);
  });

  it("does nothing when no job is ready", () => {
    mocks.takeUnreported.mockReturnValue([]);
    const pi = api();
    createWake(pi as never, { busy: () => false, quiet: () => false, uiPrompts: () => 0 }).flush();

    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("waits for the session to settle before delivering", () => {
    vi.useFakeTimers();
    mocks.takeUnreported.mockReturnValue(ready);
    const pi = api();
    let busy = true;
    const wake = createWake(pi as never, { busy: () => busy, quiet: () => false, uiPrompts: () => 0 });

    wake.schedule();
    vi.advanceTimersByTime(300);
    expect(pi.sendMessage).not.toHaveBeenCalled();

    busy = false;
    wake.schedule();
    vi.advanceTimersByTime(300);
    expect(pi.sendMessage).toHaveBeenCalledOnce();
  });

  it("waits for an open dialog", () => {
    vi.useFakeTimers();
    mocks.takeUnreported.mockReturnValue(ready);
    const pi = api();
    let dialogs = 1;
    const wake = createWake(pi as never, { busy: () => false, quiet: () => false, uiPrompts: () => dialogs });

    wake.schedule();
    vi.advanceTimersByTime(300);
    expect(pi.sendMessage).not.toHaveBeenCalled();

    dialogs = 0;
    wake.schedule();
    vi.advanceTimersByTime(300);
    expect(pi.sendMessage).toHaveBeenCalledOnce();
  });
});
