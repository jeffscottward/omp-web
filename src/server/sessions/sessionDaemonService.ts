import { isAbsolute } from "node:path";
import { OMP_ACP_SESSIOND_RUNTIME_CAPABILITIES, SESSIOND_RUNTIME_CAPABILITIES, type PiWebCapability } from "../../shared/capabilities.js";
import type { ActiveAgentProfileDescriptor, PiWebRuntimeComponent } from "../../shared/apiTypes.js";
import { isPiCompanionCommand } from "../../shared/activeAgentProfile.js";
import type { SessionDaemonHealth } from "./sessionService.js";

export interface SessionDaemonServiceFactories<OmpService, PiService> {
  createOmp(profile: ActiveAgentProfileDescriptor): OmpService;
  createPi(profile: ActiveAgentProfileDescriptor): PiService;
}

export type SelectedSessionDaemonService<OmpService, PiService> =
  | { kind: "omp-acp"; service: OmpService }
  | { kind: "pi"; service: PiService };

export function selectSessionDaemonService<OmpService, PiService>(
  profile: ActiveAgentProfileDescriptor,
  factories: SessionDaemonServiceFactories<OmpService, PiService>,
): SelectedSessionDaemonService<OmpService, PiService> {
  if (isPiCompanionCommand(profile.command)) {
    return { kind: "pi", service: factories.createPi(profile) };
  }
  return { kind: "omp-acp", service: factories.createOmp(profile) };
}

export function sessionDaemonRuntimeCapabilities(kind: SelectedSessionDaemonService<unknown, unknown>["kind"]): readonly PiWebCapability[] {
  return kind === "pi" ? SESSIOND_RUNTIME_CAPABILITIES : OMP_ACP_SESSIOND_RUNTIME_CAPABILITIES;
}

export function sessionDaemonRuntimeComponentForHealth(
  component: PiWebRuntimeComponent,
  health: SessionDaemonHealth,
): PiWebRuntimeComponent {
  if (health.ok) return component;
  return {
    ...component,
    available: false,
    ...(health.error === undefined ? {} : { error: health.error }),
  };
}

export function activeAgentSessionDir(
  profile: ActiveAgentProfileDescriptor,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = globalThis.process.platform,
): undefined {
  for (const key of profile.sessionDirEnvKeys) {
    const matchingKeys = platform === "win32"
      ? Object.keys(env).filter((candidate) => candidate.toLowerCase() === key.toLowerCase())
      : [key];
    for (const matchingKey of matchingKeys) {
      const value = env[matchingKey];
      if (value === undefined || value === "") continue;
      if (!isAbsolute(value)) throw new Error("OMP ACP session directory must be absolute");
      throw new Error(
        `OMP ACP does not support ${key} because session discovery ignores custom directories; remove it and restart pi-web-sessiond`,
      );
    }
  }
  return undefined;
}
