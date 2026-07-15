# OMP Web

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**OMP Web is a downstream fork of [PI WEB](https://github.com/jmfederico/pi-web) that connects its persistent workspace UI to [Oh My Pi](https://github.com/can1357/oh-my-pi) through the Agent Client Protocol (ACP).**

Run OMP where your repositories, tools, credentials, and build caches already live, while keeping the browser-facing web/API process separate from the long-lived session runtime.

## Current scope

The downstream workflow currently documented here is a local, source-based install. An OMP-specific npm release, managed-service install, and broader deployment validation are not complete. Upstream PI WEB package-install commands are therefore not OMP Web install instructions.

## Requirements

- Node.js 22 or newer
- npm and git
- the `omp` executable on `PATH`
- an OMP profile configured with `omp setup`
- the development tools your agents need

## Local quick start

Clone and build the source:

```bash
git clone https://github.com/jeffscottward/omp-web.git
cd omp-web
npm install
omp setup
npm run build
```

Start the long-lived session daemon in one terminal:

```bash
cd omp-web
npm run start:sessiond
```

Start the local web/API process in a second terminal:

```bash
cd omp-web
npm start
```

Then open <http://127.0.0.1:8504>. Keep both terminals running.

## Runtime model

By default, the session daemon owns one long-lived `omp acp` child process and ACP connection over stdio. OMP state defaults to `~/.omp/agent`. The web/API and client can reload independently without taking ownership of that child.

Explicitly configuring a canonical Pi companion command such as `pi` selects the inherited embedded Pi compatibility runtime instead; it does not spawn `pi acp` and retains Pi session-directory, capability, and permission semantics.

Restart the session daemon manually after changing its code, the OMP command/profile configuration, or anything else loaded only by sessiond. See the [installation and operations guide](docs/install.html) for the split development commands and the [FAQ](docs/faq.html) for copyable recovery steps.

## Security

The built web/API process binds to `127.0.0.1:8504` by default. OMP Web assumes a trusted user, trusted repositories, and trusted local paths; it is not a sandbox, authentication boundary, or multi-tenant service. Do not expose it directly to an untrusted network.

In OMP ACP mode, requests that require interactive permission are denied rather than silently approved. Deliberately pre-approved OMP policy/tool settings can run; browser-based approval is future work. The explicit Pi compatibility runtime retains inherited Pi permission behavior.

## Documentation

- [Installation, architecture, and operations](docs/install.html)
- [OMP runtime configuration](docs/config.md#omp-acp-runtime-and-profile)
- [Failure recovery and FAQ](docs/faq.html)
- [Upstream PI WEB](https://github.com/jmfederico/pi-web)
- [Oh My Pi](https://github.com/can1357/oh-my-pi)

## Attribution and license

OMP Web preserves the work of the upstream [PI WEB project](https://github.com/jmfederico/pi-web). It is distributed under the upstream MIT license: Copyright © 2026 Federico Jaramillo Martinez. See [LICENSE](LICENSE).
