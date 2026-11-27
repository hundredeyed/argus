import { Type, type Static } from '@fastify/type-provider-typebox'
import type { ArgusModule } from 'argus'

export interface HelloApi {
  greet(name: string): string
}

declare module 'argus' {
  interface ArgusModules {
    hello: HelloApi
  }
}

// The module's settings, from the operator's config. The core checks them against this schema before the module runs
// and fills in the defaults; settings that do not fit fail the module at start, with the reason in the status.
export const settings = Type.Object(
  {
    greeting: Type.String({
      minLength: 1,
      maxLength: 100,
      default: 'hello',
      description: 'The word greet() puts before a name.',
      examples: ['hi'],
    }),
  },
  { additionalProperties: false },
)

export type HelloSettings = Static<typeof settings>

// The answer of GET /api/hello/: Fastify serializes it with this schema, and the handler's answer is typed by it.
const Greeting = Type.Object({ message: Type.String() }, { examples: [{ message: 'hello, world' }] })

const hello: ArgusModule<HelloApi, HelloSettings> = async (app, { greeting }) => {
  const greet = (name: string) => `${greeting}, ${name}`

  // GET /api/hello/
  app.get(
    '/',
    { schema: { description: 'Greets the world with the greeting from the settings.', response: { 200: Greeting } } },
    async () => ({ message: greet('world') }),
  )

  // GET /api/hello/echo: a WebSocket that sends every message back, text as text and binary as binary.
  // A socket error needs no listener here: the websocket plugin logs it and cuts the socket.
  app.get(
    '/echo',
    {
      websocket: true,
      schema: {
        description:
          'A WebSocket that sends every message back to the same socket, text as text and binary as binary. Keeps nothing.',
      },
    },
    (socket) => {
      socket.on('message', (data, isBinary) => {
        socket.send(data, { binary: isBinary })
      })
    },
  )

  return { greet }
}

export default hello
