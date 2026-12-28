import { EOL } from "node:os"
import { Effect } from "effect"
import { Service } from "@opencode/client/effect/service"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServiceConfig } from "../../../services/service-config"

export default Runtime.handler(
  Commands.commands.service.commands.register,
  Effect.fn("cli.service.register")(function* (input) {
    yield* ServiceConfig.registerRemoteDevice(input.code)
    const options = yield* ServiceConfig.options()
    yield* Service.stop(options)
    yield* Service.ensure(options)
    process.stdout.write("Censor Desktop registered for secure remote access" + EOL)
  }),
)
