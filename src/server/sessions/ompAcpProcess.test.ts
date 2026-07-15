import { EventEmitter } from "node:events";
import { PassThrough, type Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { InitializeResponse, SessionNotification } from "@agentclientprotocol/sdk";
import {
  buildOmpAcpEnvironment,
  startOmpAcpProcess,
  type OmpAcpAgentConnection,
  type OmpAcpClientHandlers,
  type OmpAcpProcessDependencies,
  type SpawnedOmpAcpProcess,
} from "./ompAcpProcess.js";

class FakeProcess extends EventEmitter implements SpawnedOmpAcpProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn((signal?: NodeJS.Signals) => {
    if (this.exitOnSignal) queueMicrotask(() => { this.emit("exit", null, signal ?? "SIGTERM"); });
    return true;
  });

  constructor(private readonly exitOnSignal = true) {
    super();
  }
}

function initializedAgent(overrides: Partial<OmpAcpAgentConnection> = {}): OmpAcpAgentConnection {
  const agent: OmpAcpAgentConnection = {
    initialize: vi.fn(() => Promise.resolve({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} } },
    })),
    listSessions: vi.fn(),
    newSession: vi.fn(),
    loadSession: vi.fn(),
    resumeSession: vi.fn(),
    closeSession: vi.fn(),
    prompt: vi.fn(),
    cancel: vi.fn(),
    setSessionMode: vi.fn(),
    setSessionConfigOption: vi.fn(),
    closeConnection: vi.fn(),
    ...overrides,
  };
  return agent;
}

function processDependencies(
  process: FakeProcess,
  agent: OmpAcpAgentConnection,
  captureClient?: (client: OmpAcpClientHandlers) => void,
  captureOutput?: (output: Readable) => void,
): OmpAcpProcessDependencies {
  return {
    spawn: vi.fn(() => process),
    createConnection: vi.fn((client: OmpAcpClientHandlers, _process: SpawnedOmpAcpProcess, output: Readable) => {
      captureClient?.(client);
      captureOutput?.(output);
      return agent;
    }),
  };
}

describe("OMP ACP process adapter", () => {
  it("makes the active agent profile authoritative over ambient OMP profiles", () => {
    const env = buildOmpAcpEnvironment({
      PATH: "/bin",
      OMP_PROFILE: "ambient-omp",
      PI_PROFILE: "ambient-pi",
      PI_CODING_AGENT_DIR: "/wrong/agent",
      PI_CODING_AGENT_SESSION_DIR: "/wrong/sessions",
    }, "/active/agent");

    expect(env).toMatchObject({
      PATH: "/bin",
      PI_CODING_AGENT_DIR: "/active/agent",
    });
    expect(env).not.toHaveProperty("OMP_PROFILE");
    expect(env).not.toHaveProperty("PI_PROFILE");
  });

  it("clears ambient session overrides when the active profile has none", () => {
    const env = buildOmpAcpEnvironment({ PI_CODING_AGENT_SESSION_DIR: "/wrong/sessions" }, "/active/agent");

    expect(env["PI_CODING_AGENT_DIR"]).toBe("/active/agent");
    expect(env).not.toHaveProperty("PI_CODING_AGENT_SESSION_DIR");
  });

  it("scrubs Windows-cased profile and session overrides", () => {
    const env = buildOmpAcpEnvironment({
      Omp_Profile: "ambient-omp",
      Pi_Profile: "ambient-pi",
      Pi_Coding_Agent_Dir: "/wrong/agent",
      Pi_Coding_Agent_Session_Dir: "/wrong/sessions",
    }, "/active/agent", "win32");

    expect(env).toEqual({
      PI_CODING_AGENT_DIR: "/active/agent",
    });
  });

  it("spawns omp acp, initializes ACP v1, and forwards notifications", async () => {
    const process = new FakeProcess();
    const agent = initializedAgent();
    const notifications: SessionNotification[] = [];
    let client: OmpAcpClientHandlers | undefined;
    const dependencies = processDependencies(process, agent, (value) => { client = value; });

    const runtime = await startOmpAcpProcess({
      command: "omp",
      agentDir: "/active/agent",
      env: { PATH: "/bin", OMP_PROFILE: "ignored" },
      onSessionUpdate: (notification) => { notifications.push(notification); },
      onFailure: vi.fn(),
    }, dependencies);
    const notification = {
      sessionId: "session-1",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } },
    } satisfies SessionNotification;
    client?.sessionUpdate(notification);

    const spawnCall = vi.mocked(dependencies.spawn).mock.calls[0];
    expect(spawnCall?.[0]).toBe("omp");
    expect(spawnCall?.[1]).toEqual(["acp"]);
    expect(spawnCall?.[2]).toMatchObject({
      env: { PATH: "/bin", PI_CODING_AGENT_DIR: "/active/agent" },
      cwd: globalThis.process.cwd(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    expect(agent.initialize).toHaveBeenCalledWith(expect.objectContaining({ protocolVersion: 1 }));
    expect(runtime.initialization.protocolVersion).toBe(1);
    expect(notifications).toEqual([notification]);
    expect(client?.requestPermission({
      sessionId: "session-1",
      toolCall: { toolCallId: "tool-1", title: "write" },
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
    })).toEqual({ outcome: { outcome: "cancelled" } });
    await runtime.close();
  });

  it("reports an actionable initialize failure and terminates the child", async () => {
    const process = new FakeProcess();
    process.stderr.write("bad profile\n");
    const agent = initializedAgent({ initialize: vi.fn().mockRejectedValue(new Error("unsupported protocol")) });

    await expect(startOmpAcpProcess({
      command: "omp",
      agentDir: "/active/agent",
      env: {},
      onSessionUpdate: vi.fn(),
      onFailure: vi.fn(),
    }, processDependencies(process, agent))).rejects.toThrow("Unable to initialize OMP ACP using \"omp acp\": unsupported protocol (stderr: bad profile)");
    expect(process.kill).toHaveBeenCalledTimes(1);
  });

  it("rejects an unsupported negotiated protocol version", async () => {
    const process = new FakeProcess();
    const agent = initializedAgent({
      initialize: vi.fn(() => Promise.resolve({ protocolVersion: 2 })),
    });

    await expect(startOmpAcpProcess({
      command: "omp",
      agentDir: "/active/agent",
      env: {},
      onSessionUpdate: vi.fn(),
      onFailure: vi.fn(),
    }, processDependencies(process, agent))).rejects.toThrow("Unable to initialize OMP ACP using \"omp acp\": negotiated unsupported protocol version 2; expected 1");
    expect(process.kill).toHaveBeenCalledTimes(1);
  });

  it("rejects spawn errors without waiting for an exit event", async () => {
    const process = new FakeProcess(false);
    const pendingInitialize = Promise.race<InitializeResponse>([]);
    const agent = initializedAgent({ initialize: vi.fn(() => pendingInitialize) });
    const started = startOmpAcpProcess({
      command: "omp",
      agentDir: "/active/agent",
      env: {},
      onSessionUpdate: vi.fn(),
      onFailure: vi.fn(),
    }, processDependencies(process, agent));

    process.emit("error", new Error("ENOENT"));
    process.emit("close", null, null);

    await expect(started).rejects.toThrow("Unable to initialize OMP ACP using \"omp acp\": failed to start: ENOENT");
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("reports process exit after startup and cleans up idempotently", async () => {
    const process = new FakeProcess();
    const onFailure = vi.fn();
    const runtime = await startOmpAcpProcess({
      command: "omp",
      agentDir: "/active/agent",
      env: {},
      onSessionUpdate: vi.fn(),
      onFailure,
    }, processDependencies(process, initializedAgent()));

    process.emit("exit", 17, null);
    await vi.waitFor(() => {
      expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "OMP ACP process exited with code 17" }));
    });

    await runtime.close();
    await runtime.close();
    expect(process.kill).not.toHaveBeenCalled();
  });


  it("fails initialization at the configured deadline", async () => {
    vi.useFakeTimers();
    try {
      const process = new FakeProcess();
      const agent = initializedAgent({ initialize: vi.fn(() => Promise.race<InitializeResponse>([])) });
      const started = startOmpAcpProcess({
        command: "omp",
        agentDir: "/active/agent",
        env: {},
        initializeTimeoutMs: 25,
        onSessionUpdate: vi.fn(),
        onFailure: vi.fn(),
      }, processDependencies(process, agent));
      const rejected = expect(started).rejects.toThrow("initialization timed out after 25ms");

      await vi.advanceTimersByTimeAsync(25);
      await rejected;
      expect(process.kill).toHaveBeenCalledWith("SIGTERM");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports an unexpected ACP transport close after startup", async () => {
    const process = new FakeProcess();
    const onFailure = vi.fn();
    let closeTransport: (() => void) | undefined;
    const closed = new Promise<void>((resolve) => {
      closeTransport = resolve;
    });
    const runtime = await startOmpAcpProcess({
      command: "omp",
      agentDir: "/active/agent",
      env: {},
      onSessionUpdate: vi.fn(),
      onFailure,
    }, processDependencies(process, initializedAgent({ closed })));

    if (closeTransport === undefined) throw new Error("transport close callback was not initialized");
    closeTransport();
    await vi.waitFor(() => {
      expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "OMP ACP connection closed" }));
    });
    expect(process.kill).toHaveBeenCalledWith("SIGTERM");
    await runtime.close();
  });

  it("terminates the child when an ACP output frame exceeds the byte limit", async () => {
    const process = new FakeProcess();
    const onFailure = vi.fn();
    let output: Readable | undefined;
    await startOmpAcpProcess({
      command: "omp",
      agentDir: "/active/agent",
      env: {},
      maxOutputFrameBytes: 8,
      onSessionUpdate: vi.fn(),
      onFailure,
    }, processDependencies(process, initializedAgent(), undefined, (value) => {
      output = value;
      output.resume();
    }));

    process.stdout.write("123456789");

    await vi.waitFor(() => {
      expect(onFailure).toHaveBeenCalledWith(expect.objectContaining({ message: "OMP ACP output frame exceeds 8 bytes" }));
    });
    expect(process.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it.each([
    ["malformed JSON", `{"jsonrpc":"2.0","method":"bad"\u001b[31msecret}\n`, "valid JSON"],
    ["non-object JSON", "42\n", "JSON-RPC object"],
    ["invalid JSON-RPC object", `{"secret":"do-not-reflect"}\n`, "valid JSON-RPC message"],
    ["null JSON-RPC error", '{"jsonrpc":"2.0","id":1,"error":null}\n', "valid JSON-RPC message"],
    ["fractional JSON-RPC error code", '{"jsonrpc":"2.0","id":1,"error":{"code":1.5,"message":"secret"}}\n', "valid JSON-RPC message"],
    ["non-string JSON-RPC error message", '{"jsonrpc":"2.0","id":1,"error":{"code":1,"message":7,"data":"secret"}}\n', "valid JSON-RPC message"],
  ])("terminates the child for %s without reflecting the frame", async (_label, frame, expectedMessage) => {
    const process = new FakeProcess();
    const failures: Error[] = [];
    const onFailure = vi.fn((error: Error) => { failures.push(error); });
    let output: Readable | undefined;
    await startOmpAcpProcess({
      command: "omp",
      agentDir: "/active/agent",
      env: {},
      onSessionUpdate: vi.fn(),
      onFailure,
    }, processDependencies(process, initializedAgent(), undefined, (value) => {
      output = value;
      output.resume();
    }));

    process.stdout.write(frame);

    await vi.waitFor(() => {
      expect(failures[0]?.message).toContain(expectedMessage);
    });
    expect(failures[0]?.message).not.toContain("secret");
    expect(process.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("terminates the child for invalid UTF-8 without forwarding mutated content", async () => {
    const process = new FakeProcess();
    const failures: Error[] = [];
    let output: Readable | undefined;
    await startOmpAcpProcess({
      command: "omp",
      agentDir: "/active/agent",
      env: {},
      onSessionUpdate: vi.fn(),
      onFailure: (error) => { failures.push(error); },
    }, processDependencies(process, initializedAgent(), undefined, (value) => {
      output = value;
      output.resume();
    }));
    const frame = Buffer.concat([
      Buffer.from('{"jsonrpc":"2.0","method":"session/se'),
      Buffer.from([0xff]),
      Buffer.from('cret"}\n'),
    ]);

    process.stdout.write(frame);

    await vi.waitFor(() => {
      expect(failures[0]?.message).toBe("OMP ACP output frame is not valid UTF-8");
    });
    expect(failures[0]?.message).not.toContain("secret");
    expect(process.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("fails closed when a valid JSON-RPC frame cannot be safely canonicalized", async () => {
    const process = new FakeProcess();
    const failures: Error[] = [];
    let output: Readable | undefined;
    await startOmpAcpProcess({
      command: "omp",
      agentDir: "/active/agent",
      env: {},
      onSessionUpdate: vi.fn(),
      onFailure: (error) => { failures.push(error); },
    }, processDependencies(process, initializedAgent(), undefined, (value) => {
      output = value;
      output.resume();
    }));
    const stringify = vi.spyOn(JSON, "stringify").mockImplementationOnce(() => {
      throw new RangeError("Maximum call stack size exceeded");
    });
    try {
      expect(() => { process.stdout.write('{"jsonrpc":"2.0","id":1,"result":{}}\n'); }).not.toThrow();
      await vi.waitFor(() => {
        expect(failures[0]?.message).toBe("OMP ACP output frame could not be safely serialized");
      });
      expect(process.kill).toHaveBeenCalledWith("SIGTERM");
    } finally {
      stringify.mockRestore();
    }
  });

  it("accepts every JSON-RPC ID and method shape supported by the SDK", async () => {
    const process = new FakeProcess();
    const failures: Error[] = [];
    let outputText = "";
    await startOmpAcpProcess({
      command: "omp",
      agentDir: "/active/agent",
      env: {},
      onSessionUpdate: vi.fn(),
      onFailure: (error) => { failures.push(error); },
    }, processDependencies(process, initializedAgent(), undefined, (output) => {
      output.setEncoding("utf8");
      output.on("data", (chunk: string) => { outputText += chunk; });
    }));
    const request = { jsonrpc: "2.0", id: null, method: "session/request_permission", params: {} };
    const response = { jsonrpc: "2.0", id: null, result: {} };
    const notification = { jsonrpc: "2.0", method: "", params: {} };
    const encodedFrames = [request, response, notification].map((frame) => `${JSON.stringify(frame)}\n`).join("");

    process.stdout.write(encodedFrames);

    await vi.waitFor(() => {
      expect(outputText).toBe(encodedFrames);
    });
    expect(failures).toEqual([]);
    expect(process.kill).not.toHaveBeenCalled();
  });

  it("escalates bounded shutdown from SIGTERM to SIGKILL", async () => {
    vi.useFakeTimers();
    try {
      const process = new FakeProcess(false);
      const runtime = await startOmpAcpProcess({
        command: "omp",
        agentDir: "/active/agent",
        env: {},
        shutdownGraceMs: 20,
        onSessionUpdate: vi.fn(),
        onFailure: vi.fn(),
      }, processDependencies(process, initializedAgent()));

      const closing = runtime.close();
      await vi.advanceTimersByTimeAsync(20);
      expect(process.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
      expect(process.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
      process.emit("exit", null, "SIGKILL");
      await closing;
    } finally {
      vi.useRealTimers();
    }
  });
});
