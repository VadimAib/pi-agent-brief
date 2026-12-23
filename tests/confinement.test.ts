import { describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createConfinementIntegration,
  resolveConfinementLevel,
  announceSandboxChild,
} from "../src/confinement.ts";

/** Minimal fake ExtensionAPI: only what confinement.ts touches. */
type FakePi = Partial<ExtensionAPI>;

/** A `ToolInfo` needs `description` and `parameters` beyond `name`. */
function toolInfo(name: string): ReturnType<ExtensionAPI["getAllTools"]>[number] {
  return { name, description: name, parameters: {} } as unknown as ReturnType<ExtensionAPI["getAllTools"]>[number];
}

function makePi(overrides: FakePi = {}): ExtensionAPI {
  return overrides as ExtensionAPI;
}

describe("createConfinementIntegration", () => {
  it("reports not loaded when pi-confinement is absent", () => {
    const pi = makePi();
    const integration = createConfinementIntegration(pi);
    expect(integration.isLoaded).toBe(false);
    expect(integration.level).toBeUndefined();
    expect(integration.state).toBeUndefined();
  });

  it("detects pi-confinement via confinement_status tool", () => {
    const pi = makePi({
      getAllTools: () => [
        toolInfo("agent"),
        toolInfo("confinement_status"),
        toolInfo("agent-result"),
      ],
    });
    const integration = createConfinementIntegration(pi);
    expect(integration.isLoaded).toBe(true);
  });

  it("does not break when getAllTools is missing", () => {
    const pi = makePi();
    const integration = createConfinementIntegration(pi);
    expect(integration.isLoaded).toBe(false);
  });

  it("does not break when events is missing", () => {
    const pi = makePi({
      getAllTools: () => [],
    });
    const integration = createConfinementIntegration(pi);
    expect(integration.isLoaded).toBe(false);
  });

  it("updates level from state event on the bus", () => {
    const pi = makePi({
      getAllTools: () => [toolInfo("confinement_status")],
      events: {
        on: (channel: string, handler: (data: unknown) => void): (() => void) => {
          if (channel === "pi-confinement:state") {
            handler({ level: "policy", enabled: true });
          }
          return () => undefined;
        },
        emit: (): void => undefined,
      } as ExtensionAPI["events"],
    });
    const integration = createConfinementIntegration(pi);
    expect(integration.level).toBe("policy");
    expect(integration.state?.enabled).toBe(true);
  });

  it("treats probeError as unavailable via resolveConfinementLevel", () => {
    const pi = makePi({
      getAllTools: () => [toolInfo("confinement_status")],
      events: {
        on: (channel: string, handler: (data: unknown) => void): (() => void) => {
          if (channel === "pi-confinement:state") {
            handler({ level: "none", enabled: false, probeError: "backend unreachable" });
          }
          return () => undefined;
        },
        emit: (): void => undefined,
      } as ExtensionAPI["events"],
    });
    const integration = createConfinementIntegration(pi);
    expect(integration.level).toBe("none");
    expect(integration.state?.probeError).toBe("backend unreachable");
    expect(resolveConfinementLevel(integration)).toBe("unavailable");
  });

  it("returns undefined when not loaded", () => {
    const pi = makePi();
    const integration = createConfinementIntegration(pi);
    expect(resolveConfinementLevel(integration)).toBeUndefined();
  });

  it("returns concrete level when loaded without probeError", () => {
    const pi = makePi({
      getAllTools: () => [toolInfo("confinement_status")],
      events: {
        on: (channel: string, handler: (data: unknown) => void): (() => void) => {
          if (channel === "pi-confinement:state") {
            handler({ level: "kernel", enabled: true });
          }
          return () => undefined;
        },
        emit: (): void => undefined,
      } as ExtensionAPI["events"],
    });
    const integration = createConfinementIntegration(pi);
    expect(resolveConfinementLevel(integration)).toBe("kernel");
  });

  it("subscribe delivers current state immediately and on changes", () => {
    const received: Array<{ level?: string | undefined; enabled?: boolean | undefined }> = [];
    const pi = makePi({
      events: {
        on: (): (() => void) => () => undefined,
        emit: (): void => undefined,
      } as ExtensionAPI["events"],
    });
    const integration = createConfinementIntegration(pi);
    const unsub = integration.subscribe((state) => {
      received.push({ level: state?.level, enabled: state?.enabled });
    });
    // Initial delivery: undefined state.
    expect(received).toEqual([{ level: undefined, enabled: undefined }]);
    expect(typeof unsub).toBe("function");
    unsub();
  });

  it("dispose stops receiving events", () => {
    let onCalls = 0;
    const pi = makePi({
      events: {
        on: (): (() => void) => {
          onCalls += 1;
          return () => undefined;
        },
        emit: (): void => undefined,
      } as ExtensionAPI["events"],
    });
    const integration = createConfinementIntegration(pi);
    const unsub = integration.subscribe(() => undefined);
    integration.dispose();
    unsub();
    expect(onCalls).toBe(1);
  });
});

describe("announceSandboxChild", () => {
  it("emits on the sandbox channel when events is available", () => {
    let emitted: { channel: string; data: unknown } | undefined;
    const pi = makePi({
      events: {
        on: (): (() => void) => () => undefined,
        emit: (channel: string, data: unknown) => {
          emitted = { channel, data };
        },
      } as ExtensionAPI["events"],
    });
    announceSandboxChild({ action: "child-start", level: "policy", pid: 1234 }, pi);
    expect(emitted).toEqual({
      channel: "pi-agent-brief:sandbox",
      data: { action: "child-start", level: "policy", pid: 1234 },
    });
  });

  it("swallows errors when events.emit throws", () => {
    const pi = makePi({
      events: {
        on: (): (() => void) => () => undefined,
        emit: () => {
          throw new Error("bus down");
        },
      } as ExtensionAPI["events"],
    });
    // Should not throw.
    expect(() => announceSandboxChild({ action: "child-stop", level: undefined }, pi)).not.toThrow();
  });

  it("does nothing when events is missing", () => {
    const pi = makePi();
    expect(() => announceSandboxChild({ action: "child-start", level: "none" }, pi)).not.toThrow();
  });
});
