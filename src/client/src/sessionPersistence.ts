import type { MachineRuntime, SessionInfo, SessionStatus } from "./api";
import { isCachedNewSessionInfo } from "./cachedNewSessions";
import { PI_WEB_CAPABILITIES, supportsPiWebCapability } from "../../shared/capabilities";

export type SessionPersistenceState = "persisted" | "transient" | "unknown";

export interface SessionPersistenceOptions {
  /**
   * True when the selected runtime advertises reliable persisted/transient
   * session state. Legacy federated runtimes omit this field, so missing data
   * must preserve the old "listed sessions are persisted" behavior.
   */
  authoritative?: boolean;
  /**
   * False when a successful runtime probe does not advertise session archive
   * support. Undefined preserves compatibility when discovery is unavailable.
   */
  archivable?: boolean;
}

export function hasAuthoritativeSessionPersistence(runtime: Pick<MachineRuntime, "ok" | "capabilities"> | undefined): boolean {
  return runtime?.ok === true && supportsPiWebCapability(runtime, PI_WEB_CAPABILITIES.sessionsPersistedState);
}

export function sessionPersistenceOptionsForRuntime(runtime: Pick<MachineRuntime, "ok" | "capabilities"> | undefined): SessionPersistenceOptions {
  return {
    authoritative: hasAuthoritativeSessionPersistence(runtime),
    ...(runtime?.ok === true ? { archivable: supportsPiWebCapability(runtime, PI_WEB_CAPABILITIES.sessionsArchive) } : {}),
  };
}

export function sessionPersistenceState(session: SessionInfo | undefined, status?: SessionStatus, options: SessionPersistenceOptions = {}): SessionPersistenceState {
  if (session === undefined) return "unknown";
  const statusPersisted = status?.sessionId === session.id ? status.persisted : undefined;
  const persisted = statusPersisted ?? session.persisted;
  if (persisted === true) return "persisted";
  if (persisted === false || isCachedNewSessionInfo(session)) return "transient";
  if (options.authoritative !== true) return "persisted";
  return "unknown";
}

export function isWritablePersistedSessionInfo(session: SessionInfo | undefined, status?: SessionStatus, options: SessionPersistenceOptions = {}): boolean {
  return session !== undefined
    && session.archived !== true
    && sessionPersistenceState(session, status, options) === "persisted";
}

export function isArchivableSessionInfo(session: SessionInfo | undefined, status?: SessionStatus, options: SessionPersistenceOptions = {}): boolean {
  return options.archivable !== false && isWritablePersistedSessionInfo(session, status, options);
}

export function isTransientNewSessionInfo(session: SessionInfo | undefined, status?: SessionStatus, options?: SessionPersistenceOptions): boolean {
  return session !== undefined && session.archived !== true && sessionPersistenceState(session, status, options) === "transient";
}
