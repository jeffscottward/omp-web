# OMP Web configuration reference

OMP Web retains PI WEB's existing config-file locations and `PI_WEB_*` environment-variable names for compatibility. The downstream-specific runtime settings select the agent executable and profile used by sessiond.

The current downstream validation scope is local operation from a source checkout. Remote/federated behavior, package-manager UI flows, reverse-proxy deployment, and managed-service installation described by upstream PI WEB are not downstream support claims until they are separately validated.

## Config files

OMP Web retains two inherited config files:

- **Global OMP Web config:** `$PI_WEB_CONFIG`, or `$XDG_CONFIG_HOME/pi-web/config.json`, or `~/.config/pi-web/config.json`.
- **Project-local OMP Web config:** `<project>/.pi-web/config.json` for commit-able project settings.

The environment-variable and `.pi-web` names are compatibility surfaces; they do not by themselves select the embedded Pi runtime. OMP runtime state defaults separately to `~/.omp/agent`.

For the current source workflow, start the web/API and sessiond processes manually as described in the [installation guide](install.html). The upstream `pi-web install` and npm publication flows are not OMP Web installation instructions.

## Deployment scope

The documented downstream default is the local bind at `127.0.0.1:8504`. Do not treat inherited reverse-proxy, machine-federation, or public deployment settings as validated OMP Web deployment guidance.

## Precedence and reloads

Machine-global runtime values are resolved as:

```text
defaults → global config file → environment overrides
```

Supported project-local settings are then applied for that project's workspaces. For upload defaults, `<project>/.pi-web/config.json` overrides the global value.

Downstream runtime overrides include `PI_WEB_AGENT_COMMAND` and `PI_WEB_AGENT_DIR`. In the default OMP ACP mode, OMP Web rejects `PI_WEB_AGENT_SESSION_DIR`: the current OMP ACP server accepts `--session-dir` for new sessions but ignores it during session discovery, so the setting would create a false isolation boundary. Other `PI_WEB_*` settings remain inherited application configuration; legacy Pi aliases are not part of the documented OMP ACP contract unless separately validated.

Process restarts depend on the key:

- `host` / `port`: restart the gateway web/API service or process.
- `maxUploadBytes`: restart both the web/API process and the session daemon on that machine.
- `agent.command` / `agent.dir` / `spawnSessions` / `subsessions`: restart the session daemon on that machine. Removing a `PI_WEB_AGENT_SESSION_DIR` value rejected by OMP ACP mode also requires a restart.
- `pathAccess`: applies on the next request; existing file views may need a browser refresh.
- `uploads.defaultFolder`: applies to newly opened Files upload dialogs and new direct drag/drop batches after config/workspace refresh.
- `plugins`: reload the browser tab after changing OMP Web plugin enablement.
- OMP profile, package, or runtime-resource changes: restart sessiond when its long-lived ACP child must observe the new state. Downstream browser package-management flows have not yet been validated.
- `shortcuts`: saved settings apply in the browser after config refresh/save.

## Global config example

```json
{
  "host": "127.0.0.1",
  "port": 8504,
  "pathAccess": {
    "allowedPaths": ["~/SDKs", "/opt/reference"]
  },
  "uploads": {
    "defaultFolder": ".pi-web/uploads"
  },
  "maxUploadBytes": 67108864,
  "agent": {
    "command": "omp",
    "dir": "~/.omp/agent"
  },
  "spawnSessions": true,
  "subsessions": false,
  "plugins": {
    "workspace-tasks": { "enabled": true },
    "updates": { "enabled": true },
    "info": { "enabled": false }
  },
  "shortcuts": {
    "core:view.chat": "mod+1",
    "core:session.stop": null
  }
}
```

## Project-local config

Project-local config lives at `<project>/.pi-web/config.json`. Use it for settings that should follow a repository.

```json
{
  "version": 1,
  "pathAccess": {
    "allowedPaths": ["~/SDKs", "/opt/reference"]
  },
  "uploads": {
    "defaultFolder": "manual/uploads"
  }
}
```

Project-local `pathAccess.allowedPaths` entries are merged after the global list and deduplicated. Paths must still be host-absolute or `~`-prefixed; relative roots are not supported.

Project-local `uploads.defaultFolder` overrides the global upload destination for workspaces in that project. This workspace-effective field is inherited from PI WEB; remote/federated compatibility has not yet been validated for OMP Web.

Plugins may own separate project files, such as `.pi-web/tasks.json` for the built-in Workspace Tasks plugin.

## Configuration matrix

Rows with JSON key `—` are runtime-only environment variables, not config-file keys. `Global` means machine-global. In Settings, selected-machine-safe global keys (`pathAccess`, `uploads`, `maxUploadBytes`, `agent`, `spawnSessions`, `subsessions`, and `plugins`) are edited for the selected machine; gateway host/port/allowed-hosts, keyboard shortcuts, and machine registry/tokens stay local.

| Config | JSON key | Env var | Scope | Project-local behavior | Applies / restart |
| --- | --- | --- | --- | --- | --- |
| **Config-file keys** |  |  |  |  |  |
| Web/API bind host | `host` | `PI_WEB_HOST` | Global | Not supported locally | Restart web/API |
| Web/API port | `port` | `PI_WEB_PORT`, `PORT` | Global | Not supported locally | Restart web/API |
| Dev-server allowed hosts | `allowedHosts` | `PI_WEB_ALLOWED_HOSTS` | Global | Not supported locally | Restart dev web/UI |
| External filesystem roots | `pathAccess.allowedPaths` | — | Global + project | **Merges**: global roots first, then project roots; duplicates removed | Next file request; refresh existing views if needed |
| Manual file upload default folder | `uploads.defaultFolder` | — | Global + project | **Overrides**: project value wins for workspaces in that project; otherwise global/default applies | New Upload dialogs and direct drag/drop batches after config/workspace refresh |
| Upload/body limit | `maxUploadBytes` | `PI_WEB_MAX_UPLOAD_BYTES` | Global | Not supported locally | Restart web/API and session daemon on that machine |
| Agent executable | `agent.command` | `PI_WEB_AGENT_COMMAND` | Global/session daemon | Not supported locally | Restart sessiond; non-Pi commands start with `acp`, while a canonical Pi companion command selects the embedded Pi compatibility runtime |
| Agent profile state directory | `agent.dir` | `PI_WEB_AGENT_DIR` | Global/session daemon | Not supported locally | Restart sessiond; affects the selected runtime's authentication, settings, models, and sessions |
| Pi compatibility runtime can spawn sessions | `spawnSessions` | `PI_WEB_SPAWN_SESSIONS` | Global/session daemon | Not supported locally | Pi compatibility mode only; restart session daemon on that machine |
| Pi compatibility tracked subsessions (beta) | `subsessions` | `PI_WEB_SUBSESSIONS` | Global/session daemon | Not supported locally; also requires `spawnSessions` | Pi compatibility mode only; restart session daemon on that machine |
| Plugin enablement/settings | `plugins.<id>.enabled`, `plugins.<id>.settings` | — | Global | Not core local config; plugins may read their own project files | Reload browser tab |
| Keyboard shortcuts | `shortcuts.<actionId>` | — | Global | Not supported locally | Applies after settings save/config refresh |
| Project config version | `version` | — | Project | Project-local only; must be `1` when present | Next project-config read |
| **Runtime-only environment variables** |  |  |  |  |  |
| Global config file path | — | `PI_WEB_CONFIG` (`XDG_CONFIG_HOME` affects the default path) | Process/env | Selects the global config file; not a project config | Restart services/processes after changing env |
| Managed data directory | — | `PI_WEB_DATA_DIR` | Process/env | Not supported locally | Restart web/API and session daemon |
| Session daemon socket | — | `PI_WEB_SESSIOND_SOCKET` | Web/API + session daemon env | Not supported locally | Restart daemon and web/API; both must match |
| Session daemon TCP port | — | `PI_WEB_SESSIOND_PORT` | Session daemon env | Not supported locally | Restart session daemon; set `PI_WEB_SESSIOND_URL` for web/API too |
| Session daemon TCP host | — | `PI_WEB_SESSIOND_HOST` | Session daemon env | Not supported locally | Restart session daemon |
| Web-to-daemon URL | — | `PI_WEB_SESSIOND_URL` | Web/API env | Not supported locally | Restart web/API |
| Projects storage file | — | `PI_WEB_PROJECTS_FILE` | Web/API + session daemon env | Not supported locally | Restart services; advanced state override |
| Remote machines storage file | — | `PI_WEB_MACHINES_FILE` | Web/API env | Not supported locally | Restart web/API; advanced state override |
| OMP ACP session directory | — | `PI_WEB_AGENT_SESSION_DIR` | Session daemon env | Rejected for OMP | Unset it; current OMP ACP discovery ignores custom directories |
| OMP profile state directory | — | `PI_WEB_AGENT_DIR` | Web/API + session daemon env | Not supported locally | Restart sessiond |
| Skip update checks | — | `PI_WEB_SKIP_VERSION_CHECK`, `PI_WEB_OFFLINE`, `PI_SKIP_VERSION_CHECK`, `PI_OFFLINE` | Web/API env | Not supported locally | Restart web/API after env changes |

## Key details

### Managed data directory

`PI_WEB_DATA_DIR` sets the root for OMP Web-managed application state and defaults to `~/.pi-web`. Unless a more specific path override is configured, OMP Web stores its project and machine registries, locally discovered plugins, default session-daemon socket, and session archives beneath this root.

This setting does not change the OMP profile selected by `agent.dir` / `PI_WEB_AGENT_DIR`, which defaults to `~/.omp/agent`.

### External path access

`pathAccess.allowedPaths` grants OMP Web's file explorer and absolute `@` path completions access to specific filesystem roots outside the current workspace.

By default, workspace-relative file reads stay inside the workspace and absolute paths are denied. Add only roots you trust OMP Web to list and read through the browser UI.

Accepted root forms:

- Unix absolute paths: `/opt/reference`
- Home-relative paths: `~/SDKs`

When an absolute request is served, OMP Web expands `~`, canonicalizes the configured roots with `realpath`, requires roots to be existing directories, and rejects symlink escapes outside the allowed roots.

In **Settings → General**, external filesystem roots are saved on the selected machine. Gateway host, port, and allowed-hosts fields stay on the gateway config.

This is not a sandbox for the underlying OMP process or your OS user. It only controls OMP Web UI/API file exposure outside a workspace.

### Manual upload defaults

The Files panel can upload one or more files in two ways:

- Drop files onto the Files panel to upload immediately to the workspace-effective default folder.
- Use the toolbar **Upload** button to open the review dialog, edit the destination, and opt into upload options.

`uploads.defaultFolder` sets the workspace-effective default destination. The built-in default is `.pi-web/uploads`; a global config value applies to every project unless `<project>/.pi-web/config.json` sets a project-local override.

```json
{
  "uploads": {
    "defaultFolder": "manual/uploads"
  }
}
```

The value must be a non-empty workspace-relative folder. OMP Web normalizes repeated separators and backslashes to `/`, and rejects absolute paths or `..` traversal. In the upload dialog only, clearing the destination field uploads that batch to the workspace root.

Manual uploads use the workspace file-write path: paths stay workspace-relative, parent folder creation is enabled by default, and overwrite is disabled by default. Direct drag/drop always keeps `overwrite` off; the review dialog lets you explicitly enable overwrite when needed. Browser-owned XHR progress is shown per batch/file, conflicts and errors stay visible in the upload progress UI, and the final file-write response is the source of truth.

For machine federation, Settings saves the global upload default on the selected machine. This behavior is inherited from PI WEB and has not yet been validated for the downstream OMP runtime.

The per-request size limit is still controlled by `maxUploadBytes` / `PI_WEB_MAX_UPLOAD_BYTES` on the machine serving the upload.

### OMP ACP runtime and profile

`agent.command` defaults to `omp`. For every command other than a canonical Pi companion command, sessiond launches the configured executable with the `acp` subcommand, so the normal child command is `omp acp`. The executable must be on `PATH` in the environment that starts sessiond, or be configured as a host-absolute path.

An explicit command whose filename is the canonical Pi companion name—for example `pi`, `/path/to/pi`, or `pi.exe`—intentionally selects the inherited embedded Pi SDK instead. Pi compatibility mode does not spawn `<command> acp`; it retains Pi session-directory and capability semantics, and the ACP permission-denial guarantee below does not apply. Use the default `omp` command for the OMP ACP runtime.

`agent.dir` selects the active runtime's profile/state directory and defaults to `~/.omp/agent` for OMP. Keep OMP state separate from `~/.pi/agent`, which belongs to Pi Coding Agent, and from `~/.pi-web`, which stores inherited OMP Web application data.

```json
{
  "agent": {
    "command": "omp",
    "dir": "~/.omp/agent"
  }
}
```

Environment variables take precedence over the config file. `PI_WEB_AGENT_COMMAND` overrides the executable, and `PI_WEB_AGENT_DIR` overrides the profile directory. In OMP ACP mode, OMP Web refuses to start sessiond when `PI_WEB_AGENT_SESSION_DIR` is set because current OMP ACP session discovery ignores the custom directory. This fail-closed behavior prevents sessions from the default store from appearing inside an apparently isolated deployment. The `PI_WEB_*` names are preserved API compatibility, not evidence that the embedded Pi runtime is active; explicitly selecting a canonical Pi companion command is the exception.

In OMP ACP mode, sessiond resolves these values once when it starts. It then creates one long-lived child process and ACP client connection over stdin/stdout, uses ACP v1 for session operations, and owns child cleanup. The web/API and client talk to sessiond; they do not import the OMP TypeScript SDK or own the `omp acp` process.

In OMP ACP mode, ACP permission requests that require interactive confirmation are denied because OMP Web does not yet have an approval UI. OMP Web never silently approves such a request. Operations already permitted by deliberate OMP policy or tool settings can run without a prompt; keep those pre-approvals narrow. Pi compatibility mode retains the inherited Pi permission and capability behavior instead. An interactive browser approval flow for ACP remains future work.

Restart sessiond manually after changing the command, profile directory, active runtime authentication/profile state, or daemon-loaded code. Remove any `PI_WEB_AGENT_SESSION_DIR` value rejected by OMP ACP mode before restarting. For a source-run daemon, stop the current `npm run start:sessiond` process with Ctrl-C, wait for it to exit, and run that command again. If the checkout is already managed by the inherited systemd user service, run `systemctl --user restart pi-web-sessiond.service`. Restarting only the web/API process or reloading the browser does not apply these changes.

Upstream [PI WEB PR #57](https://github.com/jmfederico/pi-web/pull/57) added Pi-compatible companion-command and profile configuration while keeping sessions on PI WEB's embedded Pi SDK. OMP Web adds the actual OMP runtime boundary through `omp acp` over stdio and deliberately preserves the canonical Pi companion command as an explicit compatibility fallback.

### Pi compatibility session daemon tools

The inherited `spawnSessions` and `subsessions` settings apply only when a canonical Pi companion command selects the embedded Pi compatibility runtime. They do not inject tools into OMP ACP sessions; OMP tool availability comes from the active OMP profile and runtime.

In Pi compatibility mode, `spawnSessions` controls whether agents receive the `spawn_session` tool. It defaults to `true`; set it to `false` if you do not want an agent to start independent OMP Web sessions.

`subsessions` is beta and controls whether agents receive the tracked-subsession tools: `spawn_subsession`, `list_subsessions`, `check_subsession`, `read_subsession`, and `yield_to_subsessions`. It defaults to `false` and also requires `spawnSessions` to be enabled.

Tracked subsessions are join-oriented. Calling `spawn_subsession` returns immediately, so the parent can continue independent work while the child runs. Work whose result the parent does not need to join belongs in the fire-and-forget `spawn_session` tool instead.

At a join point, after finishing its independent work, the parent calls `yield_to_subsessions` alone as the final action in its tool batch. OMP ends a tool batch early only when every result in that batch is terminating. If any tracked child is still working, the action ends the current agent run so the parent becomes idle. If none are working, it does not end the run and clearly reports that there is nothing to wait for.

A completion notice wakes an idle parent or queues behind in-flight work. Each notice lists any other tracked children still working, so the parent can continue work or call `yield_to_subsessions` again at the next join point. Further notices arrive automatically; do not poll.

`list_subsessions`, `check_subsession`, and `read_subsession` never yield or change control flow. They are for deliberate inspection or recovery, not completion polling. While a child works, agent-facing `check_subsession` and `read_subsession` withhold partial output and direct the parent to continue independent work or yield at the join point. Output becomes available when the child stops. In notices and inspection results, OMP Web guidance precedes a labeled marker and the child output or transcript always comes last.

In **Settings → Session daemon**, these keys are saved on the selected machine. Restart the session daemon on that machine after changing them.

### Plugin config

The `plugins` key is only for OMP Web browser plugin enablement/settings on the machine whose config you are editing. Downstream OMP package-management behavior is not yet validated. Inherited plugin enablement remains separate from runtime package installation.

Plugins are enabled by default. Set `plugins.<id>.enabled` to `false` to remove a plugin from that machine's `/pi-web-plugins/manifest.json` before the browser imports it. Settings lists discovered plugins from the selected machine, including disabled entries exposed by that machine.

```json
{
  "plugins": {
    "workspace-tasks": { "enabled": true, "settings": {} },
    "updates": { "enabled": false }
  }
}
```

Reload the browser tab after changing plugin enablement. Already-loaded plugin JavaScript is not unloaded from the current page.

### Shortcut config

Shortcut values are keyed by action id. Values are shortcut strings such as `mod+k` or `mod+g p`; `null` disables that action's shortcut.

```json
{
  "shortcuts": {
    "core:view.chat": "mod+1",
    "core:session.stop": null
  }
}
```

Prefer Settings → Keyboard for editing shortcuts interactively.

## Optional completion tools

File and path `@` completions work without extra tools. If `fzf` is available on the OMP Web server's `PATH`, OMP Web uses it to improve completion filtering/ranking; otherwise it falls back to built-in ranking.
