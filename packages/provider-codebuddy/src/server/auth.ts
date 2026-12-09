import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@n1code/contracts";
import type * as AcpSessionRuntime from "@n1code/provider-acp/server/AcpSessionRuntime";
import * as ProviderAuthFlow from "@n1code/provider-core/server/providerAuthFlow";
import { signalProcessGroup } from "@n1code/provider-core/server/processGroup";
import * as HostProcess from "@n1code/shared/HostProcess";
import { resolveSpawnCommand } from "@n1code/shared/shell";
import * as EffectAcpErrors from "effect-acp/errors";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  CODEBUDDY_API_KEY_ENV_VAR,
  CODEBUDDY_AUTH_TOKEN_ENV_VAR,
  CODEBUDDY_INTERNET_ENV_VAR,
  type CodebuddySettings,
} from "../settings.ts";
import { makeCodebuddyAcpRuntime, resolveCodebuddyLaunchTarget } from "./acpSupport.ts";

export const CODEBUDDY_AUTH_URL_EXT_NOTIFICATION = "_codebuddy.ai/authUrl";
export const CODEBUDDY_GET_USER_INFO_EXT_METHOD = "_codebuddy.ai/getUserInfo";

const MAX_AUTH_URL_LENGTH = 16_384;
const AUTH_TIMEOUT_MS = 300_000;
const LOGOUT_TIMEOUT_MS = 30_000;
const BROWSER_HELPER_POLL_INTERVAL = Duration.millis(150);

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export type CodebuddyAuthMethodId = "internal" | "external" | "iOA" | "selfhosted";

export const CODEBUDDY_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "internal",
    name: "WeChat (China)",
    description: "Sign in with WeChat on WorkBuddy / CodeBuddy China edition.",
    type: "agent",
  },
  {
    id: "external",
    name: "Google / GitHub (Global)",
    description: "Sign in with Google or GitHub on CodeBuddy Global.",
    type: "agent",
  },
  {
    id: "iOA",
    name: "iOA (Enterprise)",
    description: "Sign in with Tencent iOA.",
    type: "agent",
  },
  {
    id: "selfhosted",
    name: "Enterprise Domain",
    description: "Sign in with a self-hosted enterprise domain.",
    type: "agent",
  },
];

const SUPPORTED_CODEBUDDY_AUTH_METHOD_IDS = new Set<string>(
  CODEBUDDY_AUTH_METHODS.map((method) => method.id),
);

export function hasCodebuddyEnvCredentials(
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  return Boolean(
    environment[CODEBUDDY_API_KEY_ENV_VAR]?.trim() ||
    environment[CODEBUDDY_AUTH_TOKEN_ENV_VAR]?.trim(),
  );
}

export function resolveCodebuddyDefaultAuthMethodId(
  environment: Readonly<Record<string, string | undefined>>,
  isWorkbuddyLiteBundle = false,
): CodebuddyAuthMethodId {
  const mode = environment[CODEBUDDY_INTERNET_ENV_VAR]?.trim().toLowerCase();
  if (mode === "internal" || mode === "cn") return "internal";
  if (mode === "external" || mode === "global") return "external";
  if (mode === "ioa") return "iOA";
  if (mode === "selfhosted" || mode === "cloudhosted") return "selfhosted";
  return isWorkbuddyLiteBundle ? "internal" : "external";
}

export function normalizeCodebuddyAuthUrl(raw: unknown): string | undefined {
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

export function extractCodebuddyAuthUrlFromParams(params: unknown): string | undefined {
  if (!Predicate.isObject(params) || Array.isArray(params)) return undefined;
  const record = params as Record<string, unknown>;
  return normalizeCodebuddyAuthUrl(record["authUrl"] ?? record["url"]);
}

export type CodebuddyLogoutControlResponse =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string };

export function parseCodebuddyLogoutControlResponse(
  line: string,
  expectedRequestId: string,
): CodebuddyLogoutControlResponse | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  const decoded = decodeJsonRecord(trimmed);
  if (Option.isNone(decoded)) return undefined;
  const root = decoded.value;
  if (root["type"] !== "control_response") return undefined;
  const response = root["response"];
  if (!Predicate.isObject(response) || Array.isArray(response)) return undefined;
  const resp = response as Record<string, unknown>;
  if (resp["request_id"] !== expectedRequestId) return undefined;
  if (resp["subtype"] === "success") {
    return { ok: true };
  }
  const errorText =
    typeof resp["error"] === "string" && resp["error"].trim().length > 0
      ? resp["error"].trim()
      : "CodeBuddy rejected the sign-out request.";
  return { ok: false, message: errorText };
}

function escapePosixSingleQuotes(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

interface CodebuddyBrowserHelper {
  readonly command: string;
  readonly urlFilePath: string;
}

/**
 * Creates a scoped `BROWSER` helper executable for CodeBuddy CLI's `UrlUtils.openUrl`.
 * Exiting 0 stops CodeBuddy from spawning the host OS browser behind N1 Code's back
 * (including in remote/headless environments) while recording the URL to a temp file
 * as a fallback in case `_codebuddy.ai/authUrl` is not emitted.
 */
const makeCodebuddyBrowserHelper = Effect.fn("CodebuddyAuth.makeBrowserHelper")(
  function* (): Effect.fn.Return<
    CodebuddyBrowserHelper,
    never,
    FileSystem.FileSystem | Path.Path | Scope.Scope
  > {
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const tempDir = yield* fs
      .makeTempDirectoryScoped({ prefix: "n1-codebuddy-browser-" })
      .pipe(Effect.orDie);
    const urlFilePath = pathService.join(tempDir, "auth-url.txt");

    if (platform === "win32") {
      const command = pathService.join(tempDir, "browser-helper.cmd");
      const safeOut = urlFilePath.replaceAll("%", "%%");
      const script = `@echo off\r\n>> "${safeOut}" echo %~1\r\nexit /b 0\r\n`;
      yield* fs.writeFileString(command, script).pipe(Effect.orDie);
      return { command, urlFilePath };
    }

    const command = pathService.join(tempDir, "browser-helper.sh");
    const script = `#!/bin/sh\nprintf '%s\\n' "$1" >> ${escapePosixSingleQuotes(urlFilePath)}\nexit 0\n`;
    yield* fs.writeFileString(command, script, { mode: 0o700 }).pipe(Effect.orDie);
    yield* fs.chmod(command, 0o700).pipe(Effect.ignore);
    return { command, urlFilePath };
  },
);

function safeAuthErrorDetail(fallback: string, cause: unknown): string {
  const unwrapped = Cause.isCause(cause) ? Cause.squash(cause) : cause;
  if (isAcpRequestError(unwrapped)) {
    const msg = unwrapped.errorMessage.trim();
    if (msg.length > 0 && !/https?:\/\//i.test(msg)) {
      return `${fallback} ${msg.slice(0, 240)}`;
    }
  }
  return fallback;
}

export type CodebuddyAuthRuntime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  "initialize" | "authenticate" | "handleExtNotification"
>;

export interface CodebuddyAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: CodebuddySettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly cwd: string;
  readonly isWorkbuddyLiteBundle: boolean;
  readonly onChanged: (signedIn: boolean) => Effect.Effect<void, ProviderSetupError>;
  readonly makeRuntime?: (input: {
    readonly environment: NodeJS.ProcessEnv;
  }) => Effect.Effect<CodebuddyAuthRuntime, ProviderSetupError, Scope.Scope>;
  readonly runLogout?: Effect.Effect<void, ProviderSetupError>;
}

/**
 * Executes CodeBuddy CLI's official SDK control logout (`subtype: "logout"`) via
 * `--print --input-format stream-json --output-format stream-json`.
 */
export const runCodebuddySdkLogout = Effect.fn("CodebuddyAuth.runSdkLogout")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly settings: Pick<CodebuddySettings, "binaryPath">;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly cwd: string;
}): Effect.fn.Return<
  void,
  ProviderSetupError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const failure = (detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: input.instanceId,
      operation: "logout",
      detail,
      cause,
    });

  yield* fs.makeDirectory(input.cwd, { recursive: true }).pipe(Effect.ignore);

  const target = yield* resolveCodebuddyLaunchTarget(
    input.settings,
    input.environment,
    input.homeDirectory,
  );
  const childEnv: NodeJS.ProcessEnv = {
    ...input.environment,
    ...target.envOverrides,
  };
  const spawnCommand = yield* resolveSpawnCommand(
    target.binaryPath,
    ["--print", "--input-format", "stream-json", "--output-format", "stream-json"],
    { env: childEnv },
  ).pipe(Effect.mapError((cause) => failure("Could not launch CodeBuddy CLI to sign out.", cause)));

  const requestId = "n1-codebuddy-logout";

  yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner
        .spawn(
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            cwd: input.cwd,
            env: childEnv,
            extendEnv: false,
            shell: spawnCommand.shell,
            detached: platform !== "win32",
            stdin: { stream: "pipe", endOnDone: true },
          }),
        )
        .pipe(
          Effect.mapError((cause) => failure("Could not start CodeBuddy CLI to sign out.", cause)),
        );

      let exited = false;
      const exitDeferred = yield* Deferred.make<number>();
      yield* child.exitCode.pipe(
        Effect.match({
          onFailure: () => 1,
          onSuccess: (code) => Number(code),
        }),
        Effect.flatMap((code) =>
          Effect.sync(() => {
            exited = true;
          }).pipe(Effect.andThen(Deferred.succeed(exitDeferred, code))),
        ),
        Effect.forkScoped,
      );

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (exited) return;
          try {
            if (platform === "win32") {
              process.kill(Number(child.pid), "SIGTERM");
            } else {
              signalProcessGroup(Number(child.pid), "SIGTERM");
            }
          } catch {}
        }),
      );

      const outgoing = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      yield* Stream.fromQueue(outgoing).pipe(
        Stream.run(child.stdin),
        Effect.ignore,
        Effect.forkScoped,
      );

      const responseDeferred = yield* Deferred.make<CodebuddyLogoutControlResponse>();
      yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => {
          const parsed = parseCodebuddyLogoutControlResponse(line, requestId);
          return parsed !== undefined
            ? Deferred.succeed(responseDeferred, parsed).pipe(Effect.asVoid)
            : Effect.void;
        }),
        Effect.ignore,
        Effect.forkScoped,
      );

      // Drain stderr so the child never blocks on a full pipe buffer.
      yield* child.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkScoped);

      const requestLine = `${encodeJson({
        type: "control_request",
        request_id: requestId,
        request: { subtype: "logout" },
      })}\n`;
      yield* Queue.offer(outgoing, new TextEncoder().encode(requestLine));

      const responseOrExit = yield* Effect.raceFirst(
        Deferred.await(responseDeferred).pipe(
          Effect.map((response) => ({ _tag: "response" as const, response })),
        ),
        Deferred.await(exitDeferred).pipe(
          Effect.map((code) => ({ _tag: "exited" as const, code })),
        ),
      ).pipe(
        Effect.timeoutOption(Duration.millis(LOGOUT_TIMEOUT_MS)),
        Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
      );

      yield* Queue.end(outgoing).pipe(Effect.ignore);
      if (!exited) {
        yield* Deferred.await(exitDeferred).pipe(
          Effect.timeoutOption(Duration.millis(200)),
          Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
          Effect.ignore,
        );
      }

      if (Option.isNone(responseOrExit)) {
        return yield* failure("CodeBuddy sign-out timed out. Try again.");
      }
      if (responseOrExit.value._tag === "exited") {
        // Check if response arrived right before exit.
        const late = yield* Deferred.poll(responseDeferred);
        if (Option.isSome(late)) {
          const settled = yield* late.value;
          if (settled.ok) return;
          return yield* failure(settled.message);
        }
        return yield* failure("CodeBuddy CLI exited before confirming sign-out.");
      }
      if (!responseOrExit.value.response.ok) {
        return yield* failure(responseOrExit.value.response.message);
      }
    }),
  );
});

export const makeCodebuddyAuth = Effect.fn("makeCodebuddyAuth")(function* (
  options: CodebuddyAuthOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const usesEnvCredentials = hasCodebuddyEnvCredentials(options.environment);
  const defaultMethodId = resolveCodebuddyDefaultAuthMethodId(
    options.environment,
    options.isWorkbuddyLiteBundle,
  );
  const homeKey = options.homeDirectory.trim();

  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      cause,
    });

  const defaultMakeRuntime = (input: {
    readonly environment: NodeJS.ProcessEnv;
  }): Effect.Effect<CodebuddyAuthRuntime, ProviderSetupError, Scope.Scope> =>
    makeCodebuddyAcpRuntime({
      settings: options.settings,
      environment: input.environment,
      homeDirectory: options.homeDirectory,
      cwd: options.cwd,
      authenticateOnAuthRequired: false,
      clientInfo: { name: "n1-code-provider-auth", version: "0.0.0" },
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
      Effect.provideService(SecureRandom.SecureRandom, crypto),
      Effect.mapError((cause) =>
        failure("start", "Could not start CodeBuddy CLI for sign-in.", cause),
      ),
    );

  const makeRuntime = options.makeRuntime ?? defaultMakeRuntime;

  const authenticate = Effect.fn("CodebuddyAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (!options.settings.enabled) {
      return yield* failure("start", "Enable CodeBuddy before signing in.");
    }
    if (usesEnvCredentials) {
      return yield* failure(
        "start",
        `Remove ${CODEBUDDY_API_KEY_ENV_VAR} and ${CODEBUDDY_AUTH_TOKEN_ENV_VAR} from this provider's environment before using browser sign-in.`,
      );
    }
    if (!SUPPORTED_CODEBUDDY_AUTH_METHOD_IDS.has(methodId)) {
      return yield* failure("start", "The provider did not advertise this sign-in method.");
    }

    yield* fileSystem.makeDirectory(options.cwd, { recursive: true }).pipe(Effect.ignore);

    const browserHelper =
      options.makeRuntime === undefined
        ? yield* makeCodebuddyBrowserHelper().pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, pathService),
          )
        : undefined;

    const runtimeEnv: NodeJS.ProcessEnv = {
      ...options.environment,
      ...(browserHelper !== undefined ? { BROWSER: browserHelper.command } : {}),
    };

    const runtime = yield* makeRuntime({ environment: runtimeEnv });

    const publishedUrlRef = yield* Ref.make<string | undefined>(undefined);
    const publishUrl = (candidate: string) =>
      Ref.get(publishedUrlRef).pipe(
        Effect.flatMap((current) =>
          current === candidate
            ? Effect.void
            : Ref.set(publishedUrlRef, candidate).pipe(
                Effect.andThen(
                  context.setInteraction({
                    type: "browser",
                    id: `${context.flowId}:browser`,
                    url: candidate,
                    requiresConsent: false,
                  }),
                ),
              ),
        ),
      );

    yield* runtime.handleExtNotification(
      CODEBUDDY_AUTH_URL_EXT_NOTIFICATION,
      Schema.Unknown,
      (params) => {
        const url = extractCodebuddyAuthUrlFromParams(params);
        return url !== undefined ? publishUrl(url) : Effect.void;
      },
    );

    if (browserHelper !== undefined) {
      yield* Effect.gen(function* () {
        while ((yield* Ref.get(publishedUrlRef)) === undefined) {
          const content = yield* fileSystem
            .readFileString(browserHelper.urlFilePath)
            .pipe(Effect.orElseSucceed(() => ""));
          const lines = content
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
          const candidate = lines.length > 0 ? normalizeCodebuddyAuthUrl(lines.at(-1)) : undefined;
          if (candidate !== undefined) {
            yield* publishUrl(candidate);
            return;
          }
          yield* Effect.sleep(BROWSER_HELPER_POLL_INTERVAL).pipe(
            Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
          );
        }
      }).pipe(Effect.forkScoped);
    }

    const initialized = yield* runtime
      .initialize()
      .pipe(
        Effect.mapError((cause) =>
          failure(
            "start",
            safeAuthErrorDetail("Could not initialize CodeBuddy CLI.", cause),
            cause,
          ),
        ),
      );

    if (
      initialized.authMethods &&
      initialized.authMethods.length > 0 &&
      !initialized.authMethods.some((method) => method.id === methodId)
    ) {
      return yield* failure("start", "CodeBuddy CLI does not support the selected sign-in method.");
    }

    if (!runtime.authenticate) {
      return yield* failure("start", "CodeBuddy ACP runtime does not support authentication.");
    }

    yield* runtime
      .authenticate(methodId)
      .pipe(
        Effect.mapError((cause) =>
          failure("start", safeAuthErrorDetail("CodeBuddy sign-in failed.", cause), cause),
        ),
      );

    yield* context.verifying;
    yield* options.onChanged(true);
  });

  const logout = Effect.gen(function* () {
    if (usesEnvCredentials) {
      return yield* failure(
        "logout",
        `Remove ${CODEBUDDY_API_KEY_ENV_VAR} and ${CODEBUDDY_AUTH_TOKEN_ENV_VAR} from this provider's environment to disconnect it.`,
      );
    }
    yield* (
      options.runLogout ??
      runCodebuddySdkLogout({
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
    return "Signed out of CodeBuddy.";
  });

  return yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: {
      owner: "provider",
      key: homeKey.length > 0 ? `codebuddy:${homeKey}` : "codebuddy",
    },
    methods: Effect.succeed(CODEBUDDY_AUTH_METHODS),
    defaultMethodId,
    authenticate,
    logout,
    timeoutMs: AUTH_TIMEOUT_MS,
  });
});
