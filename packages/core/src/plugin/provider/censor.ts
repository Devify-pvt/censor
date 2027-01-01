import { define } from "@opencode/plugin/effect/plugin"
import { Form } from "@opencode/schema/form"
import { Effect, Option, Result, Schema, Stream } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { App } from "../../app.js"
import { Config } from "../../config.js"
import { Integration } from "../../integration.js"
import { IntegrationConnection } from "../../integration/connection.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { SharedCache } from "../../shared-cache.js"
import type { PluginInternal } from "../internal.js"
import { configuredAPIKey, foldProvider } from "./configured.js"
import { fingerprint, gatewayURL } from "./gateway.js"
import { ProviderRefresh } from "./refresh.js"

const providerID = Provider.ID.make("censor")
const integrationID = Integration.ID.make("censor")
const providerName = "Censor"
const modelPackage = "@opencode/ai/providers/openai-compatible"
const defaultBaseURL = "https://censor-ai.web.app/console"
const keyEnv = ["CENSOR_API_KEY"]
const baseURLEnv = ["CENSOR_BASE_URL"]
// Only keys created by the Censor console project (/api/keys: sk-{machineId16}-{keyId6}-{crc8},
// plus its legacy sk-{random8}) are valid here. Other providers' keys are never accepted.
const consoleKey = /^sk-(?:[0-9a-f]{16}-[0-9a-f]{6}-[0-9a-f]{8}|[A-Za-z0-9]{8})$/
const versionPath = "/v1"
const autoModelID = Model.ID.make("auto")

class Rejected extends Schema.TaggedError<Rejected>()("Censor.Rejected", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

const baseURLField = Form.StringField.make({
  type: "string",
  key: "baseURL",
  title: "Censor console URL",
  placeholder: `${defaultBaseURL}/v1`,
  pattern: "^https?://\\S+$",
})

export const CensorPlugin = define({
  id: "opencode.provider.censor",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Effect.serviceOption(Config.Service)
    const cache = yield* SharedCache.Service
    const http = yield* HttpClient.HttpClient
    const readConfigured = Effect.fnUntraced(function* () {
      return foldProvider(Option.isSome(config) ? yield* config.value.entries() : [], providerID)
    })
    const configured = yield* readConfigured()
    const envBaseURL = baseURLEnv.map((name) => process.env[name]).find(Boolean)

    yield* ctx.integration.transform((editor) => {
      editor.update(integrationID, (integration) => {
        integration.name = providerName
      })
      editor.method.update({
        integrationID,
        method: {
          type: "key",
          label: "Censor console API key",
          form:
            gatewayURL(configured.settings?.baseURL ?? envBaseURL, versionPath) === undefined
              ? Form.Fields.make([baseURLField])
              : undefined,
        },
      })
      editor.method.update({ integrationID, method: { type: "env", names: keyEnv } })
    })

    const state = yield* ProviderRefresh.start({
      integrationID,
      initial: undefined as { readonly baseURL: string } | undefined,
      active: ctx.integration.connection.active(integrationID),
      reload: ctx.provider.reload(),
      load: Effect.fn("CensorPlugin.load")(function* (_, options) {
        const connection = yield* ctx.integration.connection.active(integrationID)
        const credential = connection
          ? yield* ctx.integration.connection.resolve(connection).pipe(Effect.orElseSucceed(() => undefined))
          : undefined
        const envKey = keyEnv.map((name) => process.env[name]).find(Boolean)
        const apiKey =
          credential?.type === "key"
            ? credential.key
            : (envKey ?? configuredAPIKey(configured.settings))
        if (!apiKey) return { connection, value: undefined, poll: false }
        if (!consoleKey.test(apiKey)) {
          if (connection) {
            yield* ctx.integration.connection.status({
              integrationID,
              connection,
              status: { status: "needs_auth", message: "Use an API key created in the Censor console." },
            })
          }
          return { connection, value: undefined, poll: false }
        }
        const root =
          gatewayURL(configured.settings?.baseURL ?? credential?.metadata?.baseURL ?? envBaseURL, versionPath) ??
          defaultBaseURL
        const cacheKey = `censor:${IntegrationConnection.key(connection) ?? "settings"}:${fingerprint(apiKey)}:${root}`
        const checked = yield* cache
          .get({
            key: cacheKey,
            ...options,
            load: verifyKey(http, root, apiKey, ctx.app),
            keep: (error) => !(error instanceof Rejected),
          })
          .pipe(Effect.result)
        const refused = Result.isFailure(checked) && checked.failure instanceof Rejected ? checked.failure : undefined
        if (connection && (Result.isSuccess(checked) || refused)) {
          yield* ctx.integration.connection.status({
            integrationID,
            connection,
            status: refused ? { status: "needs_auth", message: refused.message } : undefined,
          })
        }
        if (Result.isFailure(checked)) return { connection, value: undefined, poll: true }
        return { connection, value: { baseURL: `${root}/v1` }, poll: true }
      }),
    })

    const inputs = Effect.fnUntraced(function* () {
      const connection = yield* ctx.integration.connection.active(integrationID)
      return [
        gatewayURL(configured.settings?.baseURL, versionPath),
        IntegrationConnection.key(connection),
        fingerprint(configuredAPIKey(configured.settings)),
      ].join(":")
    })
    const watched = { inputs: yield* inputs() }
    yield* ctx.event.subscribe({ types: ["config.updated", "provider.updated", "integration.updated"] }).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          Object.assign(configured, yield* readConfigured())
          const next = yield* inputs()
          if (next === watched.inputs) return
          watched.inputs = next
          yield* ctx.integration.reload()
          yield* state.refresh
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    yield* ctx.provider.transform((editor) => {
      const current = state.current
      if (!current) return
      editor.update(providerID, (provider) => {
        provider.name = providerName
        provider.integrationID = integrationID
        provider.package = modelPackage
        provider.activation = "enabled"
        provider.settings = { ...provider.settings, baseURL: current.baseURL, provider: providerID }
      })
      editor.models.update(providerID, autoModelID, (model) => {
        model.modelID = autoModelID
        model.name = "Auto"
        model.capabilities = { tools: true, input: ["text", "image"], output: ["text"] }
        model.limit = { context: 200_000, output: 16_384 }
      })
    })

  }),
} satisfies PluginInternal.InternalPlugin)

function verifyKey(http: HttpClient.HttpClient, root: string, apiKey: string, app: App.Info) {
  return http
    .execute(
      HttpClientRequest.get(`${root}/v1/models`).pipe(
        HttpClientRequest.acceptJson,
        HttpClientRequest.bearerToken(apiKey),
        HttpClientRequest.setHeader("User-Agent", App.useragent(app)),
      ),
    )
    .pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* (response) {
          if (response.status === 401 || response.status === 403) {
            return yield* new Rejected({ reason: "Invalid or revoked Censor console API key." })
          }
          return true
        }),
      ),
      Effect.timeout("10 seconds"),
    )
}
