// The shapes of the core's own answers. Each is one TypeBox definition: Fastify serializes the answer with it, and the
// route handler's return value is checked against it.
import { Type, type Static } from '@fastify/type-provider-typebox'

export const Health = Type.Object({ status: Type.Literal('ok') })

// GET /core/requests: the last requests the server answered, newest first.
export const Requests = Type.Object({
  entries: Type.Array(
    Type.Object({
      at: Type.String(),
      method: Type.String(),
      path: Type.String(),
      module: Type.Union([Type.String(), Type.Null()]),
      status: Type.Integer(),
      ms: Type.Number(),
    }),
  ),
})

const ModuleState = Type.Union([
  Type.Literal('pending'),
  Type.Literal('running'),
  Type.Literal('failed'),
  Type.Literal('disabled'),
])

const ModuleStatus = Type.Object({
  name: Type.String(),
  folder: Type.String(),
  version: Type.String(),
  state: ModuleState,
  needs: Type.Object({ modules: Type.Array(Type.String()), stores: Type.Array(Type.String()) }),
  // Last, as it is sent: the serializer writes the properties every record has first.
  warnings: Type.Optional(Type.Array(Type.String())),
  error: Type.Optional(Type.String()),
})

export const Status = Type.Object({
  version: Type.String(),
  stores: Type.Object({ postgres: Type.Boolean(), redis: Type.Boolean() }),
  modules: Type.Array(ModuleStatus),
})

const Needs = Type.Object({ modules: Type.Array(Type.String()), stores: Type.Array(Type.String()) })

// A route, as the skill answers list it: what it does, and the JSON schemas of what it takes and answers.
const Endpoint = Type.Object({
  method: Type.String(),
  url: Type.String(),
  description: Type.String(),
  websocket: Type.Boolean(),
  schema: Type.Record(Type.String(), Type.Unknown()),
  // Last, as it is sent: the serializer writes the properties every endpoint has first. Absent: no agent may call it.
  agent: Type.Optional(Type.Union([Type.Literal('read'), Type.Literal('write')])),
})

// GET /core/skill/<module>: what a module is for and every endpoint it has. Endpoints are known once the module's
// code ran (endpointsKnown); a disabled module, or one that failed before its code ran, lists none.
export const ModuleSkill = Type.Object({
  name: Type.String(),
  folder: Type.String(),
  version: Type.String(),
  description: Type.String(),
  state: ModuleState,
  // argus.core: the versions of the core the module works with; core: the version of this one.
  argusCore: Type.String(),
  core: Type.String(),
  needs: Needs,
  // Each module it needs, with the versions of it that it works with.
  moduleVersions: Type.Record(Type.String(), Type.String()),
  warnings: Type.Array(Type.String()),
  endpointsKnown: Type.Boolean(),
  endpoints: Type.Array(Endpoint),
  // Last, as they are sent: the serializer writes the properties every answer has first.
  updated: Type.Optional(Type.String()),
  author: Type.Optional(Type.Object({ name: Type.Optional(Type.String()), email: Type.Optional(Type.String()) })),
  repository: Type.Optional(Type.String()),
  // MODULE.md, the long description; absent when the module has none.
  doc: Type.Optional(Type.String()),
  // The JSON schema of the module's settings, when it exports one.
  settings: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  error: Type.Optional(Type.String()),
})

// GET /core/skill: the core's own endpoints, and every module in a line.
export const SkillIndex = Type.Object({
  version: Type.String(),
  description: Type.String(),
  endpoints: Type.Array(Endpoint),
  modules: Type.Array(
    Type.Object({
      name: Type.String(),
      version: Type.String(),
      description: Type.String(),
      state: ModuleState,
      endpoints: Type.Integer(),
    }),
  ),
})

// What argus update did or (dryRun) would do, as `argus update --json` prints it and GET /core/updates relays it.
// `update`: it moves; `current`: nothing newer; `held`: something newer cannot be taken (notes say why); `pinned`: its
// source names one version, or the core follows no branch; `changed`: it has changes of its own; `missing`: its folder
// is gone.
const Outcome = Type.Union([
  Type.Literal('update'),
  Type.Literal('current'),
  Type.Literal('held'),
  Type.Literal('pinned'),
  Type.Literal('changed'),
  Type.Literal('missing'),
])

export const UpdateReport = Type.Object({
  dryRun: Type.Boolean(),
  // Whether anything moves (dryRun) or moved.
  changed: Type.Boolean(),
  // The core's own checkout: its version and commit, and those of the head of the branch it follows. Null when the
  // core is no git checkout, or a single module was asked for.
  core: Type.Union([
    Type.Null(),
    Type.Object({
      now: Type.String(),
      commit: Type.String(),
      latest: Type.String(),
      latestCommit: Type.String(),
      result: Outcome,
      notes: Type.Array(Type.String()),
    }),
  ]),
  // The modules installed with argus install. `to` is the version a module moves to, null when it stays.
  modules: Type.Array(
    Type.Object({
      name: Type.String(),
      now: Type.String(),
      latest: Type.String(),
      to: Type.Union([Type.String(), Type.Null()]),
      result: Outcome,
      notes: Type.Array(Type.String()),
    }),
  ),
})

export type UpdateReportAnswer = Static<typeof UpdateReport>

// The last update this server ran on itself (POST /core/update), kept over the restart that ends it.
export const LastUpdate = Type.Object({
  at: Type.String(),
  ok: Type.Boolean(),
  // Why nothing was updated, when it was not ok.
  error: Type.Union([Type.String(), Type.Null()]),
  // What moved: the core (`core` true, named argus, with its commits) and modules, each from one version to another.
  moved: Type.Array(Type.Object({ core: Type.Boolean(), name: Type.String(), from: Type.String(), to: Type.String() })),
  // Whether the server restarted itself to run what moved.
  restarted: Type.Boolean(),
})

export type LastUpdateAnswer = Static<typeof LastUpdate>

// GET /core/updates: what the last check found, and what the server is doing about it.
export const Updates = Type.Object({
  // When the last check ended; null before the first one has.
  checkedAt: Type.Union([Type.String(), Type.Null()]),
  // A check is running: ask again in a few seconds for what it finds.
  checking: Type.Boolean(),
  // An update is running; the server restarts when it has moved something.
  updating: Type.Boolean(),
  // Whether POST /core/update would move anything.
  available: Type.Boolean(),
  core: UpdateReport.properties.core,
  modules: UpdateReport.properties.modules,
  // Why the last check failed (the repositories were not reached, say); what it found before stays.
  error: Type.Union([Type.String(), Type.Null()]),
  last: Type.Union([LastUpdate, Type.Null()]),
})

export type UpdatesAnswer = Static<typeof Updates>

export const UpdatesQuery = Type.Object({ refresh: Type.Optional(Type.Boolean()) }, { additionalProperties: false })

export const UpdateStarted = Type.Object({ started: Type.Literal(true) })
export const Restarting = Type.Object({ restarting: Type.Literal(true) })

export const ModuleParams = Type.Object(
  { module: Type.String({ minLength: 1, maxLength: 100 }) },
  { additionalProperties: false },
)

export type ModuleSkillAnswer = Static<typeof ModuleSkill>
export type SkillIndexAnswer = Static<typeof SkillIndex>

// The answer of GET /core/status, as a client of the server reads it.
export type StatusAnswer = Static<typeof Status>
