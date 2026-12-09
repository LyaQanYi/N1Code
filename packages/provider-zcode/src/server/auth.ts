import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@n1code/contracts";
import * as ProviderAuthFlow from "@n1code/provider-core/server/providerAuthFlow";
import { signalProcessGroup } from "@n1code/provider-core/server/processGroup";
import * as HostProcess from "@n1code/shared/HostProcess";
import { resolveSpawnCommand } from "@n1code/shared/shell";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  ZCODE_BIGMODEL_API_KEY_ENV_VAR,
  ZCODE_ZAI_API_KEY_ENV_VAR,
  type ZcodeSettings,
} from "../settings.ts";
import { mergeZcodeLaunchEnvironment, resolveZcodeLaunchTarget } from "./appServerClient.ts";
import type { ZcodeProviderDomain } from "./protocol.ts";
import { runZcodeCliCommand } from "./status.ts";

const AUTH_TIMEOUT_MS = 300_000;
const LOGOUT_TIMEOUT_MS = 30_000;
const MAX_AUTH_URL_LENGTH = 16_384;
const MAX_CAPTURED_OUTPUT_CHARS = 65_536;
const MAX_ERROR_DETAIL_CHARS = 300;
const TERMINATION_GRACE = Duration.millis(500);
const TERMINATION_POLL_INTERVAL = Duration.millis(25);

const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

export type ZcodeAuthMethodId = "bigmodel" | "zai";

export const ZCODE_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "bigmodel",
    name: "BigModel (China)",
    description: "Sign in to BigModel Coding Plan in your browser.",
    type: "agent",
  },
  {
    id: "zai",
    name: "Z.AI (Global)",
    description: "Sign in to Z.AI Coding Plan in your browser.",
    type: "agent",
  },
];

const SUPPORTED_ZCODE_AUTH_METHOD_IDS = new Set<string>(
  ZCODE_AUTH_METHODS.map((method) => method.id),
);

export function hasZcodeEnvCredentials(
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  return Boolean(
    environment[ZCODE_BIGMODEL_API_KEY_ENV_VAR]?.trim() ||
    environment[ZCODE_ZAI_API_KEY_ENV_VAR]?.trim(),
  );
}

export function resolveZcodeDefaultAuthMethodId(domain?: ZcodeProviderDomain): ZcodeAuthMethodId {
  return domain === "zai" ? "zai" : "bigmodel";
}

export function normalizeZcodeAuthUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_AUTH_URL_LENGTH) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

export function extractZcodeAuthorizeUrl(line: string): string | undefined {
  const match = /https?:\/\/\S+/iu.exec(line.trim());
  if (match === null) return undefined;
  const cleaned = match[0].replace(/[),.;]+$/u, "");
  return normalizeZcodeAuthUrl(cleaned);
}

export function parseZcodeLoginStdoutStatus(stdout: string): "ready" | "error" | "unknown" {
  const lines = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{"));
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const decoded = decodeJsonRecord(lines[index]!);
    if (Option.isNone(decoded)) continue;
    const status = decoded.value["status"];
    if (status === "ready") return "ready";
    if (typeof status === "string" && status.length > 0) return "error";
  }
  return "unknown";
}

/**
 * Extracts safe, user-facing failure text from ZCode CLI stderr without leaking OAuth URLs,
 * codes, or stack traces.
 */
export function sanitizeZcodeAuthError(stderr: string, fallback: string): string {
  const lines = stderr
    // Strip basic ANSI CSI color sequences.
    .replaceAll(/\u001b\[[0-9;]*[a-zA-Z]/gu, "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter(
      (line) =>
        !/^Open this URL to sign in:/iu.test(line) &&
        !/^Opening browser for/iu.test(line) &&
        !/^Fallback URL:/iu.test(line) &&
        !/^https?:\/\//iu.test(line) &&
        !/^at\s+/u.test(line),
    );
  const errorLine = lines.find((line) => /^Error:/iu.test(line)) ?? lines.at(-1);
  if (errorLine === undefined) return fallback;
  const cleaned = errorLine
    .replace(/^Error:\s*/iu, "")
    .replaceAll(/https?:\/\/\S+/giu, "[link]")
    .trim();
  if (cleaned.length === 0) return fallback;
  return cleaned.length > MAX_ERROR_DETAIL_CHARS
    ? `${cleaned.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
    : cleaned;
}

function appendBounded(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length <= MAX_CAPTURED_OUTPUT_CHARS
    ? combined
    : combined.slice(combined.length - MAX_CAPTURED_OUTPUT_CHARS);
}

export interface ZcodeAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: ZcodeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly cwd: string;
  readonly dataBaseDir?: string | undefined;
  readonly defaultDomain?: ZcodeProviderDomain | undefined;
  readonly onChanged: (signedIn: boolean) => Effect.Effect<void, ProviderSetupError>;
  readonly runLogin?: (input: {
    readonly methodId: ZcodeAuthMethodId;
    readonly onAuthorizeUrl: (url: string) => Effect.Effect<void>;
  }) => Effect.Effect<void, ProviderSetupError, Scope.Scope>;
  readonly runLogout?: Effect.Effect<void, ProviderSetupError>;
}

const terminateLoginChild = Effect.fn("ZcodeAuth.terminateLoginChild")(function* (
  pid: number,
  platform: NodeJS.Platform,
  hasExited: () => boolean,
) {
  if (hasExited()) return;
  const send = (signal: NodeJS.Signals): boolean => {
    try {
      if (platform === "win32") {
        process.kill(pid, signal);
      } else {
        signalProcessGroup(pid, signal);
      }
      return true;
    } catch {
      return false;
    }
  };
  const isGone = (): boolean => {
    if (hasExited()) return true;
    try {
      if (platform === "win32") process.kill(pid, 0);
      else signalProcessGroup(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  if (!send("SIGTERM")) return;
  yield* Effect.sleep(TERMINATION_POLL_INTERVAL).pipe(
    Effect.repeat({ until: isGone }),
    Effect.timeoutOption(TERMINATION_GRACE),
    Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
  );
  if (!isGone()) {
    send("SIGKILL");
  }
});

/**
 * Runs `zcode login <bigmodel|zai> --no-browser --json`, streaming the OAuth URL from stderr
 * immediately so N1 Code can render its native browser sign-in control.
 */
export const runZcodeBrowserLogin = Effect.fn("ZcodeAuth.runBrowserLogin")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly settings: Pick<ZcodeSettings, "binaryPath">;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly cwd: string;
  readonly methodId: ZcodeAuthMethodId;
  readonly onAuthorizeUrl: (url: string) => Effect.Effect<void>;
}): Effect.fn.Return<
  void,
  ProviderSetupError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const failure = (detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: input.instanceId,
      operation: "start",
      detail,
      cause,
    });

  yield* fs.makeDirectory(input.cwd, { recursive: true }).pipe(Effect.ignore);
  const launchTarget = yield* resolveZcodeLaunchTarget(
    input.settings,
    input.environment,
    input.homeDirectory,
  );
  const childEnv = mergeZcodeLaunchEnvironment(input.environment, launchTarget);
  const spawnCommand = yield* resolveSpawnCommand(
    launchTarget.command,
    [...launchTarget.prefixArgs, "login", input.methodId, "--no-browser", "--json"],
    { env: childEnv },
  ).pipe(Effect.mapError((cause) => failure("Could not launch ZCode CLI for sign-in.", cause)));

  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: input.cwd,
        env: childEnv,
        extendEnv: false,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
      }),
    )
    .pipe(Effect.mapError((cause) => failure("Could not start ZCode CLI for sign-in.", cause)));

  let exited = false;
  yield* Effect.addFinalizer(() =>
    terminateLoginChild(Number(child.pid), platform, () => exited).pipe(
      Effect.uninterruptible,
      Effect.ignore,
    ),
  );

  let publishedUrl: string | undefined;
  const handleUrlCandidate = (line: string) => {
    const candidate = extractZcodeAuthorizeUrl(line);
    if (candidate === undefined || candidate === publishedUrl) return Effect.void;
    publishedUrl = candidate;
    return input.onAuthorizeUrl(candidate);
  };

  let stderrText = "";
  let stdoutText = "";

  const stderrFiber = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) =>
      Effect.suspend(() => {
        stderrText = appendBounded(stderrText, `${line}\n`);
        return handleUrlCandidate(line);
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  const stdoutFiber = yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) =>
      Effect.suspend(() => {
        stdoutText = appendBounded(stdoutText, `${line}\n`);
        return line.trimStart().startsWith("{") ? Effect.void : handleUrlCandidate(line);
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  const exitCode = yield* child.exitCode.pipe(
    Effect.map((code) => Number(code)),
    Effect.mapError((cause) => failure("ZCode CLI sign-in exited unexpectedly.", cause)),
  );
  exited = true;

  yield* Fiber.await(stderrFiber);
  yield* Fiber.await(stdoutFiber);

  if (exitCode !== 0) {
    return yield* failure(sanitizeZcodeAuthError(stderrText, "ZCode sign-in failed. Try again."));
  }

  if (parseZcodeLoginStdoutStatus(stdoutText) === "error") {
    return yield* failure(
      sanitizeZcodeAuthError(stderrText, "ZCode sign-in did not finish successfully. Try again."),
    );
  }
});

/**
 * Runs `zcode logout --json` against the resolved ZCode profile directory.
 */
export const runZcodeCliLogout = Effect.fn("ZcodeAuth.runCliLogout")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly settings: Pick<ZcodeSettings, "binaryPath">;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly cwd: string;
}): Effect.fn.Return<
  void,
  ProviderSetupError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const failure = (detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: input.instanceId,
      operation: "logout",
      detail,
      cause,
    });

  yield* fs.makeDirectory(input.cwd, { recursive: true }).pipe(Effect.ignore);
  const launchTarget = yield* resolveZcodeLaunchTarget(
    input.settings,
    input.environment,
    input.homeDirectory,
  );

  const result = yield* runZcodeCliCommand(
    launchTarget,
    ["logout", "--json"],
    input.environment,
    input.cwd,
  ).pipe(
    Effect.timeoutOption(Duration.millis(LOGOUT_TIMEOUT_MS)),
    Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
    Effect.result,
  );

  if (Result.isFailure(result)) {
    return yield* failure("Could not run ZCode CLI to sign out.", result.failure);
  }
  if (Option.isNone(result.success)) {
    return yield* failure("ZCode sign-out timed out. Try again.");
  }
  const output = result.success.value;
  if (output.code !== 0) {
    return yield* failure(
      sanitizeZcodeAuthError(output.stderr, "Could not sign out of ZCode. Try again."),
    );
  }
  const trimmedStdout = output.stdout.trim();
  if (trimmedStdout.startsWith("{")) {
    const decoded = decodeJsonRecord(trimmedStdout);
    if (
      Option.isSome(decoded) &&
      Predicate.isString(decoded.value["status"]) &&
      decoded.value["status"] !== "logged_out"
    ) {
      return yield* failure("ZCode CLI did not confirm sign-out.");
    }
  }
});

export const makeZcodeAuth = Effect.fn("makeZcodeAuth")(function* (options: ZcodeAuthOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const usesEnvCredentials = hasZcodeEnvCredentials(options.environment);
  const defaultMethodId = resolveZcodeDefaultAuthMethodId(options.defaultDomain);
  const normalizedDataBaseDir = options.dataBaseDir?.trim();

  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      cause,
    });

  const authenticate = Effect.fn("ZcodeAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (!options.settings.enabled) {
      return yield* failure("start", "Enable ZCode before signing in.");
    }
    if (usesEnvCredentials) {
      return yield* failure(
        "start",
        `Remove ${ZCODE_BIGMODEL_API_KEY_ENV_VAR} and ${ZCODE_ZAI_API_KEY_ENV_VAR} from this provider's environment before using browser sign-in.`,
      );
    }
    if (!SUPPORTED_ZCODE_AUTH_METHOD_IDS.has(methodId)) {
      return yield* failure("start", "The provider did not advertise this sign-in method.");
    }

    const selectedMethodId = methodId as ZcodeAuthMethodId;
    const onAuthorizeUrl = (url: string) =>
      context.setInteraction({
        type: "browser",
        id: `${context.flowId}:browser`,
        url,
        requiresConsent: false,
      });

    if (options.runLogin !== undefined) {
      yield* options.runLogin({ methodId: selectedMethodId, onAuthorizeUrl });
    } else {
      yield* runZcodeBrowserLogin({
        instanceId: options.instanceId,
        settings: options.settings,
        environment: options.environment,
        homeDirectory: options.homeDirectory,
        cwd: options.cwd,
        methodId: selectedMethodId,
        onAuthorizeUrl,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      );
    }

    yield* context.verifying;
    yield* options.onChanged(true);
  });

  const logout = Effect.gen(function* () {
    if (usesEnvCredentials) {
      return yield* failure(
        "logout",
        `Remove ${ZCODE_BIGMODEL_API_KEY_ENV_VAR} and ${ZCODE_ZAI_API_KEY_ENV_VAR} from this provider's environment to disconnect it.`,
      );
    }
    yield* (
      options.runLogout ??
      runZcodeCliLogout({
        instanceId: options.instanceId,
        settings: options.settings,
        environment: options.environment,
        homeDirectory: options.homeDirectory,
        cwd: options.cwd,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      )
    );
    yield* options.onChanged(false);
    return "Signed out of ZCode.";
  });

  return yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: {
      owner: "provider",
      key:
        normalizedDataBaseDir && normalizedDataBaseDir.length > 0
          ? `zcode:data:${normalizedDataBaseDir}`
          : "zcode",
    },
    methods: Effect.succeed(ZCODE_AUTH_METHODS),
    defaultMethodId,
    authenticate,
    logout,
    timeoutMs: AUTH_TIMEOUT_MS,
  });
});
