import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionModel, SessionStatus } from "../api";
import { initialAppState, type AppState } from "../appState";
import { SessionController } from "../controllers/sessionController";
import { PiWebApp } from "./PiWebApp";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PiWebApp model selection", () => {
  it("preserves and dispatches a providerless ACP model ID", async () => {
    const app = createApp();
    const controller = appSessionController(app);
    const modelId = "provider/model";
    vi.spyOn(controller, "listModels").mockResolvedValue([{ id: modelId }]);
    const setModel = vi.spyOn(controller, "setModel").mockResolvedValue(undefined);
    setAppState(app, { ...initialAppState(), status: statusWithModel({ id: modelId }) });

    await callAppPromise(app, "openModelDialog");

    const dialog = appState(app).modelDialog;
    expect(dialog?.selectedValue).toBe(modelId);
    expect(dialog?.options.map(({ value, label }) => ({ value, label }))).toEqual([
      { value: modelId, label: `${modelId} ✓ current` },
    ]);

    await callAppPromise(app, "pickModel", modelId);

    expect(setModel).toHaveBeenCalledOnce();
    expect(setModel).toHaveBeenCalledWith("", modelId);
    expect(appState(app).modelDialog).toBeUndefined();
  });

  it("keeps separately grouped provider selections dispatching provider and model ID", async () => {
    const app = createApp();
    const controller = appSessionController(app);
    const model: SessionModel = { provider: "anthropic", id: "claude/opus" };
    vi.spyOn(controller, "listModels").mockResolvedValue([model]);
    const setModel = vi.spyOn(controller, "setModel").mockResolvedValue(undefined);
    setAppState(app, { ...initialAppState(), status: statusWithModel(model) });

    await callAppPromise(app, "openModelDialog");

    const dialog = appState(app).modelDialog;
    expect(dialog?.selectedValue).toBe("anthropic/claude/opus");
    expect(dialog?.options).toEqual([
      { value: "anthropic/claude/opus", label: "claude/opus ✓ current", description: "anthropic" },
    ]);

    await callAppPromise(app, "pickModel", "anthropic/claude/opus");

    expect(setModel).toHaveBeenCalledOnce();
    expect(setModel).toHaveBeenCalledWith("anthropic", "claude/opus");
    expect(appState(app).modelDialog).toBeUndefined();
  });
});

function createApp(): PiWebApp {
  const storage = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  };
  vi.stubGlobal("window", { location: { search: "" }, localStorage: storage });
  return new PiWebApp();
}

function statusWithModel(model: SessionModel): SessionStatus {
  return {
    sessionId: "session-1",
    model,
    isStreaming: false,
    isCompacting: false,
    isBashRunning: false,
    pendingMessageCount: 0,
    queuedMessages: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
  };
}

function setAppState(app: PiWebApp, state: AppState): void {
  if (!Reflect.set(app, "state", state)) throw new Error("Could not set PiWebApp state");
}

function appState(app: PiWebApp): AppState {
  const state: unknown = Reflect.get(app, "state");
  if (!isAppState(state)) throw new Error("PiWebApp state was unavailable");
  return state;
}

function isAppState(value: unknown): value is AppState {
  return typeof value === "object" && value !== null && Reflect.has(value, "modelDialog");
}

function appSessionController(app: PiWebApp): SessionController {
  const controller: unknown = Reflect.get(app, "sessions");
  if (!(controller instanceof SessionController)) throw new Error("PiWebApp SessionController was unavailable");
  return controller;
}

async function callAppPromise(app: PiWebApp, methodName: string, ...args: readonly unknown[]): Promise<void> {
  const method: unknown = Reflect.get(app, methodName);
  if (typeof method !== "function") throw new Error(`PiWebApp.${methodName} is not callable`);
  const result: unknown = Reflect.apply(method, app, args);
  if (!(result instanceof Promise)) throw new Error(`PiWebApp.${methodName} did not return a promise`);
  await result;
}
