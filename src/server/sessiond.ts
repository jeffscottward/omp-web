#!/usr/bin/env node
import { mkdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import Fastify from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import { WorkspaceActivityService } from "./activity/workspaceActivityService.js";
import { registerWorkspaceActivityRoutes } from "./activity/workspaceActivityRoutes.js";
import { SessionEventHub } from "./realtime/sessionEventHub.js";
import { AuthService } from "./sessions/authService.js";
import { registerAuthRoutes } from "./sessions/authRoutes.js";
import { PiSessionService } from "./sessions/piSessionService.js";
import { createPiSessionManagerGateway } from "./sessions/piSessionManagerGateway.js";
import { registerSessionRoutes } from "./sessions/sessionRoutes.js";
import { ProjectScopedSpawnTargetResolver } from "./sessions/spawnTargetResolver.js";
import { OmpAcpSessionService } from "./sessions/ompAcpSessionService.js";
import { activeAgentSessionDir, selectSessionDaemonService, sessionDaemonRuntimeCapabilities, sessionDaemonRuntimeComponentForHealth } from "./sessions/sessionDaemonService.js";
import type { SessionDaemonHealth, SessionDaemonService } from "./sessions/sessionService.js";
import { ProjectService } from "./projects/projectService.js";
import { ProjectStore } from "./storage/projectStore.js";
import { WorkspaceService } from "./workspaces/workspaceService.js";
import { sessiondSocketPath } from "../sessiond/config.js";
import { TerminalService } from "./terminals/terminalService.js";
import { registerTerminalRoutes } from "./terminals/terminalRoutes.js";
import { getPiWebRuntimeComponent } from "./piWebStatus.js";
import { agentSessionDirEnvKeys, effectivePiWebConfig, maxUploadBytes } from "../config.js";
import { createActiveAgentProfileDescriptor } from "../sessiond/activeAgentProfile.js";
import { runSessionDaemonStartup } from "./sessiond/sessionDaemonStartup.js";

const daemonEnvironment: NodeJS.ProcessEnv = Object.freeze({ ...process.env });
const { config } = effectivePiWebConfig({ env: daemonEnvironment });
const activeAgentProfile = createActiveAgentProfileDescriptor({
  command: config.agent.command,
  dir: config.agent.dir,
  sessionDirEnvKeys: agentSessionDirEnvKeys(config.agent.command),
});
const app = Fastify({ logger: true, bodyLimit: maxUploadBytes(daemonEnvironment, config) });
await app.register(fastifyWebsocket);

await runSessionDaemonStartup({
  logger: app.log,
  createRuntime() {
    const eventHub = new SessionEventHub();
    const workspaceActivity = new WorkspaceActivityService(eventHub);
    const auth = new AuthService({ agentDir: activeAgentProfile.dir });
    const spawnTargets = config.spawnSessions
      ? new ProjectScopedSpawnTargetResolver({ projects: new ProjectService(new ProjectStore()), workspaces: new WorkspaceService() })
      : undefined;
    const selectedSessions = selectSessionDaemonService(activeAgentProfile, {
      createOmp(profile) {
        activeAgentSessionDir(profile, daemonEnvironment);
        return new OmpAcpSessionService(eventHub, {
          command: profile.command,
          agentDir: profile.dir,
          env: daemonEnvironment,
          workspaceActivity,
        });
      },
      createPi(profile) {
        return new PiSessionService(eventHub, {
          modelRegistry: auth.modelRegistry,
          agentDir: profile.dir,
          workspaceActivity,
          logger: app.log,
          ...(spawnTargets === undefined ? {} : { spawnTargets }),
          subsessionsEnabled: spawnTargets !== undefined && config.subsessions,
          sessionManager: createPiSessionManagerGateway({
            agentDir: profile.dir,
            env: daemonEnvironment,
            sessionDirEnvKeys: profile.sessionDirEnvKeys,
          }),
        });
      },
    });
    const sessions = selectedSessions.service;
    if (selectedSessions.kind === "pi") {
      auth.subscribe((change) => { selectedSessions.service.applyAuthChange(change); });
    }
    const terminals = new TerminalService(eventHub, workspaceActivity);
    const runtimeComponent = Object.freeze({
      ...getPiWebRuntimeComponent("sessiond", sessionDaemonRuntimeCapabilities(selectedSessions.kind)),
      activeAgentProfile,
    });
    return { eventHub, workspaceActivity, auth, sessions, terminals, activeAgentProfile, runtimeComponent };
  },
  registerRoutes({ eventHub, workspaceActivity, auth, sessions, terminals, runtimeComponent }) {
    registerWorkspaceActivityRoutes(app, workspaceActivity);
    registerAuthRoutes(app, auth);
    registerSessionRoutes(app, sessions, eventHub);
    registerTerminalRoutes(app, terminals);

    app.get("/health", () => {
      const serviceHealth = sessionServiceHealth(sessions);
      const advertisedRuntime = sessionDaemonRuntimeComponentForHealth(runtimeComponent, serviceHealth);
      return {
        ok: serviceHealth.ok,
        ...(serviceHealth.error === undefined ? {} : { error: serviceHealth.error }),
        activeSessions: sessions.activeCount(),
        checkedAt: new Date().toISOString(),
        version: {
          component: runtimeComponent.component,
          label: runtimeComponent.label,
          ...(runtimeComponent.runtimeVersion === undefined ? {} : { runtimeVersion: runtimeComponent.runtimeVersion }),
          stale: false,
          available: advertisedRuntime.available,
          ...(advertisedRuntime.error === undefined ? {} : { error: advertisedRuntime.error }),
        },
      };
    });

    app.get("/runtime", () => sessionDaemonRuntimeComponentForHealth(runtimeComponent, sessionServiceHealth(sessions)));
  },
  async listen({ auth, sessions, terminals }) {
    let shuttingDown = false;
    async function shutdown(signal: NodeJS.Signals): Promise<void> {
      if (shuttingDown) return;
      shuttingDown = true;
      app.log.info({ signal }, "shutting down session daemon");
      terminals.dispose();
      auth.dispose();
      await sessions.dispose();
      await app.close();
    }

    process.once("SIGINT", (signal) => { void shutdown(signal); });
    process.once("SIGTERM", (signal) => { void shutdown(signal); });

    const portValue = daemonEnvironment["PI_WEB_SESSIOND_PORT"];
    const port = portValue !== undefined && portValue !== "" ? Number(portValue) : undefined;
    const host = daemonEnvironment["PI_WEB_SESSIOND_HOST"] ?? "127.0.0.1";

    if (port !== undefined) {
      await app.listen({ port, host });
    } else {
      const path = sessiondSocketPath();
      await mkdir(dirname(path), { recursive: true });
      await rm(path, { force: true });
      await app.listen({ path });
      process.on("exit", () => void rm(path, { force: true }));
    }
  },
});

function sessionServiceHealth(service: SessionDaemonService): SessionDaemonHealth {
  return service.health?.() ?? { ok: true };
}
