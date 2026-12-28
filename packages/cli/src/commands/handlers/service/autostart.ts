import { EOL } from "node:os"
import { Effect } from "effect"
import { Service } from "@opencode/client/effect/service"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServiceConfig } from "../../../services/service-config"
import { WindowsAutostart } from "../../../services/windows-autostart"

export default Runtime.handler(
  Commands.commands.service.commands.autostart,
  Effect.fn("cli.service.autostart")(function* (input) {
    const mode = input.mode.trim().toLowerCase()
    if (mode === "on" || mode === "enable") {
      const message = yield* WindowsAutostart.enable()
      const options = yield* ServiceConfig.options()
      yield* Service.ensure(options)
      process.stdout.write(message + EOL)
    } else if (mode === "off" || mode === "disable") {
      process.stdout.write((yield* WindowsAutostart.disable()) + EOL)
    } else if (mode === "status") {
      process.stdout.write((yield* WindowsAutostart.status()) + EOL)
    } else {
      return yield* Effect.fail(new Error("Usage: opencode service autostart <on|off|status>"))
    }
  }),
)