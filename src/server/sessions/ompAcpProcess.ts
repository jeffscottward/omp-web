import { spawn as spawnChildProcess } from "node:child_process";
import { once as onceEvent, type EventEmitter } from "node:events";
import { Readable, Transform, Writable, type TransformCallback } from "node:stream";
import { TextDecoder } from "node:util";
import {
  PROTOCOL_VERSION,
  client as createAcpClient,
  methods,
  ndJsonStream,
  type CancelNotification,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type InitializeRequest,
  type InitializeResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionNotification,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
} from "@agentclientprotocol/sdk";

export interface OmpAcpAgentConnection {
  initialize: (params: InitializeRequest) => Promise<InitializeResponse>;
  listSessions: (params: ListSessionsRequest) => Promise<ListSessionsResponse>;
  newSession: (params: NewSessionRequest) => Promise<NewSessionResponse>;
  loadSession: (params: LoadSessionRequest) => Promise<LoadSessionResponse>;
  resumeSession: (params: ResumeSessionRequest) => Promise<ResumeSessionResponse>;
  closeSession: (params: CloseSessionRequest) => Promise<CloseSessionResponse>;
  prompt: (params: PromptRequest) => Promise<PromptResponse>;
  cancel: (params: CancelNotification) => Promise<void>;
  setSessionMode: (params: SetSessionModeRequest) => Promise<SetSessionModeResponse>;
  setSessionConfigOption: (params: SetSessionConfigOptionRequest) => Promise<SetSessionConfigOptionResponse>;
  readonly closed?: Promise<void>;
  closeConnection: () => void;
}

export interface SpawnedOmpAcpProcess extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  kill: (signal?: NodeJS.Signals) => boolean;
}

export interface OmpAcpSpawnOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
  shell: false;
  windowsHide: true;
  stdio: ["pipe", "pipe", "pipe"];
}

export interface OmpAcpClientHandlers {
  requestPermission: (params: RequestPermissionRequest) => RequestPermissionResponse;
  sessionUpdate: (notification: SessionNotification) => void;
}

export interface OmpAcpProcessDependencies {
  spawn: (command: string, args: string[], options: OmpAcpSpawnOptions) => SpawnedOmpAcpProcess;
  createConnection: (client: OmpAcpClientHandlers, process: SpawnedOmpAcpProcess, output: Readable) => OmpAcpAgentConnection;
}

export interface StartOmpAcpProcessOptions {
  command: string;
  agentDir: string;
  env: NodeJS.ProcessEnv;
  initializeTimeoutMs?: number;
  maxOutputFrameBytes?: number;
  shutdownGraceMs?: number;
  onSessionUpdate: (notification: SessionNotification) => void;
  onFailure: (error: Error) => void;
}

export interface OmpAcpProcessRuntime {
  readonly agent: OmpAcpAgentConnection;
  readonly initialization: InitializeResponse;
  close: () => Promise<void>;
}

const MAX_STDERR_LENGTH = 4_000;
const DEFAULT_INITIALIZE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_FRAME_BYTES = 4 * 1024 * 1024;
const DEFAULT_SHUTDOWN_GRACE_MS = 2_000;

const defaultDependencies: OmpAcpProcessDependencies = {
  spawn(command, args, options) {
    return spawnChildProcess(command, args, options);
  },
  createConnection(client, process, output) {
    // Node and the DOM model the same byte stream with incompatible generic backing-buffer types.
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
    const input = Readable.toWeb(output) as unknown as ReadableStream<Uint8Array>;
    const stream = ndJsonStream(Writable.toWeb(process.stdin), input);
    const connection = createAcpClient({ name: "OMP Web" })
      .onRequest(methods.client.session.requestPermission, ({ params }) => client.requestPermission(params))
      .onNotification(methods.client.session.update, ({ params }) => {
        client.sessionUpdate(params);
      })
      .connect(stream);
    const agent = connection.agent;
    return {
      closed: connection.closed,
      initialize: (params) => agent.request(methods.agent.initialize, params),
      listSessions: (params) => agent.request(methods.agent.session.list, params),
      newSession: (params) => agent.request(methods.agent.session.new, params),
      loadSession: (params) => agent.request(methods.agent.session.load, params),
      resumeSession: (params) => agent.request(methods.agent.session.resume, params),
      closeSession: (params) => agent.request(methods.agent.session.close, params),
      prompt: (params) => agent.request(methods.agent.session.prompt, params),
      cancel: (params) => agent.notify(methods.agent.session.cancel, params),
      setSessionMode: (params) => agent.request(methods.agent.session.setMode, params),
      setSessionConfigOption: (params) => agent.request(methods.agent.session.setConfigOption, params),
      closeConnection: () => {
        connection.close();
      },
    };
  },
};

export function buildOmpAcpEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  agentDir: string,
  platform: NodeJS.Platform = globalThis.process.platform,
): NodeJS.ProcessEnv {
  const blockedKeys = ["OMP_PROFILE", "PI_PROFILE", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"];
  const isBlocked = (key: string): boolean => blockedKeys.some((blockedKey) =>
    platform === "win32" ? key.toLowerCase() === blockedKey.toLowerCase() : key === blockedKey
  );
  const env = Object.fromEntries(Object.entries(baseEnv).filter(([key]) => !isBlocked(key)));
  env["PI_CODING_AGENT_DIR"] = agentDir;
  return env;
}

export async function startOmpAcpProcess(
  options: StartOmpAcpProcessOptions,
  dependencies: OmpAcpProcessDependencies = defaultDependencies,
): Promise<OmpAcpProcessRuntime> {
  const commandLabel = `${options.command} acp`;
  const maxOutputFrameBytes = options.maxOutputFrameBytes ?? DEFAULT_MAX_OUTPUT_FRAME_BYTES;
  if (!Number.isSafeInteger(maxOutputFrameBytes) || maxOutputFrameBytes <= 0) {
    throw new Error("OMP ACP maximum output frame size must be a positive safe integer");
  }

  let process: SpawnedOmpAcpProcess;
  try {
    process = dependencies.spawn(options.command, ["acp"], {
      cwd: globalThis.process.cwd(),
      env: buildOmpAcpEnvironment(options.env, options.agentDir),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (error) {
    throw initializeError(commandLabel, `failed to start: ${errorMessage(error)}`);
  }

  let stderr = "";
  const recordStderr = (chunk: Buffer | string): void => {
    if (stderr.length >= MAX_STDERR_LENGTH) return;
    stderr = `${stderr}${chunk.toString()}`.slice(0, MAX_STDERR_LENGTH);
  };
  const bufferedStderr: unknown = process.stderr.read();
  if (typeof bufferedStderr === "string" || Buffer.isBuffer(bufferedStderr)) recordStderr(bufferedStderr);
  process.stderr.on("data", recordStderr);

  let closing = false;
  let terminated = false;
  const processError = new Promise<never>((_resolve, reject) => {
    process.once("error", (error: Error) => {
      reject(new Error(`failed to start: ${error.message}`));
    });
  });
  const terminationEvent = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (terminated) return;
      terminated = true;
      resolve({ code, signal });
    };
    process.once("exit", settle);
    process.once("close", settle);
  });
  const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  const terminateProcess = async (): Promise<void> => {
    if (terminated) return;
    if (!process.kill("SIGTERM")) return;
    if (await settlesWithin(terminationEvent, shutdownGraceMs)) return;
    if (!process.kill("SIGKILL")) return;
    await settlesWithin(terminationEvent, shutdownGraceMs);
  };
  const processFailure = Promise.race([
    processError,
    terminationEvent.then(({ code, signal }) => {
      const detail = typeof code === "number" ? `code ${String(code)}` : `signal ${typeof signal === "string" ? signal : "unknown"}`;
      throw new Error(`OMP ACP process exited with ${detail}`);
    }),
  ]);

  const output = process.stdout.pipe(new NdjsonFrameLimitTransform(maxOutputFrameBytes));
  const outputFailure = Promise.race([
    onceEvent(process.stdout, "error"),
    onceEvent(output, "error"),
  ]).then(([error]) => {
    throw error instanceof Error ? error : new Error(String(error));
  });
  const client: OmpAcpClientHandlers = {
    requestPermission() {
      return { outcome: { outcome: "cancelled" } };
    },
    sessionUpdate(notification) {
      options.onSessionUpdate(notification);
    },
  };

  let agent: OmpAcpAgentConnection;
  try {
    agent = dependencies.createConnection(client, process, output);
  } catch (error) {
    closing = true;
    await terminateProcess();
    throw initializeError(commandLabel, errorMessage(error), stderr);
  }
  const connectionFailure = agent.closed?.then(() => {
    throw new Error("OMP ACP connection closed");
  }) ?? new Promise<never>(() => undefined);
  const runtimeFailure = Promise.race([processFailure, outputFailure, connectionFailure]);

  let initialization: InitializeResponse;
  const initializeTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
  const initializeDeadline = rejectionDeadline(initializeTimeoutMs, `initialization timed out after ${String(initializeTimeoutMs)}ms`);
  try {
    initialization = await Promise.race([
      agent.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "OMP Web", version: "1" },
      }),
      runtimeFailure,
      initializeDeadline.promise,
    ]);
    if (initialization.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`negotiated unsupported protocol version ${String(initialization.protocolVersion)}; expected ${String(PROTOCOL_VERSION)}`);
    }
  } catch (error) {
    closing = true;
    try {
      agent.closeConnection();
    } catch {
      // Child termination below remains authoritative when initialization breaks the transport.
    }
    await terminateProcess();
    throw initializeError(commandLabel, errorMessage(error), stderr);
  } finally {
    initializeDeadline.cancel();
  }

  let failureReported = false;
  void runtimeFailure.catch((error: unknown) => {
    if (closing || failureReported) return;
    failureReported = true;
    const failure = error instanceof Error ? error : new Error(String(error));
    options.onFailure(failure);
    void terminateProcess();
  });

  const closeProcess = async (): Promise<void> => {
    closing = true;
    try {
      agent.closeConnection();
    } catch {
      // Process termination below remains authoritative when the transport is already broken.
    }
    await terminateProcess();
  };

  let closePromise: Promise<void> | undefined;
  return {
    agent,
    initialization,
    close() {
      closePromise ??= closeProcess();
      return closePromise;
    },
  };
}

class NdjsonFrameLimitTransform extends Transform {
  private readonly frameChunks: Buffer[] = [];
  private frameBytes = 0;

  constructor(private readonly maxFrameBytes: number) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    let segmentStart = 0;
    let newlineIndex = chunk.indexOf(0x0a, segmentStart);
    while (newlineIndex >= 0) {
      const appendError = this.appendFrameChunk(chunk.subarray(segmentStart, newlineIndex));
      if (appendError !== undefined) {
        callback(appendError);
        return;
      }
      const frameError = this.emitValidatedFrame();
      if (frameError !== undefined) {
        callback(frameError);
        return;
      }
      segmentStart = newlineIndex + 1;
      newlineIndex = chunk.indexOf(0x0a, segmentStart);
    }
    const appendError = this.appendFrameChunk(chunk.subarray(segmentStart));
    callback(appendError);
  }

  override _flush(callback: TransformCallback): void {
    callback(this.emitValidatedFrame());
  }

  private appendFrameChunk(chunk: Buffer): Error | undefined {
    if (this.frameBytes + chunk.length > this.maxFrameBytes) {
      return new Error(`OMP ACP output frame exceeds ${String(this.maxFrameBytes)} bytes`);
    }
    if (chunk.length > 0) this.frameChunks.push(chunk);
    this.frameBytes += chunk.length;
    return undefined;
  }

  private emitValidatedFrame(): Error | undefined {
    const frame = Buffer.concat(this.frameChunks, this.frameBytes);
    this.frameChunks.length = 0;
    this.frameBytes = 0;
    let trimmedFrame: string;
    try {
      trimmedFrame = new TextDecoder("utf-8", { fatal: true }).decode(frame).trim();
    } catch {
      return new Error("OMP ACP output frame is not valid UTF-8");
    }
    if (trimmedFrame === "") return undefined;

    let message: unknown;
    try {
      message = JSON.parse(trimmedFrame);
    } catch {
      return new Error("OMP ACP output frame is not valid JSON");
    }
    if (!isRecord(message)) {
      return new Error("OMP ACP output frame must be a JSON-RPC object");
    }
    if (!isJsonRpcMessage(message)) {
      return new Error("OMP ACP output frame is not a valid JSON-RPC message");
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(message);
    } catch {
      return new Error("OMP ACP output frame could not be safely serialized");
    }
    this.push(`${serialized}\n`);
    return undefined;
  }
}

function isJsonRpcMessage(message: Record<string, unknown>): boolean {
  if (message["jsonrpc"] !== "2.0") return false;
  const id = message["id"];
  const hasValidId = id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
  if ("method" in message) {
    if (typeof message["method"] !== "string") return false;
    if ("result" in message || "error" in message) return false;
    return !("id" in message) || hasValidId;
  }
  if (!("id" in message) || !hasValidId) return false;
  const hasResult = "result" in message;
  const hasError = "error" in message;
  if (hasResult === hasError) return false;
  return !hasError || isJsonRpcError(message["error"]);
}

function isJsonRpcError(value: unknown): boolean {
  return isRecord(value)
    && typeof value["code"] === "number"
    && Number.isInteger(value["code"])
    && typeof value["message"] === "string";
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectionDeadline(timeoutMs: number, message: string): { promise: Promise<never>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new Error(message)); }, Math.max(0, timeoutMs));
  });
  return {
    promise,
    cancel() {
      clearTimeout(timer);
    },
  };
}

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => { resolve(false); }, Math.max(0, timeoutMs));
  });
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function initializeError(commandLabel: string, detail: string, stderr = ""): Error {
  const stderrMessage = stderr.trim();
  return new Error(`Unable to initialize OMP ACP using ${JSON.stringify(commandLabel)}: ${detail}${stderrMessage === "" ? "" : ` (stderr: ${stderrMessage})`}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
