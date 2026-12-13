import * as NodeUtil from "node:util";
import {
  ProviderSetupError,
  SignInUrl,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@n1code/contracts";
import { expandHomePath } from "@n1code/provider-core/server/pathExpansion";
import { signalProcessGroup } from "@n1code/provider-core/server/processGroup";
import * as ProviderAuthFlow from "@n1code/provider-core/server/providerAuthFlow";
import * as HostProcess from "@n1code/shared/HostProcess";
import { resolveSpawnCommand } from "@n1code/shared/shell";
import { windowsSystem32Path } from "@n1code/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  detectQoderEditionBinaryMismatch,
  formatQoderEditionMismatchMessage,
  resolveQoderAuthPayload,
  resolveQoderBinaryPath,
  resolveQoderBrand,
  resolveQoderConfigDir,
  type QoderPatSource,
  type QoderSettings,
} from "../settings.ts";

const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);
const MAX_BUFFER_CHARS = 32_768;

const decodeSignInUrl = Schema.decodeUnknownOption(SignInUrl);

export const QODER_AUTH_METHOD_BROWSER = "browser";

function normalizeOutput(raw: string): string {
  return NodeUtil.stripVTControlCharacters(raw).replace(/\r\n/g, "\n");
}

function trimUrlTrailingPunctuation(candidate: string): string {
  return candidate.replace(/[.,;:!?)\]>'"]+$/u, "");
}

function normalizeValidSignInUrl(candidate: string): string | undefined {
  const cleaned = trimUrlTrailingPunctuation(candidate.trim());
  const decoded = decodeSignInUrl(cleaned);
  if (Option.isNone(decoded)) return undefined;
  try {
    const parsed = new URL(decoded.value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function parseQoderLoginUrl(raw: string): string | undefined {
  const clean = normalizeOutput(raw);
  const candidates: string[] = [];
  for (const match of clean.matchAll(/https?:\/\/[^\s"'<>]+/gi)) {
    const valid = normalizeValidSignInUrl(match[0]);
    if (valid !== undefined) {
      candidates.push(valid);
    }
  }
  if (candidates.length === 0) return undefined;
  return (
    candidates.find((url) =>
      /device\/selectAccounts|oauth|authorize|login|qoder\.(?:com|cn)/i.test(url),
    ) ?? candidates[0]
  );
}

export function isQoderAlreadyLoggedInOutput(raw: string): boolean {
  const clean = normalizeOutput(raw);
  return /Already logged in as\b/i.test(clean);
}

function classifyQoderLoginFailure(brandDisplayName: string, rawOutput: string): string {
  const clean = normalizeOutput(rawOutput);
  if (/timed out|timeout/i.test(clean)) {
    return `${brandDisplayName} sign-in timed out. Start sign-in again.`;
  }
  if (/cancelled|canceled/i.test(clean)) {
    return `${brandDisplayName} sign-in was cancelled.`;
  }
  if (/network|ECONNREFUSED|ENOTFOUND|fetch failed/i.test(clean)) {
    return `${brandDisplayName} sign-in could not reach the sign-in server. Check your connection and try again.`;
  }
  return `${brandDisplayName} sign-in failed. Start sign-in again.`;
}

export function resolveQoderEffectiveConfigDir(input: {
  readonly settings: Pick<QoderSettings, "edition" | "configDir">;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory: string;
}): string {
  const brand = resolveQoderBrand(input.settings.edition);
  const explicitConfigDir = resolveQoderConfigDir(input.settings, input.environment);
  if (explicitConfigDir !== undefined) {
    return expandHomePath(explicitConfigDir, input.homeDirectory);
  }
  const cliHome =
    input.environment[brand.cliHomeEnv]?.trim() ||
    input.environment.HOME?.trim() ||
    input.environment.USERPROFILE?.trim() ||
    input.homeDirectory;
  return expandHomePath(`~/${brand.configDirName}`, cliHome);
}

export function resolveQoderCredentialFilePath(input: {
  readonly settings: Pick<QoderSettings, "edition" | "configDir">;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory: string;
  readonly pathService: Path.Path;
}): string {
  const brand = resolveQoderBrand(input.settings.edition);
  const configDir = resolveQoderEffectiveConfigDir(input);

  const envVarName = brand.edition === "cn" ? "QODERCN_ENV" : "QODER_ENV";
  const qoderEnv = input.environment[envVarName]?.trim();
  const fileName =
    qoderEnv && qoderEnv.length > 0 && qoderEnv !== "prod" ? `user.${qoderEnv}` : "user";

  return input.pathService.join(configDir, ".auth", fileName);
}

const terminateProcessGroup = Effect.fn("QoderAuth.terminateProcessGroup")(function* (
  killGroup: (signal: NodeJS.Signals) => boolean,
  hasExited: () => boolean,
  groupGone: () => boolean,
) {
  if (hasExited()) return;
  if (!killGroup("SIGTERM")) return;
  yield* Effect.sleep(TERMINATION_POLL_INTERVAL).pipe(
    Effect.repeat({ until: groupGone }),
    Effect.timeoutOption(TERMINATION_GRACE),
    Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
  );
  if (hasExited()) return;
  killGroup("SIGKILL");
});

export interface QoderAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: QoderSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly credentialBindingKey: string;
  readonly onChanged: (signedIn: boolean) => Effect.Effect<void, ProviderSetupError>;
  readonly patSource?: QoderPatSource | undefined;
}

export const makeQoderAuth = Effect.fn("makeQoderAuth")(function* (options: QoderAuthOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;

  const brand = resolveQoderBrand(options.settings.edition);
  const editionMismatch = detectQoderEditionBinaryMismatch(options.settings);
  const hasApiKeyEnv =
    resolveQoderAuthPayload(options.settings.edition, options.environment).type === "accessToken";

  const methods: ReadonlyArray<ProviderAuthMethod> = [
    {
      id: QODER_AUTH_METHOD_BROWSER,
      name: `Sign in with ${brand.displayName}`,
      description: `Sign in via browser using ${brand.defaultBinary}`,
      type: "agent",
    },
  ];

  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const effectiveConfigDir = resolveQoderEffectiveConfigDir({
    settings: options.settings,
    environment: options.environment,
    homeDirectory,
  });
  const credentialFilePath = resolveQoderCredentialFilePath({
    settings: options.settings,
    environment: options.environment,
    homeDirectory,
    pathService,
  });

  const runLoginProcess = Effect.fn("QoderAuth.runLoginProcess")(function* (
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const scope = yield* Scope.Scope;
    const binaryPath = resolveQoderBinaryPath(options.settings);
    const configDir = resolveQoderConfigDir(options.settings, options.environment);
    const args = [...(configDir !== undefined ? ["--config-dir", configDir] : []), "login"];
    // `BROWSER=www-browser` suppresses qodercli's own auto-open so N1 Code controls browser launch.
    const env: NodeJS.ProcessEnv = {
      ...options.environment,
      BROWSER: "www-browser",
    };

    const spawnCommand = yield* resolveSpawnCommand(binaryPath, args, { env }).pipe(
      Effect.mapError((cause) =>
        failure("start", `Could not resolve the ${brand.displayName} CLI command.`, cause),
      ),
    );

    const child = yield* spawner
      .spawn(
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          cwd: options.cwd,
          env,
          extendEnv: false,
          shell: spawnCommand.shell,
          detached: platform !== "win32",
          stdin: { stream: "pipe", endOnDone: false },
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          failure("start", `Could not start ${brand.displayName} sign-in.`, cause),
        ),
      );

    let childExited = false;
    const killGroup = (signal: NodeJS.Signals): boolean => {
      try {
        if (platform === "win32") {
          process.kill(Number(child.pid), signal);
        } else {
          signalProcessGroup(Number(child.pid), signal);
        }
        return true;
      } catch {
        return false;
      }
    };
    const hasExited = (): boolean => {
      if (childExited) return true;
      try {
        if (platform === "win32") process.kill(Number(child.pid), 0);
        else signalProcessGroup(Number(child.pid), 0);
        return false;
      } catch {
        return true;
      }
    };
    const groupGone = (): boolean => {
      try {
        signalProcessGroup(Number(child.pid), 0);
        return false;
      } catch (cause) {
        return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
      }
    };

    const terminateWindowsTree = Effect.gen(function* () {
      if (hasExited()) return;
      const taskkill = yield* spawner.spawn(
        ChildProcess.make(windowsSystem32Path(yield* HostProcess.Environment, "taskkill.exe"), [
          "/PID",
          String(child.pid),
          "/T",
          "/F",
        ]),
      );
      yield* taskkill.exitCode;
    }).pipe(Effect.scoped, Effect.ignore);

    const terminateChild = Effect.gen(function* () {
      if (childExited) return;
      yield* child.kill().pipe(Effect.ignore);
      if (platform === "win32") {
        yield* terminateWindowsTree;
      } else {
        yield* terminateProcessGroup(killGroup, hasExited, groupGone);
      }
    });

    yield* Scope.addFinalizer(scope, terminateChild.pipe(Effect.ignore, Effect.uninterruptible));

    let accumulated = "";
    let lastUrl: string | undefined;

    const handleChunk = Effect.fnUntraced(function* (chunk: string) {
      accumulated = (accumulated + chunk).slice(-MAX_BUFFER_CHARS);
      const url = parseQoderLoginUrl(accumulated);
      if (url !== undefined && url !== lastUrl) {
        lastUrl = url;
        yield* context.setInteraction({
          type: "browser",
          id: context.flowId,
          url,
          requiresConsent: false,
        });
      }
    });

    const stdoutFiber = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach(handleChunk),
      Effect.ignore,
      Effect.forkScoped,
    );
    const stderrFiber = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach(handleChunk),
      Effect.ignore,
      Effect.forkScoped,
    );

    const exitCode = yield* child.exitCode.pipe(
      Effect.map(Number),
      Effect.tap(() =>
        Effect.sync(() => {
          childExited = true;
        }),
      ),
      Effect.mapError((cause) =>
        failure("start", `${brand.displayName} sign-in exited unexpectedly.`, cause),
      ),
    );
    yield* Effect.all([Fiber.await(stdoutFiber), Fiber.await(stderrFiber)], {
      concurrency: "unbounded",
      discard: true,
    });

    if (exitCode !== 0) {
      return yield* failure("start", classifyQoderLoginFailure(brand.displayName, accumulated));
    }
  });

  const authenticate = Effect.fn("QoderAuth.authenticate")(function* (
    _methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (!options.settings.enabled) {
      return yield* failure("start", `Enable ${brand.displayName} before signing in.`);
    }
    if (editionMismatch !== undefined) {
      return yield* failure(
        "start",
        formatQoderEditionMismatchMessage(editionMismatch, effectiveConfigDir),
      );
    }
    if (hasApiKeyEnv) {
      return yield* failure(
        "start",
        options.patSource === "host-env"
          ? `${brand.accessTokenEnv} is inherited from the host environment. Unset ${brand.accessTokenEnv} before using browser sign-in.`
          : `Remove ${brand.accessTokenEnv} from this provider's environment before using browser sign-in.`,
      );
    }

    yield* fileSystem.makeDirectory(options.cwd, { recursive: true }).pipe(Effect.ignore);

    // `qodercli login` exits immediately if a cached credential already exists on disk.
    // Temporarily park it during account switching and restore it if login fails or is cancelled.
    const backupPath = `${credentialFilePath}.n1-backup-${context.flowId}`;
    let backedUp = false;
    let completed = false;
    const hasExistingCredential = yield* fileSystem
      .exists(credentialFilePath)
      .pipe(Effect.orElseSucceed(() => false));
    if (hasExistingCredential) {
      yield* fileSystem.rename(credentialFilePath, backupPath).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            backedUp = true;
          }),
        ),
        Effect.ignore,
      );
    }
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (!backedUp) return;
        if (completed) {
          yield* fileSystem.remove(backupPath, { force: true }).pipe(Effect.ignore);
          return;
        }
        const backupStillExists = yield* fileSystem
          .exists(backupPath)
          .pipe(Effect.orElseSucceed(() => false));
        if (backupStillExists) {
          yield* fileSystem.rename(backupPath, credentialFilePath).pipe(Effect.ignore);
        }
      }).pipe(Effect.uninterruptible),
    );

    yield* runLoginProcess(context);
    yield* context.verifying;
    yield* options.onChanged(true);
    completed = true;
  });

  const logout = Effect.gen(function* () {
    if (editionMismatch !== undefined) {
      return yield* failure(
        "logout",
        formatQoderEditionMismatchMessage(editionMismatch, effectiveConfigDir),
      );
    }
    if (hasApiKeyEnv) {
      return yield* failure(
        "logout",
        options.patSource === "host-env"
          ? `${brand.accessTokenEnv} is inherited from the host environment. Unset ${brand.accessTokenEnv} to disconnect it.`
          : `Remove ${brand.accessTokenEnv} from this provider's environment to disconnect it.`,
      );
    }

    yield* fileSystem
      .remove(credentialFilePath, { force: true })
      .pipe(
        Effect.mapError((cause) =>
          failure("logout", `Could not clear the ${brand.displayName} sign-in. Try again.`, cause),
        ),
      );

    yield* options.onChanged(false);
    return `Signed out of ${brand.displayName}.`;
  });

  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: options.credentialBindingKey },
    methods: Effect.succeed(methods),
    defaultMethodId: QODER_AUTH_METHOD_BROWSER,
    authenticate,
    logout,
  });

  return {
    controller,
    usesApiKey: hasApiKeyEnv,
    hasEditionMismatch: editionMismatch !== undefined,
    effectiveConfigDir,
    credentialFilePath,
  };
});
