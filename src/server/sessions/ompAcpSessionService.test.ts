import { describe, expect, it, vi } from "vitest";
import type {
  GlobalSessionEvent,
  SessionUiEvent,
} from "../../shared/apiTypes.js";
import type {
  InitializeResponse,
  PromptResponse,
  SessionConfigOption,
  SessionNotification,
  SetSessionConfigOptionRequest,
} from "@agentclientprotocol/sdk";
import type {
  OmpAcpAgentConnection,
  OmpAcpProcessRuntime,
  StartOmpAcpProcessOptions,
} from "./ompAcpProcess.js";
import { OmpAcpSessionService } from "./ompAcpSessionService.js";

class FakeEventHub {
  readonly sessionEvents: { sessionId: string; event: SessionUiEvent }[] = [];
  readonly globalEvents: GlobalSessionEvent[] = [];

  publish(sessionId: string, event: SessionUiEvent): void {
    this.sessionEvents.push({ sessionId, event });
  }

  publishGlobal(event: GlobalSessionEvent): void {
    this.globalEvents.push(event);
  }
}

class FakeWorkspaceActivity {
  readonly applySessionStatus = vi.fn();
  readonly removeSession = vi.fn();
  readonly reconcileSessionActivity = vi.fn();
}

interface Harness {
  activity: FakeWorkspaceActivity;
  agent: OmpAcpAgentConnection;
  events: FakeEventHub;
  runtime: OmpAcpProcessRuntime;
  service: OmpAcpSessionService;
  startOptions(): StartOmpAcpProcessOptions;
}

function createAgent(overrides: Partial<OmpAcpAgentConnection> = {}): OmpAcpAgentConnection {
  const agent: OmpAcpAgentConnection = {
    initialize: vi.fn(() => Promise.resolve({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} } },
    })),
    listSessions: vi.fn(() => Promise.resolve({ sessions: [] })),
    newSession: vi.fn(() => Promise.resolve({ sessionId: "new-session" })),
    loadSession: vi.fn(() => Promise.resolve({})),
    resumeSession: vi.fn(() => Promise.resolve({})),
    closeSession: vi.fn(() => Promise.resolve({})),
    prompt: vi.fn(() => Promise.resolve<PromptResponse>({ stopReason: "end_turn" })),
    cancel: vi.fn(() => Promise.resolve()),
    setSessionMode: vi.fn(() => Promise.resolve({})),
    setSessionConfigOption: vi.fn(() => Promise.resolve({ configOptions: [] })),
    closeConnection: vi.fn(),
    ...overrides,
  };
  return agent;
}

function createHarness(options: {
  agent?: OmpAcpAgentConnection;
  initialization?: InitializeResponse;
  startError?: Error;
  startGate?: Promise<void>;
  shutdownTimeoutMs?: number;
} = {}): Harness {
  const events = new FakeEventHub();
  const activity = new FakeWorkspaceActivity();
  const agent = options.agent ?? createAgent();
  const runtime: OmpAcpProcessRuntime = {
    agent,
    initialization: options.initialization ?? {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} } },
    },
    close: vi.fn(() => Promise.resolve()),
  };
  let captured: StartOmpAcpProcessOptions | undefined;
  const service = new OmpAcpSessionService(events, {
    command: "omp",
    agentDir: "/profiles/omp",
    env: { PATH: "/bin" },
    now: () => new Date("2026-07-14T12:00:00.000Z"),
    workspaceActivity: activity,
    ...(options.shutdownTimeoutMs === undefined ? {} : { shutdownTimeoutMs: options.shutdownTimeoutMs }),
    startProcess: vi.fn(async (startOptions: StartOmpAcpProcessOptions) => {
      captured = startOptions;
      if (options.startGate !== undefined) await options.startGate;
      if (options.startError !== undefined) throw options.startError;
      return runtime;
    }),
  });
  return {
    activity,
    agent,
    events,
    runtime,
    service,
    startOptions() {
      if (captured === undefined) throw new Error("process was not started");
      return captured;
    },
  };
}

function notify(harness: Harness, notification: SessionNotification): void {
  harness.startOptions().onSessionUpdate(notification);
}

async function startSession(harness: Harness, id = "new-session", cwd = "/work"): Promise<void> {
  vi.mocked(harness.agent.newSession).mockResolvedValueOnce({ sessionId: id });
  await harness.service.start(cwd);
}

describe("OmpAcpSessionService", () => {
  it("lists paginated ACP sessions and maps opaque IDs to stable browser metadata", async () => {
    const agent = createAgent();
    vi.mocked(agent.listSessions)
      .mockResolvedValueOnce({
        sessions: [{
          sessionId: "019f-session-a",
          cwd: "/work",
          title: "Existing chat",
          updatedAt: "2026-07-13T10:00:00.000Z",
          _meta: { messageCount: 7, size: 999 },
        }],
        nextCursor: "next",
      })
      .mockResolvedValueOnce({
        sessions: [{ sessionId: "019f-session-b", cwd: "/work", _meta: { messageCount: 2 } }],
      });
    const harness = createHarness({ agent });

    await expect(harness.service.list("/work")).resolves.toEqual([
      expect.objectContaining({
        id: "019f-session-a",
        cwd: "/work",
        path: "omp-acp://019f-session-a",
        persisted: true,
        name: "Existing chat",
        modified: "2026-07-13T10:00:00.000Z",
        messageCount: 7,
      }),
      expect.objectContaining({
        id: "019f-session-b",
        cwd: "/work",
        path: "omp-acp://019f-session-b",
        persisted: true,
        created: "2026-07-14T12:00:00.000Z",
        messageCount: 2,
      }),
    ]);
    expect(agent.listSessions).toHaveBeenNthCalledWith(1, { cwd: "/work" });
    expect(agent.listSessions).toHaveBeenNthCalledWith(2, { cwd: "/work", cursor: "next" });
  });

  it("creates one ACP session and publishes the existing session.created contract", async () => {
    const agent = createAgent({
      newSession: vi.fn(() => Promise.resolve({
        sessionId: "019f-new",
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
        configOptions: [],
      })),
    });
    const harness = createHarness({ agent });

    const session = await harness.service.start("/work");

    expect(agent.newSession).toHaveBeenCalledWith({ cwd: "/work", mcpServers: [] });
    expect(session).toEqual(expect.objectContaining({
      id: "019f-new",
      path: "omp-acp://019f-new",
      cwd: "/work",
      persisted: true,
      messageCount: 0,
    }));
    expect(harness.events.globalEvents).toContainEqual({ type: "session.created", session });
  });

  it("loads an existing session and returns replayed ACP messages", async () => {
    const agent = createAgent({
      listSessions: vi.fn(() => Promise.resolve({
        sessions: [{ sessionId: "existing", cwd: "/work", title: "Loaded" }],
      })),
    });
    const harness = createHarness({ agent });
    vi.mocked(agent.loadSession).mockImplementationOnce(() => {
      notify(harness, {
        sessionId: "existing",
        update: { sessionUpdate: "user_message_chunk", messageId: "user-1", content: { type: "text", text: "Question" } },
      });
      notify(harness, {
        sessionId: "existing",
        update: { sessionUpdate: "agent_thought_chunk", messageId: "assistant-1", content: { type: "text", text: "Reasoning" } },
      });
      notify(harness, {
        sessionId: "existing",
        update: { sessionUpdate: "agent_message_chunk", messageId: "assistant-1", content: { type: "text", text: "Answer" } },
      });
      notify(harness, {
        sessionId: "existing",
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [{
            type: "select",
            id: "thought",
            name: "Thinking",
            category: "thought_level",
            currentValue: "high",
            options: [{ value: "high", name: "High" }],
          }],
        },
      });
      return Promise.resolve({});
    });

    await expect(harness.service.messages({ id: "existing", cwd: "/work" })).resolves.toEqual([
      { role: "user", content: [{ type: "text", text: "Question" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "Reasoning" }, { type: "text", text: "Answer" }] },
    ]);
    expect(agent.loadSession).toHaveBeenCalledWith({ sessionId: "existing", cwd: "/work", mcpServers: [] });
    expect(harness.events.sessionEvents).toHaveLength(0);
    await expect(harness.service.availableThinkingLevels("existing")).resolves.toEqual(["high"]);
  });

  it("replays canonical tool results without emitting live tool events", async () => {
    const agent = createAgent({
      listSessions: vi.fn(() => Promise.resolve({ sessions: [{ sessionId: "existing-tool", cwd: "/work" }] })),
    });
    const harness = createHarness({ agent });
    vi.mocked(agent.loadSession).mockImplementationOnce(() => {
      notify(harness, {
        sessionId: "existing-tool",
        update: { sessionUpdate: "tool_call", toolCallId: "read-1", title: "Read", kind: "read", status: "in_progress", rawInput: { path: "a.ts" } },
      });
      notify(harness, {
        sessionId: "existing-tool",
        update: { sessionUpdate: "tool_call_update", toolCallId: "read-1", status: "completed", rawOutput: "contents" },
      });
      return Promise.resolve({});
    });

    await expect(harness.service.messages({ id: "existing-tool", cwd: "/work" })).resolves.toEqual([
      {
        role: "assistant",
        content: [expect.objectContaining({ type: "toolCall", id: "read-1", name: "read" })],
      },
      {
        role: "toolResult",
        toolCallId: "read-1",
        toolName: "read",
        content: "contents",
        details: "contents",
        isError: false,
      },
    ]);
    expect(harness.events.sessionEvents).toHaveLength(0);
  });

  it("single-flights cold session load before accepting a first prompt", async () => {
    let completeLoad: (() => void) | undefined;
    const loadGate = new Promise<void>((resolve) => {
      completeLoad = resolve;
    });
    const agent = createAgent({
      listSessions: vi.fn(() => Promise.resolve({ sessions: [{ sessionId: "cold", cwd: "/work" }] })),
      loadSession: vi.fn(() => loadGate.then(() => ({}))),
      prompt: vi.fn(() => Promise.race<PromptResponse>([])),
    });
    const harness = createHarness({ agent });

    const first = harness.service.prompt({ id: "cold", cwd: "/work" }, "first");
    const second = harness.service.prompt({ id: "cold", cwd: "/work" }, "second");
    const secondRejected = expect(second).rejects.toThrow("OMP ACP session is already processing a prompt");
    await vi.waitFor(() => {
      expect(agent.loadSession).toHaveBeenCalledTimes(1);
    });
    if (completeLoad === undefined) throw new Error("load completion was not initialized");
    completeLoad();

    await first;
    await secondRejected;
    expect(agent.loadSession).toHaveBeenCalledTimes(1);
    expect(agent.prompt).toHaveBeenCalledTimes(1);
    expect(harness.service.activeCount()).toBe(1);
  });

  it("resumes without replay when load is unavailable and rejects message history explicitly", async () => {
    const agent = createAgent({
      listSessions: vi.fn(() => Promise.resolve({ sessions: [{ sessionId: "existing", cwd: "/work", _meta: { messageCount: 9 } }] })),
    });
    const harness = createHarness({
      agent,
      initialization: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { list: {}, resume: {}, close: {} } },
      },
    });

    await expect(harness.service.status({ id: "existing", cwd: "/work" })).resolves.toMatchObject({ sessionId: "existing", messageCount: 9 });
    expect(agent.resumeSession).toHaveBeenCalledWith({ sessionId: "existing", cwd: "/work", mcpServers: [] });
    await expect(harness.service.messages({ id: "existing", cwd: "/work" })).rejects.toThrow("OMP ACP resumed this session without replay; message history requires session/load support");
  });

  it("forwards prompts asynchronously and cancellation to the same ACP session", async () => {
    let finishPrompt: ((result: { stopReason: "cancelled" }) => void) | undefined;
    const promptResult = new Promise<{ stopReason: "cancelled" }>((resolve) => {
      finishPrompt = resolve;
    });
    const agent = createAgent({ prompt: vi.fn(() => promptResult) });
    const harness = createHarness({ agent });
    await startSession(harness, "chat");

    await harness.service.prompt({ id: "chat", cwd: "/work" }, "Hello");

    expect(agent.prompt).toHaveBeenCalledWith({
      sessionId: "chat",
      prompt: [{ type: "text", text: "Hello" }],
    });
    await expect(harness.service.status("chat")).resolves.toMatchObject({ isStreaming: true, messageCount: 1 });
    await harness.service.abort("chat");
    expect(agent.cancel).toHaveBeenCalledWith({ sessionId: "chat" });

    if (finishPrompt === undefined) throw new Error("prompt completion was not initialized");
    finishPrompt({ stopReason: "cancelled" });
    await vi.waitFor(async () => {
      await expect(harness.service.status("chat")).resolves.toMatchObject({ isStreaming: false });
    });
    expect(harness.events.sessionEvents.map(({ event }) => event.type)).toEqual(expect.arrayContaining(["message.append", "agent.start", "agent.end", "message.end"]));
  });

  it("projects message, thought, tool, plan, metadata, usage, command, and config notifications", async () => {
    const harness = createHarness();
    await startSession(harness, "chat");
    harness.events.sessionEvents.length = 0;
    harness.events.globalEvents.length = 0;

    const updates: SessionNotification["update"][] = [
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thought" } },
      { sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Read file", kind: "read", status: "in_progress", rawInput: { path: "a.ts" } },
      { sessionUpdate: "tool_call_update", toolCallId: "tool-1", title: "Read file", status: "completed", rawOutput: "done" },
      { sessionUpdate: "tool_call", toolCallId: "tool-2", title: "Write file", kind: "edit", status: "failed", content: [{ type: "content", content: { type: "text", text: "denied" } }], rawOutput: { reason: "denied" } },
      { sessionUpdate: "plan", entries: [{ content: "Inspect", priority: "high", status: "in_progress" }] },
      { sessionUpdate: "session_info_update", title: "Renamed", updatedAt: "2026-07-14T13:00:00.000Z" },
      { sessionUpdate: "usage_update", used: 50, size: 200, cost: { amount: 1.25, currency: "USD" } },
      { sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", description: "Review changes" }] },
      {
        sessionUpdate: "config_option_update",
        configOptions: [
          { type: "select", id: "model", name: "Model", category: "model", currentValue: "anthropic/sonnet", options: [{ value: "anthropic/sonnet", name: "Sonnet" }] },
          { type: "select", id: "thought", name: "Thinking", category: "thought_level", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
        ],
      },
    ];
    for (const update of updates) notify(harness, { sessionId: "chat", update });

    expect(harness.events.sessionEvents.map(({ event }) => event)).toEqual(expect.arrayContaining([
      { type: "assistant.delta", text: "answer" },
      { type: "assistant.thinking.delta", text: "thought" },
      expect.objectContaining({ type: "tool.start", toolCallId: "tool-1", toolName: "read" }),
      expect.objectContaining({ type: "tool.end", toolCallId: "tool-1", isError: false }),
      expect.objectContaining({ type: "tool.end", toolCallId: "tool-2", isError: true }),
      { type: "pi.event", eventType: "acp.plan" },
      { type: "session.name", sessionId: "chat", name: "Renamed" },
    ]));
    await expect(harness.service.commands("chat")).resolves.toEqual([{ name: "review", description: "Review changes", source: "extension" }]);
    await expect(harness.service.status("chat")).resolves.toMatchObject({
      model: { id: "anthropic/sonnet", name: "Sonnet" },
      thinkingLevel: "high",
      cost: 1.25,
      contextUsage: { tokens: 50, contextWindow: 200, percent: 25 },
    });
    await expect(harness.service.messages("chat")).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "toolResult", toolCallId: "tool-1", toolName: "read", content: "done", isError: false }),
      expect.objectContaining({ role: "toolResult", toolCallId: "tool-2", toolName: "edit", isError: true }),
    ]));
  });

  it("distinguishes omitted, cleared, and replaced ACP session titles", async () => {
    const harness = createHarness();
    await startSession(harness, "chat");
    harness.events.sessionEvents.length = 0;

    notify(harness, { sessionId: "chat", update: { sessionUpdate: "session_info_update", title: "Original" } });
    notify(harness, { sessionId: "chat", update: { sessionUpdate: "session_info_update", updatedAt: "2026-07-14T13:00:00.000Z" } });
    notify(harness, { sessionId: "chat", update: { sessionUpdate: "session_info_update", title: null } });
    notify(harness, { sessionId: "chat", update: { sessionUpdate: "session_info_update", title: "Replacement" } });

    expect(harness.events.sessionEvents.filter(({ event }) => event.type === "session.name")).toEqual([
      { sessionId: "chat", event: { type: "session.name", sessionId: "chat", name: "Original" } },
      { sessionId: "chat", event: { type: "session.name", sessionId: "chat" } },
      { sessionId: "chat", event: { type: "session.name", sessionId: "chat", name: "Replacement" } },
    ]);
  });

  it("forwards model and thinking configuration changes and cycles current values", async () => {
    const configOptions: SessionConfigOption[] = [
      {
        type: "select",
        id: "model",
        name: "Model",
        category: "model",
        currentValue: "anthropic/sonnet",
        options: [
          { group: "anthropic", name: "Anthropic", options: [{ value: "anthropic/sonnet", name: "Sonnet" }] },
          { group: "openai", name: "OpenAI", options: [{ value: "openai/gpt", name: "GPT" }] },
        ],
      },
      {
        type: "select",
        id: "thought",
        name: "Thinking",
        category: "thought_level",
        currentValue: "low",
        options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
      },
    ];
    const agent = createAgent({
      newSession: vi.fn(() => Promise.resolve({ sessionId: "chat", configOptions })),
      setSessionConfigOption: vi.fn(({ configId, value }: SetSessionConfigOptionRequest) => {
        if (typeof value !== "string") return Promise.reject(new Error("expected a select value"));
        const updatedOptions: SessionConfigOption[] = configOptions.map((option) => (
          option.type === "select" && option.id === configId ? { ...option, currentValue: value } : option
        ));
        return Promise.resolve({ configOptions: updatedOptions });
      }),
    });
    const harness = createHarness({ agent });
    await harness.service.start("/work");

    await expect(harness.service.availableModels("chat")).resolves.toEqual([
      { provider: "anthropic", id: "anthropic/sonnet", name: "Sonnet" },
      { provider: "openai", id: "openai/gpt", name: "GPT" },
    ]);
    await harness.service.setModel("chat", "openai", "openai/gpt");
    expect(agent.setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "chat", configId: "model", value: "openai/gpt" });
    await harness.service.cycleModel("chat", "backward");
    expect(agent.setSessionConfigOption).toHaveBeenLastCalledWith({ sessionId: "chat", configId: "model", value: "anthropic/sonnet" });

    await expect(harness.service.availableThinkingLevels("chat")).resolves.toEqual(["low", "high"]);
    await harness.service.setThinkingLevel("chat", "high");
    expect(agent.setSessionConfigOption).toHaveBeenCalledWith({ sessionId: "chat", configId: "thought", value: "high" });
    await harness.service.cycleThinkingLevel("chat");
    expect(agent.setSessionConfigOption).toHaveBeenLastCalledWith({ sessionId: "chat", configId: "thought", value: "low" });
  });

  it("surfaces initialize and post-start process failures through route and event contracts", async () => {
    const failed = createHarness({ startError: new Error("Unable to initialize OMP ACP") });
    await expect(failed.service.list("/work")).rejects.toThrow("Unable to initialize OMP ACP");
    await expect(failed.service.list("/work")).rejects.toThrow("Unable to initialize OMP ACP");

    const harness = createHarness();
    await startSession(harness, "chat");
    harness.startOptions().onFailure(new Error("OMP ACP process exited with code 1"));

    expect(harness.events.sessionEvents).toContainEqual({
      sessionId: "chat",
      event: { type: "session.error", message: "OMP ACP process exited with code 1" },
    });
    await expect(harness.service.status("chat")).rejects.toThrow("OMP ACP process is unavailable; restart pi-web-sessiond after fixing the OMP runtime: OMP ACP process exited with code 1");
    expect(failed.service.health()).toEqual(expect.objectContaining({ ok: false, error: "Unable to initialize OMP ACP" }));
    expect(harness.service.health()).toEqual(expect.objectContaining({ ok: false, error: "OMP ACP process exited with code 1" }));
  });

  it("bounds updates received for sessions that are not loaded", async () => {
    const harness = createHarness();
    await harness.service.list("/work");
    for (let index = 0; index < 65; index += 1) {
      harness.startOptions().onSessionUpdate({
        sessionId: "unknown",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(index) } },
      });
    }

    expect(harness.service.health()).toEqual({
      ok: false,
      error: "OMP ACP sent too many updates for sessions that are not loaded",
    });
    expect(harness.runtime.close).toHaveBeenCalledTimes(1);
  });

  it("bounds unknown-session notification bytes and drops later updates after failure", async () => {
    const harness = createHarness();
    await harness.service.list("/work");
    const largeText = "x".repeat(2 * 1024 * 1024);

    for (let index = 0; index < 2; index += 1) {
      notify(harness, {
        sessionId: "unknown",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: largeText } },
      });
    }

    expect(harness.service.health()).toEqual({
      ok: false,
      error: "OMP ACP sent too many updates for sessions that are not loaded",
    });
    for (let index = 0; index < 70; index += 1) {
      notify(harness, {
        sessionId: "another-unknown",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(index) } },
      });
    }
    expect(harness.runtime.close).toHaveBeenCalledTimes(1);
  });

  it("closes a runtime that resolves after disposal has timed out", async () => {
    vi.useFakeTimers();
    try {
      let releaseStart!: () => void;
      const startGate = new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
      const harness = createHarness({ startGate, shutdownTimeoutMs: 20 });
      const listing = harness.service.list("/work");
      await Promise.resolve();

      const disposing = harness.service.dispose();
      await vi.advanceTimersByTimeAsync(20);
      await disposing;
      expect(harness.runtime.close).not.toHaveBeenCalled();

      releaseStart();
      await expect(listing).rejects.toThrow("OMP ACP session service is shutting down");
      expect(harness.runtime.close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes loaded ACP sessions and the child exactly once during idempotent cleanup", async () => {
    const harness = createHarness();
    await startSession(harness, "one", "/one");
    await startSession(harness, "two", "/two");

    const first = harness.service.dispose();
    const second = harness.service.dispose();
    await Promise.all([first, second]);

    expect(harness.agent.closeSession).toHaveBeenCalledTimes(2);
    expect(harness.agent.closeSession).toHaveBeenCalledWith({ sessionId: "one" });
    expect(harness.agent.closeSession).toHaveBeenCalledWith({ sessionId: "two" });
    expect(harness.runtime.close).toHaveBeenCalledTimes(1);
    expect(harness.service.activeCount()).toBe(0);
  });

  it("bounds close RPCs during daemon cleanup and removes workspace activity", async () => {
    vi.useFakeTimers();
    try {
      const agent = createAgent({ closeSession: vi.fn(() => Promise.race([])) });
      const harness = createHarness({ agent, shutdownTimeoutMs: 20 });
      await startSession(harness, "stuck", "/work");

      const disposing = harness.service.dispose();
      await vi.advanceTimersByTimeAsync(20);
      await disposing;

      expect(harness.runtime.close).toHaveBeenCalledTimes(1);
      expect(harness.activity.removeSession).toHaveBeenCalledWith("stuck", "/work");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles and updates workspace activity, then removes stopped sessions", async () => {
    const agent = createAgent({ prompt: vi.fn(() => Promise.race<PromptResponse>([])) });
    const harness = createHarness({ agent });

    await harness.service.list("/work");
    expect(harness.activity.reconcileSessionActivity).toHaveBeenCalledWith("/work", []);
    await startSession(harness, "active", "/work");
    await harness.service.prompt("active", "Hello");
    expect(harness.activity.applySessionStatus).toHaveBeenCalledWith("/work", expect.objectContaining({ sessionId: "active", isStreaming: true }));

    await harness.service.stop("active");
    expect(harness.activity.removeSession).toHaveBeenCalledWith("active", "/work");
  });

  it("returns actionable unsupported errors for operations ACP does not expose", async () => {
    const harness = createHarness();
    await startSession(harness, "chat");

    await expect(harness.service.clearQueue("chat")).rejects.toThrow("OMP ACP does not expose PI WEB prompt queueing");
    await expect(harness.service.shell("chat", "pwd")).rejects.toThrow("OMP ACP does not expose PI WEB shell execution; use the agent prompt or a workspace terminal");
    await expect(harness.service.runCommand("chat", "/review")).resolves.toEqual({ type: "done" });
    expect(harness.agent.prompt).toHaveBeenCalledWith({
      sessionId: "chat",
      prompt: [{ type: "text", text: "/review" }],
    });
    await expect(harness.service.archive("chat")).rejects.toThrow("OMP ACP does not expose session archive operations");
    await expect(harness.service.reload("chat")).rejects.toThrow("OMP ACP does not expose PI WEB session reload; restart pi-web-sessiond to reconnect the ACP runtime");
    await expect(harness.service.detachParent("chat")).rejects.toThrow("OMP ACP does not expose parent-session detachment");
  });
});
