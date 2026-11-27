import { Ajv } from 'ajv'

// The validator Fastify uses for requests, here for the core's own input: the config file and a module's manifest.
// Defaults named in a schema are filled into the value.
const ajv = new Ajv({ useDefaults: true })

// What is wrong with a value, in words that name the place: 'unknown key "listen.prot"', '"listen.port" must be
// <= 65535'. `name` stands for the value itself and starts every place.
export type Problem = string

const dotted = (...parts: string[]): string => parts.filter((part) => part !== '').join('.')

// A check of values against a schema: null when the value fits (and has its defaults), else the first problem.
export function validator(schema: object, name = ''): (value: unknown) => Problem | null {
  const validate = ajv.compile(schema)
  return (value) => {
    if (validate(value)) return null
    const [error] = validate.errors ?? []
    if (error === undefined) return `${name} is not valid`
    const at = dotted(name, ...error.instancePath.split('/').slice(1))
    if (error.keyword === 'additionalProperties') {
      return `unknown key "${dotted(at, String(error.params.additionalProperty))}"`
    }
    return `${at === '' ? 'the value' : `"${at}"`} ${error.message ?? 'is not valid'}`
  }
}
