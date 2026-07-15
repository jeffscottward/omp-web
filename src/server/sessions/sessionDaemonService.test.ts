import { describe, expect, it, vi } from "vitest";
import { PI_WEB_CAPABILITIES, SESSIOND_RUNTIME_CAPABILITIES } from "../../shared/capabilities.js";
import type { ActiveAgentProfileDescriptor, PiWebRuntimeComponent } from "../../shared/apiTypes.js";
import {
  activeAgentSessionDir,
  selectSessionDaemonService,
  sessionDaemonRuntimeCapabilities,
  sessionDaemonRuntimeComponentForHealth,
} from "./sessionDaemonService.js";

function profile(command: string, sessionDirEnvKeys: string[] = ["PI_WEB_AGENT_SESSION_DIR"]): ActiveAgentProfileDescriptor {
  return {
    schemaVersion: 1,
    revision: `sha256:${"0".repeat(64)}`,
    command,
    dir: command === "omp" ? "/profiles/omp" : "/profiles/pi",
    sessionDirEnvKeys,
  };
}

describe("session daemon service selection", () => {
  it("selects the daemon-owned ACP service for OMP and other ACP commands", () => {
    const createOmp = vi.fn(() => ({ service: "omp" }));
    const createPi = vi.fn(() => ({ service: "pi" }));
    const activeProfile = profile("omp");

    expect(selectSessionDaemonService(activeProfile, { createOmp, createPi })).toEqual({
      kind: "omp-acp",
      service: { service: "omp" },
    });
    expect(createOmp).toHaveBeenCalledWith(activeProfile);
    expect(createPi).not.toHaveBeenCalled();
  });

  it("preserves the explicit Pi SDK fallback only for Pi companion commands", () => {
    const createOmp = vi.fn(() => ({ service: "omp" }));
    const createPi = vi.fn(() => ({ service: "pi" }));
    const activeProfile = profile("pi", ["PI_WEB_AGENT_SESSION_DIR", "PI_CODING_AGENT_SESSION_DIR"]);

    expect(selectSessionDaemonService(activeProfile, { createOmp, createPi })).toEqual({
      kind: "pi",
      service: { service: "pi" },
    });
    expect(createPi).toHaveBeenCalledWith(activeProfile);
    expect(createOmp).not.toHaveBeenCalled();
  });

  it("derives truthful capabilities from the selected backend", () => {
    expect(sessionDaemonRuntimeCapabilities("omp-acp")).toEqual([
      PI_WEB_CAPABILITIES.sessionsPersistedState,
    ]);
    expect(sessionDaemonRuntimeCapabilities("pi")).toBe(SESSIOND_RUNTIME_CAPABILITIES);
  });

  it("reflects current session-service failure in the advertised runtime", () => {
    const component: PiWebRuntimeComponent = {
      component: "sessiond",
      label: "Session daemon",
      runtimeVersion: "1.0.0",
      available: true,
      capabilities: [PI_WEB_CAPABILITIES.sessionsPersistedState],
    };

    expect(sessionDaemonRuntimeComponentForHealth(component, { ok: true })).toBe(component);
    expect(sessionDaemonRuntimeComponentForHealth(component, { ok: false, error: "OMP ACP process exited" })).toEqual({
      ...component,
      available: false,
      error: "OMP ACP process exited",
    });
  });

  it("rejects OMP custom session directories because ACP discovery ignores them", () => {
    const activeProfile = profile("omp");
    const env = {
      PI_WEB_AGENT_SESSION_DIR: "/active/sessions",
      PI_CODING_AGENT_SESSION_DIR: "/ambient/pi/sessions",
    };

    expect(() => {
      activeAgentSessionDir(activeProfile, env);
    }).toThrow("OMP ACP does not support PI_WEB_AGENT_SESSION_DIR because session discovery ignores custom directories");
    expect(() => {
      activeAgentSessionDir(activeProfile, {
        PI_CODING_AGENT_SESSION_DIR: "/ambient/pi/sessions",
      });
    }).not.toThrow();
  });

  it("rejects Windows-cased OMP custom session-directory overrides", () => {
    expect(() => {
      activeAgentSessionDir(profile("omp"), {
        Pi_Web_Agent_Session_Dir: "/active/sessions",
      }, "win32");
    }).toThrow("OMP ACP does not support PI_WEB_AGENT_SESSION_DIR because session discovery ignores custom directories");
  });

  it("rejects relative active-profile session directories", () => {
    expect(() => {
      activeAgentSessionDir(profile("omp"), {
        PI_WEB_AGENT_SESSION_DIR: "relative/sessions",
      });
    }).toThrow("OMP ACP session directory must be absolute");
  });
});
