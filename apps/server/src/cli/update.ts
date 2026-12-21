import * as HostProcess from "@n1code/shared/HostProcess";
import { writeFileStringAtomically } from "@n1code/shared/atomicWrite";
import {
  CLI_COMMAND_NAME,
  CLI_NPM_PACKAGE_NAME,
  CLI_RELEASE_BASE_URL_ENV,
  CLI_RELEASE_CHANNELS,
  cliReleaseChannelForVersion,
  cliReleaseIndexPageUrl,
  cliReleaseTagUrl,
  newestCliRelease,
  releaseAssetUrl,
  updateFeedFileName,
  type CliReleaseChannel,
  type SelectedCliRelease,
} from "@n1code/shared/cliRelease";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag, Prompt } from "effect/cli";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import {
  ensurePinnedRuntimeInstalled,
  isUnpublishedRelease,
  PinnedRuntimeInstallError,
  PinnedRuntimePreflightBlockedError,
  prunePinnedRuntimes,
} from "../cloud/pinnedRuntime.ts";
import {
  repointOwnedLaunchers,
  resolveLauncherPath,
  resolvePinnedRuntimePaths,
} from "../cloud/pinnedRuntimeLaunchers.ts";
import {
  compareExactServiceVersions,
  decodeServiceUnit,
  isExactServiceVersion,
  SERVICE_LAUNCHER_PROTOCOL,
} from "../cloud/serviceProtocol.ts";
import {
  runStagedServicePreflight,
  STAGED_SERVICE_PREFLIGHT_STEP,
} from "../cloud/servicePreflight.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { hostShellWord } from "./invocation.ts";
import { createUpdateProgress } from "./updateProgress.ts";
import * as CliService from "./service.ts";

export class CliUpdateError extends Schema.TaggedError<CliUpdateError>()("CliUpdateError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

const ReleaseEntry = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.optional(Schema.Boolean),
  prerelease: Schema.optional(Schema.Boolean),
});
const ReleaseIndex = Schema.Array(ReleaseEntry);
const decodeReleaseEntry = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseEntry));
const decodeReleaseIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIndex));

const RELEASE_INDEX_TIMEOUT = Duration.seconds(30);
const RELEASE_INDEX_MAX_PAGES = 10;
const RELEASE_CHANNEL_FILE = ".release-channel";

const isPinnedRuntimeInstallError = Schema.is(PinnedRuntimeInstallError);

const resolveGithubToken = (
  explicitToken: string | undefined,
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined =>
  explicitToken?.trim() ||
  environment.GH_TOKEN?.trim() ||
  environment.GITHUB_TOKEN?.trim() ||
  undefined;

const buildAuthenticatedUpdateCommand = (input: {
  readonly requestedVersion?: string | undefined;
  readonly channel?: CliReleaseChannel | undefined;
  readonly allowDowngrade?: boolean;
  readonly assumeYes?: boolean;
}): string => {
  const parts = [CLI_COMMAND_NAME, "update"];
  if (input.requestedVersion !== undefined) {
    parts.push(input.requestedVersion);
  } else if (input.channel !== undefined) {
    parts.push("--channel", input.channel);
  }
  if (input.allowDowngrade) parts.push("--allow-downgrade");
  if (input.assumeYes) parts.push("--yes");
  parts.push("--github-token", "$(gh auth token)");
  return parts.join(" ");
};

export const resolveNewestRelease = Effect.fn("cli.update.resolve_newest")(function* (
  channel: CliReleaseChannel,
  explicitGithubToken?: string | undefined,
  retryCommand?: string | undefined,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const githubToken = resolveGithubToken(explicitGithubToken, environment);
  for (let page = 1; page <= RELEASE_INDEX_MAX_PAGES; page += 1) {
    const request = HttpClientRequest.get(cliReleaseIndexPageUrl(page)).pipe(
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
    );
    const authenticatedRequest =
      githubToken === undefined
        ? request
        : HttpClientRequest.setHeader(request, "Authorization", `Bearer ${githubToken}`);
    const body = yield* httpClient.execute(authenticatedRequest).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.mapError((error) => {
        const status =
          HttpClientError.isHttpClientError(error) && error.reason._tag === "StatusCodeError"
            ? error.reason.response.status
            : undefined;
        if (githubToken !== undefined && (status === 401 || status === 403)) {
          return new CliUpdateError({
            reason: `GitHub rejected the provided token while listing ${CLI_COMMAND_NAME} releases. Check \`--github-token\` (or GH_TOKEN / GITHUB_TOKEN).`,
            cause: error,
          });
        }
        return new CliUpdateError({
          reason: `Could not list ${CLI_COMMAND_NAME} releases.`,
          cause: error,
        });
      }),
      Effect.timeoutOrElse({
        duration: RELEASE_INDEX_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new CliUpdateError({ reason: `Timed out listing ${CLI_COMMAND_NAME} releases.` }),
          ),
      }),
    );
    const releases = yield* decodeReleaseIndex(body).pipe(
      Effect.mapError(
        () =>
          new CliUpdateError({
            reason: `The ${CLI_COMMAND_NAME} release index had an unexpected shape.`,
          }),
      ),
    );
    const release = newestCliRelease(
      channel === "stable" ? releases.filter((entry) => entry.prerelease === false) : releases,
      channel,
      {
        includeDrafts: channel === "preview" && githubToken !== undefined,
      },
    );
    if (release !== undefined) return release;
    if (releases.length === 0) break;
  }
  if (channel === "preview") {
    const command = retryCommand ?? buildAuthenticatedUpdateCommand({ channel: "preview" });
    return yield* new CliUpdateError({
      reason:
        githubToken === undefined
          ? `No published preview release was found. If it's behind auth, run \`${command}\`.`
          : "No preview release was found. Make sure your GitHub token has access to LyaQanYi/N1Code.",
    });
  }
  return yield* new CliUpdateError({ reason: `No published ${channel} release was found.` });
});

const resolveExplicitRelease = Effect.fn("cli.update.resolve_explicit")(function* (input: {
  readonly version: string;
  readonly cachedRuntimeDir: string | undefined;
  readonly requireLiveChannel: boolean;
  readonly mirror: ReturnType<typeof managedUpdateMirror>;
  readonly releaseBaseUrl: string | undefined;
  readonly githubToken: string | undefined;
}) {
  const { version } = input;
  const inferredChannel = cliReleaseChannelForVersion(version);
  if (inferredChannel !== "stable") {
    return { version, channel: inferredChannel };
  }
  const unverified = { version, channel: "unverified" } as const;
  // A policy mirror replaces GitHub. Its stable feed only vouches for the exact build it names.
  if (input.mirror !== undefined) {
    const stable = yield* resolveMirrorVersion(input.mirror, "stable").pipe(Effect.option);
    return Option.contains(stable, version) ? { version, channel: "stable" as const } : unverified;
  }
  // The install sentinel predates channel tracking. Only reuse a recorded channel for offline
  // switches when a stable-only policy does not require independent verification.
  if (input.cachedRuntimeDir !== undefined && !input.requireLiveChannel) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const recorded = yield* fs
      .readFileString(path.join(input.cachedRuntimeDir, RELEASE_CHANNEL_FILE))
      .pipe(
        Effect.map((value) => value.trim()),
        Effect.orElseSucceed(() => undefined),
      );
    if (recorded === `${version} stable`) return { version, channel: "stable" as const };
    if (recorded === `${version} preview`) return { version, channel: "preview" as const };
  }
  // An environment override changes the archive host, not the release metadata authority.
  const httpClient = yield* HttpClient.HttpClient;
  const withAuth = (request: HttpClientRequest.HttpClientRequest) =>
    input.githubToken === undefined
      ? request
      : HttpClientRequest.setHeader(request, "Authorization", `Bearer ${input.githubToken}`);
  const tagRequest = withAuth(
    HttpClientRequest.get(cliReleaseTagUrl(version)).pipe(
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
    ),
  );
  const tagResult = yield* httpClient.execute(tagRequest).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.flatMap(decodeReleaseEntry),
    Effect.timeout(RELEASE_INDEX_TIMEOUT),
    Effect.match({
      onSuccess: (entry) => ({ entry, notFound: false }),
      onFailure: (error) => ({
        entry: undefined,
        notFound:
          HttpClientError.isHttpClientError(error) &&
          error.reason._tag === "StatusCodeError" &&
          error.reason.response.status === 404,
      }),
    }),
  );
  const expectedTag = `v${version}`;
  let entry = tagResult.entry;
  // GitHub's /releases/tags/:tag hides drafts; authenticated requests can read them via /releases.
  if (tagResult.notFound && input.githubToken !== undefined) {
    for (let page = 1; page <= RELEASE_INDEX_MAX_PAGES; page += 1) {
      const pageRequest = withAuth(
        HttpClientRequest.get(cliReleaseIndexPageUrl(page)).pipe(
          HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
        ),
      );
      const releases = yield* httpClient.execute(pageRequest).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.text),
        Effect.flatMap(decodeReleaseIndex),
        Effect.timeoutOption(RELEASE_INDEX_TIMEOUT),
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      if (releases === undefined || releases.length === 0) break;
      entry = releases.find((release) => release.tag_name === expectedTag);
      if (entry !== undefined) break;
    }
  }
  if (entry?.tag_name === expectedTag) {
    if (entry.draft) return { version, channel: "preview" as const };
    if (entry.prerelease !== undefined) {
      return { version, channel: cliReleaseChannelForVersion(version, entry) };
    }
  }
  if (input.cachedRuntimeDir !== undefined || input.releaseBaseUrl !== undefined) return unverified;
  return yield* new CliUpdateError({
    reason: `Could not confirm whether ${CLI_COMMAND_NAME}@${version} is a stable or preview release. Retry later, or pass \`--github-token\` (or set GH_TOKEN / GITHUB_TOKEN) if GitHub is rate-limiting requests.`,
  });
});

/** The version an update mirror's feed file for this platform offers on `channel`. */
export const resolveMirrorVersion = Effect.fn("cli.update.resolve_mirror")(function* (
  mirror: { readonly organization: string; readonly feedUrl: string },
  channel: CliReleaseChannel,
) {
  if (channel === "preview") {
    return yield* new CliUpdateError({
      reason: `${mirror.organization}'s update mirror has no preview builds.`,
    });
  }
  const httpClient = yield* HttpClient.HttpClient;
  const fileName = updateFeedFileName(
    channel === "nightly" ? "nightly" : "latest",
    yield* HostProcess.Platform,
    yield* HostProcess.Architecture,
  );
  const url = releaseAssetUrl(mirror.feedUrl, fileName);
  // Not the URL, whose query can hold the mirror's access token.
  const unreadable = new CliUpdateError({
    reason: `Could not read ${fileName} from ${mirror.organization}'s update mirror.`,
  });
  const body = yield* httpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.mapError(() => unreadable),
    Effect.timeoutOrElse({
      duration: RELEASE_INDEX_TIMEOUT,
      orElse: () => Effect.fail(unreadable),
    }),
  );
  const version = /^version:\s*["']?([^"'\s]+)/m.exec(body)?.[1];
  if (
    version === undefined ||
    !isExactServiceVersion(version) ||
    cliReleaseChannelForVersion(version) !== channel
  ) {
    return yield* unreadable;
  }
  return version;
});

/**
 * Repoints ALL managed launchers belonging to this home's `runtime/versions` tree to
 * `targetEntryPath`, leaving upstream `t3`, plain copies, edited wrappers, and other homes alone.
 * Returns the primary repointed launcher (if any) for display.
 */
export const repointLauncher = Effect.fn("cli.update.repoint_launcher")(function* (input: {
  readonly launchedAs: string | undefined;
  readonly baseDir: string;
  readonly targetEntryPath: string;
}) {
  const repointed = yield* repointOwnedLaunchers({
    baseDir: input.baseDir,
    targetEntryPath: input.targetEntryPath,
    launchedAs: input.launchedAs,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new CliUpdateError({
          reason: `Could not repoint the ${CLI_COMMAND_NAME} launcher.`,
          cause,
        }),
    ),
  );
  return repointed[0] === undefined ? Option.none<string>() : Option.some(repointed[0]);
});

const updateFlags = {
  ...projectLocationFlags,
  channel: Flag.Literals("channel", CLI_RELEASE_CHANNELS).pipe(
    Flag.withDescription(
      `Release channel to follow. Defaults to the channel this ${CLI_COMMAND_NAME} was published on.`,
    ),
    Flag.optional,
  ),
  allowDowngrade: Flag.Boolean("allow-downgrade").pipe(
    Flag.withDescription("Allow moving to an older version than the one running."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Restart the background service without asking. Required to restart it from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
  githubToken: Flag.String("github-token").pipe(
    Flag.withDescription(
      "GitHub token for listing and downloading unlisted preview releases. Defaults to GH_TOKEN or GITHUB_TOKEN.",
    ),
    Flag.optional,
  ),
};

const versionArgument = Argument.String("version").pipe(
  Argument.withDescription(
    "Exact version to install. Defaults to the newest release on the channel.",
  ),
  Argument.optional,
);

export const updateCommand = Command.make("update", {
  ...updateFlags,
  version: versionArgument,
}).pipe(
  Command.withDescription(
    `Download a newer ${CLI_COMMAND_NAME} and switch this machine to it, including the background service when one is installed.`,
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      return yield* runUpdate({
        baseDir: config.baseDir,
        logsDir: config.logsDir,
        databasePath: config.dbPath,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
        channel: Option.getOrUndefined(flags.channel),
        requestedVersion: Option.getOrUndefined(flags.version),
        allowDowngrade: flags.allowDowngrade,
        assumeYes: flags.yes,
        githubToken: Option.getOrUndefined(flags.githubToken),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            CliService.layer(config),
            ProcessRunner.layer,
            FetchHttpClient.layer,
            ManagedPolicy.layer,
          ),
        ),
      );
    }),
  ),
);

const findForegroundServer = Effect.fn("cli.update.find_foreground_server")(function* (input: {
  readonly serverRuntimeStatePath: string;
  readonly serviceInstalled: boolean;
}) {
  const state = yield* readPersistedServerRuntimeState(input.serverRuntimeStatePath);
  if (Option.isNone(state) || state.value.serviceManaged || !isProcessAlive(state.value.pid)) {
    return undefined;
  }
  if (input.serviceInstalled && (yield* belongsToBootService(state.value.pid))) return undefined;
  return state.value;
});

const belongsToBootService = Effect.fn("cli.update.belongs_to_boot_service")(function* (
  pid: number,
) {
  const platform = yield* HostProcess.Platform;
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  if (platform === "linux") {
    const cgroup = yield* fs.readFileString(`/proc/${pid}/cgroup`).pipe(Effect.option);
    return (
      Option.isSome(cgroup) &&
      (cgroup.value.includes(`/${BootService.BOOT_SERVICE_UNIT_FILE}`) ||
        cgroup.value.includes(`/${BootService.LEGACY_BOOT_SERVICE_UNIT_FILE}`))
    );
  }
  if (platform === "darwin") {
    const parent = yield* runner
      .run({
        command: "ps",
        args: ["-o", "ppid=", "-p", String(pid)],
        timeout: Duration.seconds(5),
      })
      .pipe(Effect.option);
    const ppid = Option.isSome(parent) && parent.value.code === 0 ? parent.value.stdout.trim() : "";
    if (!/^\d+$/.test(ppid)) return false;
    const command = yield* runner
      .run({ command: "ps", args: ["-o", "command=", "-p", ppid], timeout: Duration.seconds(5) })
      .pipe(
        Effect.map((result) => (result.code === 0 ? result.stdout : "")),
        Effect.orElseSucceed(() => ""),
      );
    return /__service-launcher/.test(command);
  }
  return false;
});

export const runUpdate = Effect.fn("cli.update.run")(function* (input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly databasePath: string;
  readonly serverRuntimeStatePath: string;
  readonly channel: CliReleaseChannel | undefined;
  readonly requestedVersion: string | undefined;
  readonly allowDowngrade: boolean;
  readonly assumeYes: boolean;
  readonly githubToken?: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const httpClient = yield* HttpClient.HttpClient;
  const service = yield* BootService.BootService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const mirror = managedUpdateMirror(policy.document);
  const githubToken = resolveGithubToken(input.githubToken, environment);

  const currentVersion = packageJson.version;
  const currentChannel = cliReleaseChannelForVersion(currentVersion);
  const channel = input.channel ?? currentChannel;
  const refusal = managedUpdateRefusal(
    policy.document,
    input.requestedVersion === undefined
      ? channel
      : cliReleaseChannelForVersion(input.requestedVersion),
  );
  if (refusal !== undefined) {
    return yield* new CliUpdateError({ reason: refusal });
  }
  if (input.requestedVersion !== undefined && !isExactServiceVersion(input.requestedVersion)) {
    return yield* new CliUpdateError({
      reason: `'${input.requestedVersion}' is not an exact ${CLI_COMMAND_NAME} version.`,
    });
  }
  const retryCommand = buildAuthenticatedUpdateCommand({
    requestedVersion: input.requestedVersion,
    channel: input.channel,
    allowDowngrade: input.allowDowngrade,
    assumeYes: input.assumeYes,
  });
  const releaseBaseUrl =
    mirror?.feedUrl ?? (environment[CLI_RELEASE_BASE_URL_ENV]?.trim() || undefined);
  const cachedRuntimeDir = Effect.fn("cli.update.cached_runtime_dir")(
    function* (version: string) {
      const runtime = yield* resolvePinnedRuntimePaths({
        fs,
        path,
        baseDir: input.baseDir,
        version,
        platform,
      });
      const sentinel = yield* fs.readFileString(runtime.sentinelPath);
      return sentinel.trim() === version && (yield* fs.exists(runtime.entryPath))
        ? runtime.versionDir
        : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );
  const requestedRuntimeDir =
    input.requestedVersion === undefined
      ? undefined
      : yield* cachedRuntimeDir(input.requestedVersion);
  const progress = createUpdateProgress();
  progress.status("Checking for updates...");
  const { version: targetVersion, channel: targetChannel } = yield* (
    input.requestedVersion !== undefined
      ? resolveExplicitRelease({
          version: input.requestedVersion,
          cachedRuntimeDir: requestedRuntimeDir,
          requireLiveChannel: managedUpdateRefusal(policy.document, "preview") !== undefined,
          mirror,
          releaseBaseUrl,
          githubToken,
        })
      : mirror === undefined
        ? resolveNewestRelease(channel, githubToken, retryCommand)
        : resolveMirrorVersion(mirror, channel).pipe(
            Effect.map((version): SelectedCliRelease => ({ version, channel })),
          )
  ).pipe(Effect.ensuring(Effect.sync(progress.finish)));

  const unverified = targetChannel === "unverified";
  const resolvedRefusal = managedUpdateRefusal(
    policy.document,
    unverified ? "preview" : targetChannel,
  );
  if (resolvedRefusal !== undefined) {
    return yield* new CliUpdateError({ reason: resolvedRefusal });
  }

  if (unverified || (targetChannel === "preview" && currentChannel !== "preview")) {
    yield* Console.log(
      [
        unverified
          ? `Could not verify the release channel for ${CLI_COMMAND_NAME}@${targetVersion}. It may be a preview build.`
          : `${CLI_COMMAND_NAME}@${targetVersion} is a preview build.`,
        "  Preview builds are cut by maintainers from unreleased branches to exercise the release",
        "  pipeline. They can be broken, receive no fixes, and are never offered as updates; you",
        `  will have to switch back to ${currentChannel} yourself with \`${CLI_COMMAND_NAME} update --channel ${currentChannel} --allow-downgrade\`.`,
      ].join("\n"),
    );
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      return yield* new CliUpdateError({
        reason: unverified
          ? "Refusing to install a build with an unverified release channel without confirmation. Run this from a terminal to confirm."
          : "Refusing to install a preview build without confirmation. Run this from a terminal to confirm, or pass --channel preview from an interactive shell.",
      });
    }
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({
        message: unverified ? "Install this build anyway?" : "Install the preview build anyway?",
        initial: false,
      }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) {
      yield* Console.log("Left as is.");
      return;
    }
  }

  const status = yield* service.status;
  // Service names are per user, so another home's unit belongs to a different install.
  const servesThisHome = status.installedBaseDir !== undefined && status.otherBaseDir === undefined;
  const serviceInstalled = status.supported && status.installed && servesThisHome;
  const foreground = yield* findForegroundServer({
    serverRuntimeStatePath: input.serverRuntimeStatePath,
    serviceInstalled,
  });
  const serviceVersion = serviceInstalled
    ? (status.activeVersion ?? status.installedVersion)
    : undefined;
  const executableCurrent = targetVersion === currentVersion;
  const restartPending = status.problems?.includes("restart-pending") === true;
  const serviceCurrent =
    !serviceInstalled ||
    (serviceVersion === targetVersion &&
      (executableCurrent ? status.current : (status.problems ?? []).length === 0));
  const newestInstalled =
    serviceVersion !== undefined && compareExactServiceVersions(serviceVersion, currentVersion) > 0
      ? serviceVersion
      : currentVersion;

  if (executableCurrent && serviceCurrent) {
    yield* Console.log(
      serviceVersion !== undefined
        ? `${CLI_COMMAND_NAME} and its background service are already on ${targetVersion} (${targetChannel}).`
        : `${CLI_COMMAND_NAME} is already on ${targetVersion} (${targetChannel}).`,
    );
    return;
  }
  if (!input.allowDowngrade && compareExactServiceVersions(targetVersion, newestInstalled) < 0) {
    return yield* new CliUpdateError({
      reason: `${CLI_COMMAND_NAME}@${targetVersion} is older than the installed ${newestInstalled}. Pass --allow-downgrade to install it anyway.`,
    });
  }

  const alreadyOnDisk =
    (input.requestedVersion === undefined
      ? yield* cachedRuntimeDir(targetVersion)
      : requestedRuntimeDir) !== undefined;

  progress.heading(
    executableCurrent && restartPending
      ? `The background service is still running the version before ${targetVersion} (${targetChannel}).`
      : executableCurrent
        ? `Updating the background service ${serviceVersion ?? "(unknown version)"} -> ${targetVersion} (${targetChannel}).`
        : alreadyOnDisk
          ? "Switching N1 Code"
          : "Updating N1 Code",
    executableCurrent
      ? ""
      : `${currentVersion} → ${targetVersion}${targetChannel === "stable" ? "" : ` (${targetChannel})`}`,
  );
  let restartService = false;
  if (serviceInstalled && !serviceCurrent) {
    yield* Console.log(
      "  A background service is installed for this N1 home. Restarting it interrupts anything running in it: agent turns, terminals, remote clients.",
    );
    if (input.assumeYes) {
      restartService = true;
    } else if (process.stdin.isTTY && process.stdout.isTTY) {
      restartService = yield* Prompt.run(
        Prompt.Confirm({
          message: "Restart the background service once the download is verified?",
          initial: true,
        }),
      ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    } else {
      yield* Console.log(
        `  Not a terminal, so the service keeps running its current version. Rerun with --yes to restart it now, or run \`${CLI_COMMAND_NAME} service restart\` later.`,
      );
    }
  }

  const runtime = yield* ensurePinnedRuntimeInstalled({
    onProgress: progress.report,
    baseDir: input.baseDir,
    version: targetVersion,
    fs,
    path,
    runner,
    httpClient,
    platform,
    arch,
    releaseBaseUrl,
    githubToken: releaseBaseUrl === undefined ? githubToken : undefined,
    requirePublishedRelease: mirror !== undefined,
    validate: (runtime) =>
      runStagedServicePreflight({
        runner,
        runtime,
        targetVersion,
        databasePath: input.databasePath,
        // The target then runs under its own launcher, so only its database check matters. Older
        // builds may predate protocol 4; every stable release since 0.0.43 accepts 3.
        launcherProtocol:
          compareExactServiceVersions(targetVersion, currentVersion) < 0
            ? 3
            : SERVICE_LAUNCHER_PROTOCOL,
      }).pipe(
        Effect.catchTags({
          PinnedRuntimeInstallError: (error) =>
            Effect.fail(
              error.step === STAGED_SERVICE_PREFLIGHT_STEP && error.exitCode !== undefined
                ? new PinnedRuntimePreflightBlockedError({
                    version: targetVersion,
                    reason: `${CLI_COMMAND_NAME}@${targetVersion} could not confirm it supports this database (its check exited with code ${error.exitCode}), so ${CLI_COMMAND_NAME} did not switch to it.`,
                  })
                : error,
            ),
        }),
      ),
  }).pipe(
    Effect.ensuring(Effect.sync(progress.finish)),
    Effect.catchTags({
      PinnedRuntimePreflightBlockedError: (error) =>
        Effect.fail(new CliUpdateError({ reason: error.reason })),
    }),
    Effect.catchIf(
      (error): error is PinnedRuntimeInstallError =>
        isPinnedRuntimeInstallError(error) &&
        releaseBaseUrl === undefined &&
        githubToken !== undefined &&
        error.downloadHost === "api.github.com" &&
        (error.httpStatus === 401 || error.httpStatus === 403),
      (error) =>
        Effect.fail(
          new CliUpdateError({
            reason: `GitHub rejected the provided token while downloading ${CLI_COMMAND_NAME}. Check \`--github-token\` (or GH_TOKEN / GITHUB_TOKEN).`,
            cause: error,
          }),
        ),
    ),
    Effect.catchIf(isUnpublishedRelease, () => {
      if (mirror !== undefined) {
        return Effect.fail(
          new CliUpdateError({
            reason: `${mirror.organization}'s update mirror has no ${CLI_COMMAND_NAME}@${targetVersion} for this machine.`,
          }),
        );
      }
      if (githubToken === undefined) {
        return Effect.fail(
          new CliUpdateError({
            reason: `No release archive was found for ${CLI_COMMAND_NAME}@${targetVersion}. If it's behind auth, run \`${retryCommand}\`.`,
          }),
        );
      }
      return Effect.fail(
        new CliUpdateError({
          reason: `No release archive was found for ${CLI_NPM_PACKAGE_NAME}@${targetVersion}. Make sure the release exists and your GitHub token has access to LyaQanYi/N1Code.`,
        }),
      );
    }),
  );

  if (
    !unverified &&
    mirror === undefined &&
    cliReleaseChannelForVersion(targetVersion) === "stable"
  ) {
    yield* writeFileStringAtomically({
      filePath: path.join(runtime.versionDir, RELEASE_CHANNEL_FILE),
      contents: `${targetVersion} ${targetChannel}\n`,
    }).pipe(Effect.ignore);
  }

  const launchedAs = (yield* HostProcess.IsExecutable) ? yield* resolveLauncherPath : undefined;
  const repointed = yield* repointLauncher({
    launchedAs,
    baseDir: input.baseDir,
    targetEntryPath: runtime.entryPath,
  });

  // Use today's service manager for the target version. Inside the service it hands off to
  // the target CLI, so stopping this process cannot interrupt the switch.
  let servicePlan: BootService.BootServicePlan | undefined;
  if (serviceInstalled && !serviceCurrent) {
    yield* Console.log(
      restartService
        ? "Restarting the background service..."
        : "Updating the background service...",
    );
    servicePlan = yield* BootService.BootService.pipe(
      Effect.flatMap((target) =>
        target.install({ allowDowngrade: input.allowDowngrade, start: restartService }),
      ),
      Effect.provide(
        BootService.layer({
          baseDir: input.baseDir,
          logsDir: input.logsDir,
          cliVersion: targetVersion,
        }),
      ),
      Effect.mapError(
        (error) =>
          new CliUpdateError({
            reason: `${CLI_COMMAND_NAME}@${targetVersion} is installed but the background service could not be ${restartService ? "updated" : "pointed at it"}: ${error.message}`,
          }),
      ),
    );
  }

  // A handed-off service install rewrites the unit later, while the old launcher may be stopped.
  if (servicePlan?.handedOff !== true) {
    // A stopped service's unit still names the launcher runtime it will start.
    const unit = yield* fs
      .readFile(status.unitPath)
      .pipe(Effect.map(decodeServiceUnit), Effect.option);
    yield* prunePinnedRuntimes({
      baseDir: input.baseDir,
      keep: [currentVersion, targetVersion],
      references: Option.toArray(Option.flatMapNullishOr(unit, BootService.bootServiceProgramOf)),
    });
  }

  progress.success(`Installed N1 Code ${targetVersion}`);
  if (Option.isSome(repointed)) {
    yield* Console.log(`  Run ${CLI_COMMAND_NAME} to get started.\n`);
  } else {
    // Command Prompt and PowerShell share no quoted form, so Windows keeps the bare path.
    const entry =
      platform === "win32" ? runtime.entryPath : hostShellWord(platform, runtime.entryPath);
    yield* Console.log(`  Run ${entry}\n`);
  }
  if (servicePlan?.handedOff === true) {
    yield* Console.log(
      `  Background service switching to ${targetVersion} outside this session, since this session runs inside it and disconnects when it restarts. Result: ${servicePlan.logPath}`,
    );
  } else if (servicePlan !== undefined && restartService) {
    yield* Console.log(`  Background service restarted on ${targetVersion}`);
  } else if (serviceInstalled && serviceCurrent) {
    yield* Console.log(`  Background service already on ${targetVersion}`);
  } else if (serviceInstalled) {
    // A pending restart means the service already points at serviceVersion but runs an older one.
    const running =
      serviceVersion === undefined
        ? "an unknown version"
        : restartPending
          ? `the version before ${serviceVersion}`
          : serviceVersion;
    yield* Console.log(
      `  Background service still running ${running}. Run \`${CLI_COMMAND_NAME} service restart\` when you are ready to switch it to ${targetVersion}.`,
    );
  } else if (status.installed && status.installedBaseDir === undefined) {
    yield* Console.log(
      `  A background service definition was found, but its N1 home could not be determined, so it was left unchanged. Check ${status.unitPath}.`,
    );
  } else if (status.installed && !servesThisHome) {
    yield* Console.log(
      `  The background service serves ${status.installedBaseDir} and was left unchanged.`,
    );
  }
  if (foreground !== undefined) {
    yield* Console.log(
      `  A server started by hand is still running at ${foreground.origin} (pid ${foreground.pid}). Stop it and start it again to pick up ${targetVersion}.`,
    );
  }
});
