# Argus

Argus is a self-hosted server and CLI that gives apps and AI agents a common API for the tools you use.

[Quick start](#quick-start) · [Module catalog](https://argx.dev/modules) · [Manual](docs/manual.md) · [Build a module](docs/manual.md#writing-a-module)

## How it works

The core loads modules at startup and serves their HTTP and WebSocket APIs. Each module describes its own endpoints and request schemas. Clients and agents can discover what a running server supports through [`GET /core/skill`](docs/manual.md#what-the-server-says-about-itself).

This repository includes the server, the `argus` CLI, and two examples. You can [install additional modules](docs/manual.md#the-modules) or build your own.

## Quick start

You'll need **Node.js 26+** and npm on macOS or Linux. The first example runs without Docker or a database.

```sh
git clone https://github.com/hundredeyed/argus.git
cd argus
npm ci
node src/main.ts
```

Argus listens on `127.0.0.1:7700` by default. In a second terminal, open the same directory and call the bundled [hello](modules/hello/MODULE.md) module with the server's [access token](docs/manual.md#access).

```sh
curl -sS -H "Authorization: Bearer $(npm run --silent token)" \
  http://127.0.0.1:7700/api/hello/
```

The [default configuration](argus.config.example.json) sets the greeting to `hi`.

```json
{"message":"hi, world"}
```

Run `npx argus status` to see which modules started. The [notes](modules/notes/MODULE.md) example reports `failed` until you [enable PostgreSQL](docs/manual.md#the-stores). This is expected on a fresh install and leaves `hello` running.

Press Ctrl-C in the first terminal to stop the server.

## Documentation

- [Server manual](docs/manual.md) covers configuration, access, updates, and troubleshooting.
- [CLI reference](docs/manual.md#the-argus-command) explains how to manage a running server and its modules.
- [Module tutorial](docs/manual.md#writing-a-module) walks through a working example. The [module contract](docs/module-contract.md) lists the requirements.
- [Development guide](docs/manual.md#working-on-the-code) covers local checks and tests.
