import type {
  AvailableCommand,
  ContentBlock,
  ListSessionsRequest,
  NewSessionResponse,
  SessionConfigOption,
  SessionInfo as AcpSessionInfo,
  SessionModeState,
  SessionNotification,
  SessionUpdate,
  ToolCall,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import type {
  SavedPromptAttachment,
  SessionBulkArchiveResponse,
  SessionBulkDeleteArchivedResponse,
  SessionBulkMutationRef,
  SessionInfo,
  SessionModel,
  SessionStatus,
  SlashCommand,
} from "../../shared/apiTypes.js";
import type { WorkspaceActivityService } from "../activity/workspaceActivityService.js";
import type { SessionEventHub } from "../realtime/sessionEventHub.js";
import type {
  ClientArchiveSessionsResponse,
  ClientCommandResult,
  ClientMessagePage,
  ClientSessionCleanupExecuteResponse,
  ClientSessionCleanupPreviewResponse,
} from "../types.js";
import { pageMessagesAtSafeBoundary } from "./messagePaging.js";
import type { NormalizedSessionCleanupRequest } from "./sessionCleanup.js";
import type { SessionDaemonHealth, SessionDaemonService, SessionRouteLookup } from "./sessionService.js";
import {
  startOmpAcpProcess,
  type OmpAcpProcessRuntime,
  type StartOmpAcpProcessOptions,
} from "./ompAcpProcess.js";

type AcpSelectConfigOption = Extract<SessionConfigOption, { type: "select" }>;
type BrowserMessageRole = "user" | "assistant";

interface BrowserMessage {
  role: BrowserMessageRole | "toolResult";
  content: unknown;
  toolCallId?: string;
  toolName?: string;
  details?: unknown;
  isError?: boolean;
}

interface ToolState {
  toolCallId: string;
  title: string;
  kind?: string;
  status?: string;
  content?: unknown;
  rawInput?: unknown;
  rawOutput?: unknown;
}

interface SessionState {
  info: SessionInfo;
  loaded: boolean;
  replayAvailable: boolean;
  replaying: boolean;
  loading: Promise<void> | undefined;
  messages: BrowserMessage[];
  messageIndexes: Map<string, number>;
  lastMessageIndex: number | undefined;
  lastMessageRole: BrowserMessageRole | undefined;
  activePromptAssistantIndex: number | undefined;
  isStreaming: boolean;
  configOptions: SessionConfigOption[];
  modes: SessionModeState | undefined;
  commands: AvailableCommand[];
  usage: { used: number; size: number; cost?: number } | undefined;
  toolResultIndexes: Map<string, number>;
  tools: Map<string, ToolState>;
}

export type OmpAcpEventSink = Pick<SessionEventHub, "publish" | "publishGlobal">;
export type OmpAcpWorkspaceActivity = Pick<WorkspaceActivityService, "applySessionStatus" | "reconcileSessionActivity" | "removeSession">;

export interface OmpAcpSessionServiceOptions {
  command: string;
  agentDir: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  shutdownTimeoutMs?: number;
  workspaceActivity?: OmpAcpWorkspaceActivity;
  startProcess?: (options: StartOmpAcpProcessOptions) => Promise<OmpAcpProcessRuntime>;
}

const ARCHIVE_UNSUPPORTED = "OMP ACP does not expose session archive operations";
const CLEANUP_UNSUPPORTED = "OMP ACP does not expose PI WEB session cleanup operations";
const ATTACHMENTS_UNSUPPORTED = "OMP ACP prompt attachments are not supported yet; save files in the workspace and reference their paths in the prompt";
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2_000;
const MAX_PENDING_NOTIFICATIONS = 256;
const MAX_PENDING_NOTIFICATIONS_PER_SESSION = 64;
const MAX_PENDING_NOTIFICATION_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_NOTIFICATION_BYTES_PER_SESSION = 4 * 1024 * 1024;

export class OmpAcpSessionService implements SessionDaemonService {
  private readonly states = new Map<string, SessionState>();
  private readonly catalog = new Map<string, SessionInfo>();
  private readonly pendingNotifications = new Map<string, SessionNotification[]>();
  private readonly pendingNotificationBytesBySession = new Map<string, number>();
  private readonly stateLoads = new Map<string, Promise<SessionState>>();
  private readonly pendingPromptStarts = new Set<string>();
  private pendingNotificationCount = 0;
  private pendingNotificationBytes = 0;
  private readonly now: () => Date;
  private readonly startProcess: (options: StartOmpAcpProcessOptions) => Promise<OmpAcpProcessRuntime>;
  private readonly env: NodeJS.ProcessEnv;
  private readonly shutdownTimeoutMs: number;
  private runtimePromise?: Promise<OmpAcpProcessRuntime>;
  private runtime?: OmpAcpProcessRuntime;
  private processFailure?: Error;
  private disposePromise?: Promise<void>;
  private disposed = false;

  constructor(
    private readonly events: OmpAcpEventSink,
    private readonly options: OmpAcpSessionServiceOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    this.startProcess = options.startProcess ?? startOmpAcpProcess;
    this.env = { ...(options.env ?? process.env) };
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  }

  activeCount(): number {
    return this.states.size;
  }

  health(): SessionDaemonHealth {
    if (this.processFailure !== undefined) return { ok: false, error: this.processFailure.message };
    if (this.disposed) return { ok: false, error: "OMP ACP session service is shutting down" };
    return { ok: true };
  }

  async list(cwd: string): Promise<SessionInfo[]> {
    return this.listSessions(cwd);
  }

  async start(cwd: string): Promise<SessionInfo> {
    const runtime = await this.ensureRuntime();
    const response = await runtime.agent.newSession({ cwd, mcpServers: [] });
    const info = this.createSessionInfo({ sessionId: response.sessionId, cwd });
    const state = this.createState(info, true);
    this.states.set(info.id, state);
    this.catalog.set(info.id, info);
    this.applySetup(state, response);
    this.events.publish(info.id, { type: "session.created", session: info });
    this.events.publishGlobal({ type: "session.created", session: info });
    this.drainPendingNotifications(info.id);
    this.publishStatus(state);
    return info;
  }

  async messages(ref: SessionRouteLookup, page?: { before?: number; limit?: number }): Promise<BrowserMessage[] | ClientMessagePage> {
    const state = await this.requireState(ref);
    if (!state.replayAvailable) {
      throw new Error("OMP ACP resumed this session without replay; message history requires session/load support");
    }
    return pageMessagesAtSafeBoundary([...state.messages], page);
  }

  async status(ref: SessionRouteLookup): Promise<SessionStatus> {
    return this.statusFromState(await this.requireState(ref));
  }

  clearQueue(ref: SessionRouteLookup): Promise<SessionStatus> {
    void ref;
    return Promise.reject(new Error("OMP ACP does not expose PI WEB prompt queueing; wait for the current turn or abort it first"));
  }

  async availableModels(ref: SessionRouteLookup): Promise<SessionModel[]> {
    const state = await this.requireState(ref);
    const option = this.selectConfigOption(state, "model");
    return option === undefined ? [] : modelChoices(option);
  }

  async setModel(ref: SessionRouteLookup, provider: string, modelId: string): Promise<SessionStatus> {
    const state = await this.requireState(ref);
    const option = this.requireSelectConfigOption(state, "model", "OMP ACP did not advertise a model selector for this session");
    const choices = modelChoices(option);
    const requested = choices.find((choice) => choice.id === modelId && (choice.provider === undefined || provider === "" || choice.provider === provider))
      ?? choices.find((choice) => choice.id === `${provider}/${modelId}`);
    if (requested?.id === undefined) throw new Error(`Model ${provider}/${modelId} is not available for this OMP ACP session`);
    await this.setConfigOption(state, option, requested.id);
    return this.statusFromState(state);
  }

  async cycleModel(ref: SessionRouteLookup, direction: "forward" | "backward"): Promise<SessionStatus> {
    const state = await this.requireState(ref);
    const option = this.requireSelectConfigOption(state, "model", "OMP ACP did not advertise a model selector for this session");
    const values = selectValues(option);
    if (values.length === 0) throw new Error("OMP ACP advertised an empty model selector");
    const currentIndex = Math.max(0, values.indexOf(option.currentValue));
    const offset = direction === "forward" ? 1 : -1;
    const nextIndex = (currentIndex + offset + values.length) % values.length;
    const nextValue = values[nextIndex];
    if (nextValue === undefined) throw new Error("OMP ACP model selector state is inconsistent");
    await this.setConfigOption(state, option, nextValue);
    return this.statusFromState(state);
  }

  async availableThinkingLevels(ref: SessionRouteLookup): Promise<string[]> {
    const state = await this.requireState(ref);
    const option = this.selectConfigOption(state, "thought_level");
    if (option !== undefined) return selectValues(option);
    return state.modes?.availableModes.map((mode) => mode.id) ?? [];
  }

  async setThinkingLevel(ref: SessionRouteLookup, level: string): Promise<SessionStatus> {
    const state = await this.requireState(ref);
    const option = this.selectConfigOption(state, "thought_level");
    if (option !== undefined) {
      if (!selectValues(option).includes(level)) throw new Error(`Thinking level ${JSON.stringify(level)} is not available for this OMP ACP session`);
      await this.setConfigOption(state, option, level);
      return this.statusFromState(state);
    }
    if (state.modes?.availableModes.some((mode) => mode.id === level) !== true) {
      throw new Error("OMP ACP did not advertise a thinking-level selector for this session");
    }
    const runtime = await this.ensureRuntime();
    await runtime.agent.setSessionMode({ sessionId: state.info.id, modeId: level });
    state.modes = { ...state.modes, currentModeId: level };
    this.publishStatus(state);
    return this.statusFromState(state);
  }

  async cycleThinkingLevel(ref: SessionRouteLookup): Promise<SessionStatus> {
    const state = await this.requireState(ref);
    const levels = await this.availableThinkingLevels(state.info);
    if (levels.length === 0) throw new Error("OMP ACP did not advertise thinking levels for this session");
    const current = this.thinkingLevel(state);
    const currentIndex = Math.max(0, levels.indexOf(current ?? ""));
    const nextLevel = levels[(currentIndex + 1) % levels.length];
    if (nextLevel === undefined) throw new Error("OMP ACP thinking-level selector state is inconsistent");
    return this.setThinkingLevel(state.info, nextLevel);
  }

  async commands(ref: SessionRouteLookup): Promise<SlashCommand[]> {
    const state = await this.requireState(ref);
    return state.commands.map((command) => ({
      name: command.name,
      ...(command.description === "" ? {} : { description: command.description }),
      source: "extension" as const,
    }));
  }

  async prompt(ref: SessionRouteLookup, text: unknown, streamingBehavior?: unknown, attachments?: unknown): Promise<void> {
    if (typeof text !== "string") throw new Error("text field must be a string");
    if (streamingBehavior !== undefined && streamingBehavior !== null) {
      throw new Error("OMP ACP does not expose PI WEB prompt queueing; wait for the current turn or abort it first");
    }
    if (Array.isArray(attachments) ? attachments.length > 0 : attachments !== undefined && attachments !== null) {
      throw new Error(ATTACHMENTS_UNSUPPORTED);
    }
    const sessionId = typeof ref === "string" ? ref : ref.id;
    if (this.pendingPromptStarts.has(sessionId)) throw new Error("OMP ACP session is already processing a prompt; wait for it to finish or abort it first");
    this.pendingPromptStarts.add(sessionId);
    let state: SessionState;
    let runtime: OmpAcpProcessRuntime;
    try {
      state = await this.requireState(ref);
      runtime = await this.ensureRuntime();
      if (state.isStreaming) throw new Error("OMP ACP session is already processing a prompt; wait for it to finish or abort it first");
    } finally {
      this.pendingPromptStarts.delete(sessionId);
    }
    const userMessage: BrowserMessage = { role: "user", content: text };
    state.messages.push(userMessage);
    state.lastMessageIndex = state.messages.length - 1;
    state.lastMessageRole = "user";
    state.activePromptAssistantIndex = undefined;
    state.info = { ...state.info, messageCount: state.messages.length, modified: this.now().toISOString() };
    this.catalog.set(state.info.id, state.info);
    state.isStreaming = true;
    this.events.publish(state.info.id, { type: "message.append", message: userMessage });
    this.events.publish(state.info.id, { type: "agent.start" });
    this.publishStatus(state);

    const promptPromise = runtime.agent.prompt({
      sessionId: state.info.id,
      prompt: [{ type: "text", text }],
    });
    void promptPromise.then(() => {
      if (this.disposed) return;
      state.isStreaming = false;
      const message = state.activePromptAssistantIndex === undefined ? undefined : state.messages[state.activePromptAssistantIndex];
      this.events.publish(state.info.id, { type: "agent.end" });
      this.events.publish(state.info.id, message === undefined ? { type: "message.end" } : { type: "message.end", message });
      state.info = { ...state.info, messageCount: state.messages.length, modified: this.now().toISOString() };
      this.catalog.set(state.info.id, state.info);
      this.publishStatus(state);
    }).catch((error: unknown) => {
      if (this.disposed || this.processFailure !== undefined) return;
      state.isStreaming = false;
      this.events.publish(state.info.id, { type: "session.error", message: error instanceof Error ? error.message : String(error) });
      this.events.publish(state.info.id, { type: "agent.end" });
      this.publishStatus(state);
    });
  }

  saveAttachments(ref: SessionRouteLookup, attachments: unknown, folder?: string): Promise<SavedPromptAttachment[]> {
    void ref;
    void attachments;
    void folder;
    return Promise.reject(new Error(ATTACHMENTS_UNSUPPORTED));
  }

  cleanupPreview(request: NormalizedSessionCleanupRequest): Promise<ClientSessionCleanupPreviewResponse> {
    void request;
    return Promise.reject(new Error(CLEANUP_UNSUPPORTED));
  }

  cleanup(request: NormalizedSessionCleanupRequest): Promise<ClientSessionCleanupExecuteResponse> {
    void request;
    return Promise.reject(new Error(CLEANUP_UNSUPPORTED));
  }

  archiveMany(refs: readonly SessionBulkMutationRef[]): Promise<SessionBulkArchiveResponse> {
    void refs;
    return Promise.reject(new Error(ARCHIVE_UNSUPPORTED));
  }

  deleteArchivedMany(refs: readonly SessionBulkMutationRef[]): Promise<SessionBulkDeleteArchivedResponse> {
    void refs;
    return Promise.reject(new Error(ARCHIVE_UNSUPPORTED));
  }

  shell(ref: SessionRouteLookup, text: string): Promise<void> {
    void ref;
    void text;
    return Promise.reject(new Error("OMP ACP does not expose PI WEB shell execution; use the agent prompt or a workspace terminal"));
  }

  async runCommand(ref: SessionRouteLookup, text: string): Promise<ClientCommandResult> {
    await this.prompt(ref, text);
    return { type: "done" };
  }

  respondToCommand(ref: SessionRouteLookup, requestId: string, value: string): Promise<ClientCommandResult> {
    void ref;
    void requestId;
    void value;
    const result: ClientCommandResult = {
      type: "unsupported",
      message: "OMP ACP does not expose interactive PI WEB command responses; continue in the agent prompt instead",
    };
    return Promise.resolve(result);
  }

  async abort(ref: SessionRouteLookup): Promise<void> {
    const state = await this.requireState(ref);
    const runtime = await this.ensureRuntime();
    await runtime.agent.cancel({ sessionId: state.info.id });
  }

  async stop(ref: SessionRouteLookup): Promise<void> {
    const state = await this.requireState(ref);
    const runtime = await this.ensureRuntime();
    if (runtime.initialization.agentCapabilities?.sessionCapabilities?.close == null) {
      throw new Error("OMP ACP did not advertise session/close support; restart pi-web-sessiond to close the runtime");
    }
    if (state.isStreaming) await runtime.agent.cancel({ sessionId: state.info.id });
    await runtime.agent.closeSession({ sessionId: state.info.id });
    this.states.delete(state.info.id);
    this.options.workspaceActivity?.removeSession(state.info.id, state.info.cwd);
  }

  archive(ref: SessionRouteLookup): Promise<void> {
    void ref;
    return Promise.reject(new Error(ARCHIVE_UNSUPPORTED));
  }

  archiveTree(ref: SessionRouteLookup): Promise<ClientArchiveSessionsResponse> {
    void ref;
    return Promise.reject(new Error(ARCHIVE_UNSUPPORTED));
  }

  restore(ref: SessionRouteLookup): Promise<void> {
    void ref;
    return Promise.reject(new Error(ARCHIVE_UNSUPPORTED));
  }

  deleteArchived(ref: SessionRouteLookup): Promise<void> {
    void ref;
    return Promise.reject(new Error(ARCHIVE_UNSUPPORTED));
  }

  reload(ref: SessionRouteLookup): Promise<void> {
    void ref;
    return Promise.reject(new Error("OMP ACP does not expose PI WEB session reload; restart pi-web-sessiond to reconnect the ACP runtime"));
  }

  detachParent(ref: SessionRouteLookup): Promise<void> {
    void ref;
    return Promise.reject(new Error("OMP ACP does not expose parent-session detachment"));
  }

  dispose(): Promise<void> {
    this.disposePromise ??= this.disposeOnce();
    return this.disposePromise;
  }

  private async disposeOnce(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.runtime === undefined && this.runtimePromise !== undefined) {
      await settlesWithin(this.runtimePromise, this.shutdownTimeoutMs);
    }
    const runtime = this.runtime;
    const states = [...this.states.values()];
    if (runtime !== undefined) {
      const canClose = runtime.initialization.agentCapabilities?.sessionCapabilities?.close != null;
      const requests: Promise<unknown>[] = [];
      for (const state of states) {
        if (state.isStreaming) requests.push(runtime.agent.cancel({ sessionId: state.info.id }));
        if (canClose) requests.push(runtime.agent.closeSession({ sessionId: state.info.id }));
      }
      await settlesWithin(Promise.allSettled(requests), this.shutdownTimeoutMs);
      await runtime.close();
    }
    for (const state of states) this.options.workspaceActivity?.removeSession(state.info.id, state.info.cwd);
    this.states.clear();
    this.stateLoads.clear();
    this.pendingPromptStarts.clear();
    this.pendingNotificationCount = 0;
    this.pendingNotificationBytes = 0;
    this.pendingNotifications.clear();
    this.pendingNotificationBytesBySession.clear();
  }

  private async ensureRuntime(): Promise<OmpAcpProcessRuntime> {
    if (this.disposed) throw new Error("OMP ACP session service is shutting down");
    if (this.processFailure !== undefined) {
      throw new Error(`OMP ACP process is unavailable; restart pi-web-sessiond after fixing the OMP runtime: ${this.processFailure.message}`);
    }
    this.runtimePromise ??= this.startProcess({
      command: this.options.command,
      agentDir: this.options.agentDir,
      env: this.env,
      shutdownGraceMs: this.shutdownTimeoutMs,
      onSessionUpdate: (notification) => { this.handleNotification(notification); },
      onFailure: (error) => { this.handleProcessFailure(error); },
    }).then(async (runtime) => {
      if (this.disposed) {
        await runtime.close();
        throw new Error("OMP ACP session service is shutting down");
      }
      if (this.processFailure !== undefined) {
        await runtime.close();
        throw this.processFailure;
      }
      this.runtime = runtime;
      return runtime;
    }).catch((error: unknown) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.handleProcessFailure(failure);
      throw failure;
    });
    return this.runtimePromise;
  }

  private async listSessions(cwd?: string): Promise<SessionInfo[]> {
    const runtime = await this.ensureRuntime();
    const results: SessionInfo[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let hasNextPage = true;
    while (hasNextPage) {
      const request: ListSessionsRequest = {
        ...(cwd === undefined ? {} : { cwd }),
        ...(cursor === undefined ? {} : { cursor }),
      };
      const response = await runtime.agent.listSessions(request);
      for (const session of response.sessions) {
        const info = this.createSessionInfo(session);
        const active = this.states.get(info.id);
        const merged = active === undefined
          ? info
          : { ...info, messageCount: Math.max(info.messageCount, active.messages.length) };
        this.catalog.set(merged.id, merged);
        if (active !== undefined) active.info = merged;
        results.push(merged);
      }
      const next = response.nextCursor ?? undefined;
      if (next === undefined || next === "" || seenCursors.has(next)) {
        hasNextPage = false;
      } else {
        seenCursors.add(next);
        cursor = next;
      }
    }
    if (cwd !== undefined) this.options.workspaceActivity?.reconcileSessionActivity(cwd, results.map((session) => session.id));
    return results;
  }

  private async requireState(ref: SessionRouteLookup): Promise<SessionState> {
    await this.ensureRuntime();
    const id = typeof ref === "string" ? ref : ref.id;
    const requestedCwd = typeof ref === "string" ? undefined : ref.cwd;
    const active = this.states.get(id);
    if (active !== undefined) {
      if (requestedCwd !== undefined && active.info.cwd !== requestedCwd) throw new Error("Session not found");
      await this.loadState(active);
      return active;
    }
    const pending = this.stateLoads.get(id);
    if (pending !== undefined) {
      const state = await pending;
      if (requestedCwd !== undefined && state.info.cwd !== requestedCwd) throw new Error("Session not found");
      return state;
    }
    const loading = this.createAndLoadState(id, requestedCwd).finally(() => {
      this.stateLoads.delete(id);
    });
    this.stateLoads.set(id, loading);
    return loading;
  }

  private async createAndLoadState(id: string, requestedCwd: string | undefined): Promise<SessionState> {
    let info = this.catalog.get(id);
    if (info === undefined || (requestedCwd !== undefined && info.cwd !== requestedCwd)) {
      const listed = await this.listSessions(requestedCwd);
      info = listed.find((session) => session.id === id);
    }
    if (info === undefined || (requestedCwd !== undefined && info.cwd !== requestedCwd)) throw new Error("Session not found");
    const state = this.createState(info, false);
    this.states.set(id, state);
    await this.loadState(state);
    return state;
  }

  private async loadState(state: SessionState): Promise<void> {
    if (state.loaded) return;
    state.loading ??= this.loadStateOnce(state).finally(() => {
      state.loading = undefined;
    });
    return state.loading;
  }

  private async loadStateOnce(state: SessionState): Promise<void> {
    const runtime = await this.ensureRuntime();
    const canLoad = runtime.initialization.agentCapabilities?.loadSession === true;
    const canResume = runtime.initialization.agentCapabilities?.sessionCapabilities?.resume != null;
    state.messages = [];
    state.messageIndexes.clear();
    state.toolResultIndexes.clear();
    state.lastMessageIndex = undefined;
    state.lastMessageRole = undefined;
    state.replaying = true;
    try {
      if (canLoad) {
        const response = await runtime.agent.loadSession({ sessionId: state.info.id, cwd: state.info.cwd, mcpServers: [] });
        this.applySetup(state, response);
        state.replayAvailable = true;
      } else if (canResume) {
        const response = await runtime.agent.resumeSession({ sessionId: state.info.id, cwd: state.info.cwd, mcpServers: [] });
        this.applySetup(state, response);
        state.replayAvailable = false;
      } else {
        throw new Error("OMP ACP cannot load this session because the agent advertised neither session/load nor session/resume");
      }
      state.loaded = true;
      state.info = { ...state.info, messageCount: Math.max(state.info.messageCount, state.messages.length) };
      this.catalog.set(state.info.id, state.info);
    } finally {
      state.replaying = false;
    }
  }

  private createState(info: SessionInfo, loaded: boolean): SessionState {
    return {
      info,
      loaded,
      replayAvailable: loaded,
      replaying: false,
      loading: undefined,
      messages: [],
      messageIndexes: new Map(),
      lastMessageIndex: undefined,
      lastMessageRole: undefined,
      activePromptAssistantIndex: undefined,
      isStreaming: false,
      configOptions: [],
      modes: undefined,
      commands: [],
      usage: undefined,
      toolResultIndexes: new Map(),
      tools: new Map(),
    };
  }

  private createSessionInfo(session: Pick<AcpSessionInfo, "sessionId" | "cwd" | "title" | "updatedAt" | "_meta">): SessionInfo {
    const timestamp = session.updatedAt ?? this.now().toISOString();
    const meta = isRecord(session._meta) ? session._meta : {};
    const messageCount = typeof meta["messageCount"] === "number" && Number.isFinite(meta["messageCount"])
      ? Math.max(0, Math.floor(meta["messageCount"]))
      : 0;
    const title = session.title ?? undefined;
    return {
      id: session.sessionId,
      cwd: session.cwd,
      path: `omp-acp://${encodeURIComponent(session.sessionId)}`,
      persisted: true,
      ...(title === undefined || title === "" ? {} : { name: title }),
      created: typeof meta["createdAt"] === "string" ? meta["createdAt"] : timestamp,
      modified: timestamp,
      messageCount,
      firstMessage: typeof meta["firstMessage"] === "string" ? meta["firstMessage"] : title ?? "",
    };
  }

  private applySetup(state: SessionState, response: Pick<NewSessionResponse, "modes" | "configOptions"> | undefined): void {
    if (response === undefined) return;
    if (response.modes !== undefined && response.modes !== null) state.modes = response.modes;
    if (response.configOptions !== undefined && response.configOptions !== null) state.configOptions = [...response.configOptions];
  }

  private drainPendingNotifications(sessionId: string): void {
    const notifications = this.pendingNotifications.get(sessionId);
    if (notifications === undefined) return;
    const notificationBytes = this.pendingNotificationBytesBySession.get(sessionId) ?? 0;
    this.pendingNotifications.delete(sessionId);
    this.pendingNotificationBytesBySession.delete(sessionId);
    this.pendingNotificationCount -= notifications.length;
    this.pendingNotificationBytes = Math.max(0, this.pendingNotificationBytes - notificationBytes);
    for (const notification of notifications) this.handleNotification(notification);
  }

  private handleNotification(notification: SessionNotification): void {
    if (this.disposed || this.processFailure !== undefined) return;
    const state = this.states.get(notification.sessionId);
    if (state === undefined) {
      const pending = this.pendingNotifications.get(notification.sessionId) ?? [];
      const notificationBytes = Buffer.byteLength(JSON.stringify(notification), "utf8");
      const sessionBytes = this.pendingNotificationBytesBySession.get(notification.sessionId) ?? 0;
      if (
        pending.length >= MAX_PENDING_NOTIFICATIONS_PER_SESSION
        || this.pendingNotificationCount >= MAX_PENDING_NOTIFICATIONS
        || notificationBytes > MAX_PENDING_NOTIFICATION_BYTES_PER_SESSION
        || sessionBytes + notificationBytes > MAX_PENDING_NOTIFICATION_BYTES_PER_SESSION
        || this.pendingNotificationBytes + notificationBytes > MAX_PENDING_NOTIFICATION_BYTES
      ) {
        const error = new Error("OMP ACP sent too many updates for sessions that are not loaded");
        this.handleProcessFailure(error);
        void this.runtime?.close();
        return;
      }
      pending.push(notification);
      this.pendingNotificationCount += 1;
      this.pendingNotificationBytes += notificationBytes;
      this.pendingNotifications.set(notification.sessionId, pending);
      this.pendingNotificationBytesBySession.set(notification.sessionId, sessionBytes + notificationBytes);
      return;
    }
    this.applySessionUpdate(state, notification.update);
  }

  private applySessionUpdate(state: SessionState, update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        this.appendContentChunk(state, "user", update.content, update.messageId ?? undefined, false);
        break;
      case "agent_message_chunk": {
        const text = contentText(update.content);
        this.appendContentChunk(state, "assistant", update.content, update.messageId ?? undefined, false);
        if (!state.replaying && text !== undefined) this.events.publish(state.info.id, { type: "assistant.delta", text });
        break;
      }
      case "agent_thought_chunk": {
        const text = contentText(update.content);
        this.appendContentChunk(state, "assistant", update.content, update.messageId ?? undefined, true);
        if (!state.replaying && text !== undefined) this.events.publish(state.info.id, { type: "assistant.thinking.delta", text });
        break;
      }
      case "tool_call":
        this.applyToolCall(state, update);
        break;
      case "tool_call_update":
        this.applyToolCallUpdate(state, update);
        break;
      case "plan":
      case "plan_update":
      case "plan_removed":
        if (!state.replaying) this.events.publish(state.info.id, { type: "pi.event", eventType: `acp.${update.sessionUpdate}` });
        break;
      case "available_commands_update":
        state.commands = [...update.availableCommands];
        if (!state.replaying) this.events.publish(state.info.id, { type: "pi.event", eventType: "acp.available_commands_update" });
        break;
      case "current_mode_update":
        if (state.modes !== undefined) state.modes = { ...state.modes, currentModeId: update.currentModeId };
        if (!state.replaying) this.publishStatus(state);
        break;
      case "config_option_update":
        state.configOptions = [...update.configOptions];
        if (!state.replaying) {
          this.events.publish(state.info.id, { type: "pi.event", eventType: "acp.config_option_update" });
          this.publishStatus(state);
        }
        break;
      case "session_info_update": {
        const name = update.title === null ? undefined : update.title;
        const nextInfo: SessionInfo = {
          ...state.info,
          ...(update.updatedAt === undefined || update.updatedAt === null ? {} : { modified: update.updatedAt }),
        };
        if (update.title !== undefined) {
          if (name === undefined) delete nextInfo.name;
          else nextInfo.name = name;
        }
        state.info = nextInfo;
        this.catalog.set(state.info.id, state.info);
        if (!state.replaying && update.title !== undefined) {
          const event = { type: "session.name" as const, sessionId: state.info.id, ...(name === undefined ? {} : { name }) };
          this.events.publish(state.info.id, event);
          this.events.publishGlobal(event);
        }
        break;
      }
      case "usage_update":
        state.usage = {
          used: update.used,
          size: update.size,
          ...(update.cost === undefined || update.cost === null ? {} : { cost: update.cost.amount }),
        };
        if (!state.replaying) this.publishStatus(state);
        break;
    }
    state.info = { ...state.info, messageCount: Math.max(state.info.messageCount, state.messages.length) };
    this.catalog.set(state.info.id, state.info);
  }

  private appendContentChunk(state: SessionState, role: BrowserMessageRole, content: ContentBlock, messageId: string | undefined, thought: boolean): void {
    const key = messageId === undefined ? undefined : `${role}:${messageId}`;
    let index = key === undefined ? undefined : state.messageIndexes.get(key);
    if (index === undefined && key === undefined && state.lastMessageRole === role) index = state.lastMessageIndex;
    if (index === undefined) {
      index = state.messages.length;
      state.messages.push({ role, content: [] });
      if (key !== undefined) state.messageIndexes.set(key, index);
    }
    const message = state.messages[index];
    if (message === undefined) throw new Error("OMP ACP message projection state is inconsistent");
    const blocks = Array.isArray(message.content)
      ? message.content
      : typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : [];
    const text = contentText(content);
    blocks.push(thought && text !== undefined ? { type: "thinking", thinking: text } : content);
    message.content = blocks;
    state.lastMessageIndex = index;
    state.lastMessageRole = role;
    if (role === "assistant" && state.isStreaming) state.activePromptAssistantIndex = index;
  }

  private applyToolCall(state: SessionState, update: ToolCall): void {
    const tool: ToolState = {
      toolCallId: update.toolCallId,
      title: update.title,
      ...(update.kind === undefined ? {} : { kind: update.kind }),
      ...(update.status === undefined ? {} : { status: update.status }),
      ...(update.content === undefined ? {} : { content: update.content }),
      ...(update.rawInput === undefined ? {} : { rawInput: update.rawInput }),
      ...(update.rawOutput === undefined ? {} : { rawOutput: update.rawOutput }),
    };
    state.tools.set(tool.toolCallId, tool);
    this.appendToolContent(state, tool);
    this.appendToolResult(state, tool);
    if (!state.replaying) {
      this.events.publish(state.info.id, {
        type: "tool.start",
        toolName: tool.kind ?? tool.title,
        toolCallId: tool.toolCallId,
        summary: tool.title,
        ...(tool.rawInput === undefined ? {} : { args: tool.rawInput }),
      });
      if (tool.status === "completed" || tool.status === "failed") this.publishToolEnd(state, tool);
    }
  }

  private applyToolCallUpdate(state: SessionState, update: ToolCallUpdate): void {
    const previous = state.tools.get(update.toolCallId);
    const kind = update.kind === undefined ? previous?.kind : update.kind ?? undefined;
    const status = update.status === undefined ? previous?.status : update.status ?? undefined;
    const content = update.content === undefined ? previous?.content : update.content ?? undefined;
    const rawInput = update.rawInput === undefined ? previous?.rawInput : update.rawInput;
    const rawOutput = update.rawOutput === undefined ? previous?.rawOutput : update.rawOutput;
    const tool: ToolState = {
      toolCallId: update.toolCallId,
      title: update.title ?? previous?.title ?? "Tool",
      ...(kind === undefined ? {} : { kind }),
      ...(status === undefined ? {} : { status }),
      ...(content === undefined ? {} : { content }),
      ...(rawInput === undefined ? {} : { rawInput }),
      ...(rawOutput === undefined ? {} : { rawOutput }),
    };
    state.tools.set(tool.toolCallId, tool);
    this.appendToolContent(state, tool);
    this.appendToolResult(state, tool);
    if (state.replaying) return;
    if (tool.status === "completed" || tool.status === "failed") {
      this.publishToolEnd(state, tool);
      return;
    }
    this.events.publish(state.info.id, {
      type: "tool.update",
      toolName: tool.kind ?? tool.title,
      toolCallId: tool.toolCallId,
      text: toolOutputText(tool),
      ...(tool.content === undefined ? {} : { content: tool.content }),
      ...(tool.rawOutput === undefined ? {} : { details: tool.rawOutput }),
    });
  }

  private appendToolContent(state: SessionState, tool: ToolState): void {
    let index = state.lastMessageRole === "assistant" ? state.lastMessageIndex : undefined;
    if (index === undefined) {
      index = state.messages.length;
      state.messages.push({ role: "assistant", content: [] });
    }
    const message = state.messages[index];
    if (message === undefined) throw new Error("OMP ACP tool projection state is inconsistent");
    const blocks = Array.isArray(message.content) ? message.content : [];
    const existingIndex = blocks.findIndex((block) => isRecord(block) && block["type"] === "toolCall" && block["id"] === tool.toolCallId);
    const block = {
      type: "toolCall",
      id: tool.toolCallId,
      name: tool.kind ?? tool.title,
      title: tool.title,
      status: tool.status,
      arguments: tool.rawInput,
      result: tool.rawOutput ?? tool.content,
    };
    if (existingIndex === -1) blocks.push(block);
    else blocks[existingIndex] = block;
    message.content = blocks;
    state.lastMessageIndex = index;
    state.lastMessageRole = "assistant";
    if (state.isStreaming) state.activePromptAssistantIndex = index;
  }

  private appendToolResult(state: SessionState, tool: ToolState): void {
    if (tool.status !== "completed" && tool.status !== "failed") return;
    const result: BrowserMessage = {
      role: "toolResult",
      content: tool.content ?? toolOutputText(tool),
      toolCallId: tool.toolCallId,
      toolName: tool.kind ?? tool.title,
      isError: tool.status === "failed",
      ...(tool.rawOutput === undefined ? {} : { details: tool.rawOutput }),
    };
    const index = state.toolResultIndexes.get(tool.toolCallId);
    if (index === undefined) {
      state.toolResultIndexes.set(tool.toolCallId, state.messages.length);
      state.messages.push(result);
    } else {
      state.messages[index] = result;
    }
    state.lastMessageIndex = undefined;
    state.lastMessageRole = undefined;
  }

  private publishToolEnd(state: SessionState, tool: ToolState): void {
    this.events.publish(state.info.id, {
      type: "tool.end",
      toolName: tool.kind ?? tool.title,
      toolCallId: tool.toolCallId,
      text: toolOutputText(tool),
      isError: tool.status === "failed",
      ...(tool.content === undefined ? {} : { content: tool.content }),
      ...(tool.rawOutput === undefined ? {} : { details: tool.rawOutput }),
    });
  }


  private async setConfigOption(state: SessionState, option: AcpSelectConfigOption, value: string): Promise<void> {
    const runtime = await this.ensureRuntime();
    const response = await runtime.agent.setSessionConfigOption({ sessionId: state.info.id, configId: option.id, value });
    state.configOptions = [...response.configOptions];
    this.publishStatus(state);
  }

  private selectConfigOption(state: SessionState, category: string): AcpSelectConfigOption | undefined {
    return state.configOptions.find((option): option is AcpSelectConfigOption => option.type === "select" && option.category === category);
  }

  private requireSelectConfigOption(state: SessionState, category: string, message: string): AcpSelectConfigOption {
    const option = this.selectConfigOption(state, category);
    if (option === undefined) throw new Error(message);
    return option;
  }

  private thinkingLevel(state: SessionState): string | undefined {
    return this.selectConfigOption(state, "thought_level")?.currentValue ?? state.modes?.currentModeId;
  }

  private statusFromState(state: SessionState): SessionStatus {
    const modelOption = this.selectConfigOption(state, "model");
    const model = modelOption === undefined ? undefined : modelChoices(modelOption).find((choice) => choice.id === modelOption.currentValue);
    const used = state.usage?.used ?? 0;
    const size = state.usage?.size ?? 0;
    const thinkingLevel = this.thinkingLevel(state);
    return {
      sessionId: state.info.id,
      ...(state.info.persisted === undefined ? {} : { persisted: state.info.persisted }),
      ...(model === undefined ? {} : { model }),
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      isStreaming: state.isStreaming,
      isCompacting: false,
      isBashRunning: false,
      pendingMessageCount: 0,
      queuedMessages: [],
      messageCount: Math.max(state.info.messageCount, state.messages.length),
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: used },
      cost: state.usage?.cost ?? 0,
      ...(state.usage === undefined ? {} : {
        contextUsage: {
          tokens: used,
          contextWindow: size,
          percent: size > 0 ? (used / size) * 100 : null,
        },
      }),
    };
  }

  private publishStatus(state: SessionState): void {
    const status = this.statusFromState(state);
    this.options.workspaceActivity?.applySessionStatus(state.info.cwd, status);
    const event = { type: "status.update" as const, status };
    this.events.publish(state.info.id, event);
    this.events.publishGlobal(event);
  }

  private handleProcessFailure(error: Error): void {
    if (this.disposed || this.processFailure !== undefined) return;
    this.processFailure = error;
    this.pendingNotificationCount = 0;
    this.pendingNotificationBytes = 0;
    this.pendingNotifications.clear();
    this.pendingNotificationBytesBySession.clear();
    for (const state of this.states.values()) {
      const wasStreaming = state.isStreaming;
      state.isStreaming = false;
      this.events.publish(state.info.id, { type: "session.error", message: error.message });
      if (wasStreaming) this.events.publish(state.info.id, { type: "agent.end" });
      this.publishStatus(state);
    }
  }
}

function modelChoices(option: AcpSelectConfigOption): SessionModel[] {
  const models: SessionModel[] = [];
  for (const entry of option.options) {
    if ("group" in entry) {
      for (const choice of entry.options) models.push({ provider: entry.group, id: choice.value, name: choice.name });
    } else {
      models.push({ id: entry.value, name: entry.name });
    }
  }
  return models;
}

function selectValues(option: AcpSelectConfigOption): string[] {
  const values: string[] = [];
  for (const entry of option.options) {
    if ("group" in entry) values.push(...entry.options.map((choice) => choice.value));
    else values.push(entry.value);
  }
  return values;
}

function contentText(content: ContentBlock): string | undefined {
  return content.type === "text" ? content.text : undefined;
}

function toolOutputText(tool: ToolState): string {
  const output = tool.rawOutput ?? tool.content;
  if (typeof output === "string") return output;
  if (output === undefined) return tool.title;
  try {
    return JSON.stringify(output);
  } catch {
    return tool.title;
  }
}

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => { resolve(false); }, timeoutMs);
  });
  try {
    return await Promise.race([promise.then(() => true, () => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
