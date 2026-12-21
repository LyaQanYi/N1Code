// @effect-diagnostics nodeBuiltinImport:off
// Windows cleanup must outlive this executable to delete its directory; scoped ChildProcess kills children on exit.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { CLI_COMMAND_NAME, CLI_NPM_PACKAGE_NAME } from "@n1code/shared/cliRelease";
import * as HostProcess from "@n1code/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag, Prompt } from "effect/cli";

import * as BootService from "../cloud/bootService.ts";
import {
  findOwnedLauncher,
  findRecordedLaunchers,
  ownsLauncher,
  pinnedRuntimeVersionsDir,
  resolveLauncherPath,
} from "../cloud/pinnedRuntimeLaunchers.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as CliService from "./service.ts";
import { awaitDetachedSpawn } from "../process/windowsVerbatimSpawn.ts";
import { windowsSystem32Path } from "@n1code/shared/windowsSystem";

export { findOwnedLauncher, findRecordedLaunchers };

export class CliUninstallError extends Schema.TaggedError<CliUninstallError>()(
  "CliUninstallError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface UninstallPlan {
  readonly service: boolean;
  readonly otherHomeService: string | undefined;
  /** The unit of an installed service whose N1 home could not be read. */
  readonly unknownHomeService: string | undefined;
  readonly versionsDir: string;
  readonly launchers: ReadonlyArray<string>;
  readonly runtimeDir: string | undefined;
  readonly userdataDir: string;
}

// cmd.exe needs verbatim quoting and literal paths, with delayed expansion disabled. The shell
// starts in System32 and runs ping from there, whatever directory `n1 uninstall` was run in.
// Detached, it has no console, so ping would open a window of its own without headless conhost.
export function spawnWindowsRemoval(environment: NodeJS.ProcessEnv, dir: string) {
  const ping = windowsSystem32Path(environment, "ping.exe");
  const conhost = windowsSystem32Path(environment, "conhost.exe");
  return NodeChildProcess.spawn(
    environment["ComSpec"] ?? environment["COMSPEC"] ?? windowsSystem32Path(environment, "cmd.exe"),
    [
      "/d",
      "/v:off",
      "/s",
      "/c",
      '"start "" /wait "%T3_UNINSTALL_CONHOST%" --headless "%T3_UNINSTALL_PING%" -n 3 127.0.0.1 >nul & rmdir /s /q "%T3_UNINSTALL_RUNTIME%""',
    ],
    {
      cwd: NodePath.win32.dirname(ping),
      env: {
        ...process.env,
        T3_UNINSTALL_CONHOST: conhost,
        T3_UNINSTALL_PING: ping,
        T3_UNINSTALL_RUNTIME: dir,
      },
      windowsVerbatimArguments: true,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
}

const planUninstall = Effect.fn("cli.uninstall.plan")(function* (input: {
  readonly baseDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const service = yield* BootService.BootService;
  const status = yield* service.status;
  const installedBaseDir =
    status.supported && status.installed ? status.installedBaseDir : undefined;
  const servesThisHome = installedBaseDir !== undefined && status.otherBaseDir === undefined;
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const runtimeDir = path.dirname(versionsDir);
  const launchedAs = (yield* HostProcess.IsExecutable) ? yield* resolveLauncherPath : undefined;
  const launchedFrom = yield* findOwnedLauncher({ launchedAs, versionsDir });
  const plan: UninstallPlan = {
    service: servesThisHome,
    otherHomeService: servesThisHome ? undefined : installedBaseDir,
    unknownHomeService:
      status.supported && status.installed && installedBaseDir === undefined
        ? status.unitPath
        : undefined,
    versionsDir,
    launchers: [
      ...new Set([
        ...(launchedFrom === undefined ? [] : [launchedFrom]),
        ...(yield* findRecordedLaunchers(versionsDir)),
      ]),
    ],
    runtimeDir: (yield* fs.exists(runtimeDir).pipe(Effect.orElseSucceed(() => false)))
      ? runtimeDir
      : undefined,
    userdataDir: path.join(input.baseDir, "userdata"),
  };
  return plan;
});

export const uninstallCommand = Command.make("uninstall", {
  ...projectLocationFlags,
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Remove everything without asking. Required from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    `Remove ${CLI_COMMAND_NAME} from this machine: the background service, the launcher, and every downloaded version. Your projects and threads are kept.`,
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      return yield* runUninstall({ baseDir: config.baseDir, assumeYes: flags.yes }).pipe(
        Effect.provide(CliService.layer(config)),
      );
    }),
  ),
);

const logLeftService = (plan: UninstallPlan) =>
  plan.unknownHomeService !== undefined
    ? Console.log(
        `A N1 Code service definition was found, but its N1 home could not be determined, so it was not removed. Check ${plan.unknownHomeService}.`,
      )
    : plan.otherHomeService === undefined
      ? Effect.void
      : Console.log(
          `The N1 Code service serves ${plan.otherHomeService}, so it was not removed. Pass \`${BootService.formatBootServiceBaseDirOption(plan.otherHomeService)}\` to remove it.`,
        );

const runUninstall = Effect.fn("cli.uninstall.run")(function* (input: {
  readonly baseDir: string;
  readonly assumeYes: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const service = yield* BootService.BootService;
  const plan = yield* planUninstall({ baseDir: input.baseDir });

  if (!plan.service && plan.launchers.length === 0 && plan.runtimeDir === undefined) {
    yield* Console.log(
      `Nothing to remove: ${CLI_COMMAND_NAME} is not installed for ${input.baseDir}.`,
    );
    if (!(yield* HostProcess.IsExecutable)) {
      yield* Console.log(
        `  This ${CLI_COMMAND_NAME} runs from a Node script, so it was installed by npm or built from source. Remove it the same way (\`npm uninstall -g ${CLI_NPM_PACKAGE_NAME}\`, or delete the checkout).`,
      );
    }
    yield* logLeftService(plan);
    return;
  }

  yield* Console.log("This will remove:");
  if (plan.service) yield* Console.log("  the background service (stopping it first)");
  for (const launcher of plan.launchers) yield* Console.log(`  the launcher at ${launcher}`);
  if (plan.runtimeDir !== undefined) {
    yield* Console.log(`  every downloaded version under ${plan.runtimeDir}`);
  }
  yield* Console.log(
    `Your projects, threads, and settings under ${plan.userdataDir} are kept. Delete that directory yourself if you want them gone too.`,
  );

  if (!input.assumeYes) {
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      return yield* new CliUninstallError({
        reason:
          "Not a terminal, so nothing was removed. Rerun with --yes to confirm from a script.",
      });
    }
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({ message: `Remove ${CLI_COMMAND_NAME} from this machine?`, initial: false }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) {
      yield* Console.log("Left as is.");
      return;
    }
  }

  // The prompt can wait a long time; keep a service or launcher that changed hands meanwhile.
  if (plan.service && (yield* service.status).otherBaseDir !== undefined) {
    yield* Console.log("Left the background service: it now serves another N1 home.");
  } else if (plan.service) {
    yield* service.uninstall;
    yield* Console.log("Removed the background service.");
  }
  for (const launcher of plan.launchers) {
    if (!(yield* ownsLauncher(launcher, plan.versionsDir))) {
      yield* Console.log(`Left ${launcher}: it no longer runs this ${CLI_COMMAND_NAME}.`);
      continue;
    }
    yield* fs
      .remove(launcher, { force: true })
      .pipe(
        Effect.mapError(
          () => new CliUninstallError({ reason: `Could not remove the launcher at ${launcher}.` }),
        ),
      );
    yield* Console.log(`Removed ${launcher}.`);
  }
  if (plan.runtimeDir !== undefined) {
    // Windows refuses to unlink this running executable; a detached shell removes it after exit.
    if (platform === "win32") {
      const runtimeDir = plan.runtimeDir;
      const notScheduled = () =>
        new CliUninstallError({
          reason: `Could not schedule removal of ${runtimeDir}. Delete it yourself once this window is closed.`,
        });
      yield* awaitDetachedSpawn(() => spawnWindowsRemoval(environment, runtimeDir)).pipe(
        Effect.mapError(notScheduled),
      );
      yield* Console.log(`${runtimeDir} will be removed once ${CLI_COMMAND_NAME} exits.`);
    } else {
      yield* fs
        .remove(plan.runtimeDir, { recursive: true, force: true })
        .pipe(
          Effect.mapError(
            () => new CliUninstallError({ reason: `Could not remove ${plan.runtimeDir}.` }),
          ),
        );
      yield* Console.log(`Removed ${plan.runtimeDir}.`);
    }
  }
  yield* Console.log("");
  yield* Console.log(`${CLI_COMMAND_NAME} is uninstalled. Thanks for trying N1 Code.`);
  yield* logLeftService(plan);
});
