import { logger } from "@coder/logger"
import { promises as fs } from "fs"
import { optionDescriptions, parse, readConfigFile, setDefaults, shouldOpenInExistingInstance } from "./cli"
import { getVersionString, getVersionJsonString } from "./constants"
import {
  openInExistingInstance,
  queueOpenInExistingInstance,
  runCodeServer,
  runCodeCli,
  shouldSpawnCliProcess,
} from "./main"
import { paths, takeSwitch } from "./util"
import { isChild, wrapper } from "./wrapper"

async function entry(): Promise<void> {
  // There's no need to check flags like --help or to spawn in an existing
  // instance for the child process because these would have already happened in
  // the parent and the child wouldn't have been spawned. We also get the
  // arguments from the parent so we don't have to parse twice and to account
  // for environment manipulation (like how PASSWORD gets removed to avoid
  // leaking to child processes).
  if (isChild(wrapper)) {
    const args = await wrapper.handshake()
    wrapper.preventExit()
    const server = await runCodeServer(args)
    wrapper.onDispose(() => server.dispose())
    return
  }

  const cliArgs = parse(process.argv.slice(2))
  const configArgs = await readConfigFile(cliArgs.config)
  const args = await setDefaults(cliArgs, configArgs)

  if (args.help) {
    console.log("code-server", getVersionString())
    console.log("")
    console.log(`Usage: code-server [options] [path]`)
    console.log(`    - Opening a directory: code-server ./path/to/your/project`)
    console.log(`    - Opening a saved workspace: code-server ./path/to/your/project.code-workspace`)
    console.log("")
    console.log("Options")
    optionDescriptions().forEach((description) => {
      console.log("", description)
    })
    return
  }

  if (args.version) {
    if (args.json) {
      console.log(getVersionJsonString())
    } else {
      console.log(getVersionString())
    }
    return
  }

  if (shouldSpawnCliProcess(args)) {
    logger.debug("Found VS Code arguments; spawning VS Code CLI")
    return runCodeCli(args)
  }

  if (cliArgs["queue-open"]) {
    logger.debug("Queueing an open for the matching existing instance")
    return queueOpenInExistingInstance(
      args,
      args["session-socket"],
      cliArgs["open-request-key"] || "code-server-cli-open",
      cliArgs["open-workspace-folder"],
    )
  }

  const socketPath = await shouldOpenInExistingInstance(cliArgs, args["session-socket"])
  if (socketPath) {
    logger.debug("Trying to open in existing instance")
    return openInExistingInstance(args, socketPath)
  }

  if (takeSwitch("GHOSTEX_CODE_SERVER_NO_WRAPPER")) {
    // When launched via `node --eval "require(process.argv[1])"`, Node leaks
    // `globalThis.__filename = "[eval]"` into ESM modules (which otherwise
    // expect `typeof __filename === "undefined"` and fall back to
    // `import.meta.url`) and leaves `--eval ...` in `process.execArgv`, which
    // `child_process.fork()` inherits into VS Code's Extension Host and utility
    // workers. Setting `CODE_SERVER_PARENT_PID` here (after `wrapper` has
    // already initialized) also keeps VS Code's `server-main.js` patch from
    // launching a second standalone server on import.
    const globalObj = globalThis as { __filename?: unknown; __dirname?: unknown }
    if (globalObj.__filename === "[eval]") {
      delete globalObj.__filename
      delete globalObj.__dirname
    }
    if (process.execArgv.some((arg) => arg === "-e" || arg === "--eval" || arg.startsWith("--eval="))) {
      process.execArgv = []
    }
    process.env.CODE_SERVER_PARENT_PID = process.pid.toString()
    process.env.NODE_EXEC_PATH = process.execPath
    wrapper.preventExit()
    // The wrapper's log files made this folder; the heartbeat file goes there too.
    await fs.mkdir(paths.data, { recursive: true })
    const server = await runCodeServer(args)
    wrapper.onDispose(() => server.dispose())
    return
  }

  return wrapper.start(args)
}

entry().catch((error) => {
  logger.error(error.message)
  wrapper.exit(error)
})
