/**
 * tests/events.test.ts — F5: lifecycle events.
 *
 * The extension listens to host events (`pi.on`) but does it emit its own on
 * `pi.events`? This test loads the extension with a mock ExtensionAPI and asserts
 * that no `pi.events.emit` calls happen during wiring. If it stays green, F5's
 * answer is unambiguous: v1 emits no lifecycle events; observability is via
 * `appendEntry` records only (F7 covered separately).
 */

import { describe, expect, it, vi } from "vitest";

const emitted: string[] = [];

vi.mock("@earendil-works/pi-coding-agent", () => ({
  RpcClient: vi.fn(() => ({
    start: vi.fn(),
    stop: vi.fn(),
    onEvent: vi.fn(),
    getStderr: vi.fn(() => ""),
    prompt: vi.fn(),
    followUp: vi.fn(),
    abort: vi.fn(),
    waitForIdle: vi.fn(),
    getSessionStats: vi.fn(),
    getLastAssistantText: vi.fn(),
  })),
  getAgentDir: vi.fn(() => "/global/agents"),
}));

import agentExtension from "../src/index.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function makeApi(): ExtensionAPI {
  const onHandlers: Record<string, Array<(event: unknown) => void>> = {};
  return {
    on: vi.fn((event: string, handler: (event: unknown) => void) => {
      if (!onHandlers[event]) onHandlers[event] = [];
      onHandlers[event].push(handler);
      return () => {};
    }),
    registerTool: vi.fn(),
    registerCommand: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn((name: string) => (name === "agent-sync" ? "true" : undefined)),
    events: {
      on: vi.fn(),
      emit: vi.fn((event: string) => {
        emitted.push(event);
      }),
    },
    sessionManager: {
      getBranch: vi.fn((): unknown => undefined),
    },
    ui: {
      notify: vi.fn(),
    },
  } as unknown as ExtensionAPI & { _onHandlers: Record<string, Array<(event: unknown) => void>> };
}

describe("F5 — no lifecycle events are emitted in v1", () => {
  it("wiring does not emit any events", () => {
    emitted.length = 0;
    const api = makeApi();
    agentExtension(api);
    expect(emitted).toEqual([]);
    expect(api.events.emit).not.toHaveBeenCalled();
  });

  it("registers handlers for host events but never calls events.emit", () => {
    const api = makeApi();
    agentExtension(api);
    expect(api.on).toHaveBeenCalled();
    expect(api.registerTool).toHaveBeenCalled();
    expect(api.registerCommand).toHaveBeenCalled();
    expect(api.events.emit).not.toHaveBeenCalled();
  });
});
