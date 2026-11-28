## Purpose

`hello` is the example module of the Argus server. It answers a greeting over HTTP, echoes messages over a WebSocket, and gives
other modules one function, `greet()`. It is there to be read and copied: it shows a module's manifest, its settings
schema, an HTTP route and a WebSocket route with descriptions and schemas, and a public API that another module (such
as `notes`) calls through `app.modules`.

## Problem

Someone writing a first module, or checking that a server works, needs a small module that is known to be right: one
that keeps the module contract, needs no store, and answers something visible. Without it they would read the contract
and the core's code and assemble a module by trial. An operator can also use `GET /api/hello/` and the echo socket to
see that the server, the token and WebSocket upgrades work end to end.

## Concepts

- **greeting**: the word put before a name, from the setting `greeting`. It is fixed when the module starts.
- **greet(name)**: the greeting, a comma and a space, then the name: `hello, world`.
- **echo socket**: a WebSocket at `/api/hello/echo`. Each message it receives is sent back on the same socket, a text
  message as text and a binary message as binary. The module keeps no state between messages or sockets.

## Examples

Greet the world with the configured greeting:

```sh
curl -s -H "Authorization: Bearer $(argus token)" http://127.0.0.1:7700/api/hello/
```

```json
{ "message": "hello, world" }
```

With `"settings": { "greeting": "hi" }` the same call answers `{"message":"hi, world"}`.

Echo over a WebSocket at `ws://127.0.0.1:7700/api/hello/echo`. A browser cannot set the `Authorization` header on a
WebSocket, so it offers the token as the subprotocol `argus-token.<token>` together with one more protocol; the server
selects the other one. Here in Node 26, which has `WebSocket` built in:

```js
const token = '<the output of argus token>'
const ws = new WebSocket('ws://127.0.0.1:7700/api/hello/echo', ['argus', `argus-token.${token}`])
ws.binaryType = 'arraybuffer'
ws.onopen = () => {
  ws.send('ping') // answered with the text message "ping"
  ws.send(new Uint8Array([1, 2, 3])) // answered with a binary message of the bytes 1, 2, 3
}
ws.onmessage = (event) => console.log(event.data)
```

A client that can set headers, such as the `ws` package, may send `Authorization: Bearer <token>` instead.

Call it from another module. Name it in that module's `package.json`:

```json
{ "argus": { "name": "greeter", "core": "^0.2.0", "needs": { "modules": { "hello": "^0.2.0" } } } }
```

Then, in its code:

```ts
const { hello } = app.modules
hello.greet('Ada') // 'hello, Ada'
```

## API for other modules

```ts
greet(name: string): string
```

Returns the greeting, a comma and a space, and `name`: `greet('Ada')` is `'hello, Ada'` with the default setting. It
does not check or trim `name`, never throws and touches no store. The type is `HelloApi`, added to `ArgusModules`, so
`app.modules.hello` is typed in a module that needs `hello`.

## Events

Not applicable: the module offers nothing to subscribe to.

## Settings

`greeting` is the word `greet()` and `GET /api/hello/` put before a name. Change it to see a module's settings at work,
or to have the greeting in another language:

```json
"modules": { "hello": { "settings": { "greeting": "hi" } } }
```

The settings schema refuses any other key, so a misspelt one fails the module rather than being ignored. A changed
setting takes effect when the server starts again.

## Storage

Not applicable: the module keeps nothing, in a store, in a file or between requests.

## Failure modes

- It needs no store and no other module, so neither can stop it.
- Settings that do not fit the schema fail the module at start. Every path under `/api/hello/` then answers 503 with
  the code `ARGUS_MODULE_FAILED`, and `/core/status` gives the reason, for example
  `invalid settings: "greeting" must be string` or `invalid settings: unknown key "greting"`. A module that needs
  `hello` fails too.
- `GET /api/hello/echo` without a WebSocket upgrade answers 404 with an empty body.
- Any other method or path under `/api/hello/` answers Fastify's 404.
- The echo socket has no limit of its own on message size or count; the WebSocket library's default maximum message
  size (100 MiB) applies. It sends no heartbeat, and a socket error is logged by the websocket plugin, which then cuts
  the socket.

## Security

The module reaches nothing outside the process: no files, no network, no child processes, no store. An authorised
caller can read the greeting and have its own messages sent back to it. The echo socket holds each message in memory
while it is sent back, so many large messages cost the server memory up to the size limit above.

No route is open to AI agents: none has `schema.agent`.

## Not for

Real work. It is an example and a smoke test; a module that needs to greet people in earnest should keep its own code
rather than depend on `hello`, whose behaviour may change as the examples do.
