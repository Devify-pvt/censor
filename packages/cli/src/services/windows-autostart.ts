import { execFile } from "node:child_process"
import { homedir } from "node:os"
import path from "node:path"
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises"
import { Effect } from "effect"
import { selfCommand } from "../util/process"
import { ServiceConfig } from "./service-config"

const SCRIPT_NAME = "Censor Remote Agent.vbs"
const LEGACY_TASK_NAME = "Censor Remote Agent"

function startupFile(): string {
  const appData = process.env.APPDATA || path.join(homedir(), "AppData", "Roaming")
  return path.join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", SCRIPT_NAME)
}

function vbsString(value: string): string {
  return '"' + value.replace(/"/g, '""') + '"'
}

function buildScript(): string {
  const command = selfCommand()
  const parts = [...command, "service", "start"].map((part) =>
    /\s/.test(part) ? '"' + part.replace(/"/g, '""') + '"' : part,
  )
  const line = "sh.Run " + vbsString(parts.join(" ")) + ", 0, True"
  return [
    "' Censor Remote Agent - per-user login autostart and recovery watchdog",
    "Set sh = CreateObject(\"WScript.Shell\")",
    "Do While True",
    "  " + line,
    "  WScript.Sleep 30000",
    "Loop",
    "",
  ].join("\r\n")
}

function removeLegacyTask(): Effect.Effect<void> {
  return Effect.gen(function* () {
    const removed = yield* Effect.tryPromise({
      try: () =>
        new Promise<{ code: number; stderr: string }>((resolve) => {
          execFile("schtasks", ["/Delete", "/TN", LEGACY_TASK_NAME, "/F"], { windowsHide: true, timeout: 15_000 }, (error, _stdout, stderr) => {
            const code = typeof (error as any)?.code === "number" ? (error as any).code : error ? 1 : 0
            resolve({ code, stderr: String(stderr ?? "") })
          })
        }),
      catch: () => ({ code: 1, stderr: "" }),
    })
    if (removed.code !== 0 && !/cannot find the task|does not exist|cannot find the file specified/i.test(removed.stderr)) {
      yield* Effect.logWarning("Could not remove legacy Censor scheduled task")
    }
  })
}

// Per-user Startup-folder watchdog (no administrator privileges). Runs the registered
// background service hidden at login and re-ensures it every 30 seconds so an unexpected
// termination recovers without duplicating the service (`serve --service` detects its incumbent).
export const enable = Effect.fn("cli.windows-autostart.enable")(function* () {
  if (process.platform !== "win32") return yield* Effect.fail(new Error("Windows auto-start is only available on Windows"))
  const file = startupFile()
  const script = buildScript()
  yield* Effect.tryPromise({
    try: () => mkdir(path.dirname(file), { recursive: true }).then(() => writeFile(file, script, "utf8")),
    catch: (error) => new Error("Could not install Windows auto-start script: " + String(error)),
  })
  yield* removeLegacyTask()
  return "Windows auto-start enabled (Startup folder: " + SCRIPT_NAME + ")"
})

export const disable = Effect.fn("cli.windows-autostart.disable")(function* () {
  if (process.platform !== "win32") return yield* Effect.fail(new Error("Windows auto-start is only available on Windows"))
  const file = startupFile()
  yield* Effect.tryPromise({
    try: () => unlink(file),
    catch: (error) => {
      if ((error as any)?.code === "ENOENT") return undefined
      throw new Error("Could not remove Windows auto-start script: " + String(error))
    },
  })
  yield* removeLegacyTask()
  return "Windows auto-start disabled"
})

export const status = Effect.fn("cli.windows-autostart.status")(function* () {
  if (process.platform !== "win32") return yield* Effect.fail(new Error("Windows auto-start is only available on Windows"))
  const exists = yield* Effect.promise(() =>
    readFile(startupFile(), "utf8").then((content) => content.includes("service start"), () => false),
  )
  const registered = (yield* ServiceConfig.read()).remoteDevice !== undefined
  return (
    (exists ? "Windows auto-start is enabled" : "Windows auto-start is disabled") +
    "\nDevice registration: " + (registered ? "present" : "none — run `opencode service register <code>` first") +
    (exists ? "\nStartup script: " + startupFile() : "") +
    "\nTroubleshooting: run `opencode service status`, or enable/disable with `opencode service autostart on|off`"
  )
})

export * as WindowsAutostart from "./windows-autostart"