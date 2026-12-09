import * as NodeUtil from "node:util";
import {
  ProviderSetupError,
  SignInUrl,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@n1code/contracts";
import type { ProviderAuthController } from "@n1code/provider-core/server/auth";
import { expandHomePath } from "@n1code/provider-core/server/pathExpansion";
import * as ProviderAuthFlow from "@n1code/provider-core/server/providerAuthFlow";
import { spawnAndCollect } from "@n1code/provider-core/server/snapshotProbe";
import { resolveSpawnCommand } from "@n1code/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  MINIMAX_API_KEY_ENV_VAR,
  resolveMinimaxDataDir,
  type MinimaxSettings,
} from "../settings.ts";
import { resolveMinimaxBinaryPath } from "./acpSupport.ts";
import { readMinimaxStoredOAuthCredential, type MinimaxRegion } from "./usageLimits.ts";

export const MINIMAX_AUTH_METHOD_CN: MinimaxRegion = "cn";
export const MINIMAX_AUTH_METHOD_GLOBAL: MinimaxRegion = "global";

export const MINIMAX_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: MINIMAX_AUTH_METHOD_CN,
    name: "China (minimaxi.com)",
    description: "Sign in with MiniMax Code China (minimaxi.com).",
    type: "agent",
  },
  {
    id: MINIMAX_AUTH_METHOD_GLOBAL,
    name: "Global (minimax.io)",
    description: "Sign in with MiniMax Code Global (minimax.io).",
    type: "agent",
  },
];

const MINIMAX_LOGOUT_TIMEOUT_MS = 30_000;
const MAX_PARSE_BUFFER_CHARS = 32_768;
const MAX_USER_CODE_LENGTH = 256;

const decodeSignInUrl = Schema.decodeUnknownOption(SignInUrl);
const isSetupError = Schema.is(ProviderSetupError);

export type MinimaxParsedLoginInteraction =
  | { readonly kind: "deviceCode"; readonly url: string; readonly userCode: string }
  | { readonly kind: "browser"; readonly url: string };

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

const MINIMAX_CODE_PATTERNS = [
  /(?:enter\s+code|user[_\s-]?code|verification\s+code|one-time\s+code|code)\s*[:=]\s*([A-Za-z0-9][A-Za-z0-9-]{2,63})\b/i,
] as const;

function extractUserCodeFromUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const code = parsed.searchParams.get("user_code")?.trim();
    if (code && code.length > 0 && code.length <= MAX_USER_CODE_LENGTH) {
      return code;
    }
  } catch {}
  return undefined;
}

function extractUserCodeFromText(cleanText: string): string | undefined {
  for (const pattern of MINIMAX_CODE_PATTERNS) {
    const match = pattern.exec(cleanText);
    const code = match?.[1]?.trim();
    if (code && code.length > 0 && code.length <= MAX_USER_CODE_LENGTH) {
      return code;
    }
  }
  return undefined;
}

export function parseMinimaxLoginInteraction(
  raw: string,
): MinimaxParsedLoginInteraction | undefined {
  const clean = normalizeOutput(raw);
  const candidates: string[] = [];
  for (const match of clean.matchAll(/https?:\/\/[^\s"'<>]+/gi)) {
    const valid = normalizeValidSignInUrl(match[0]);
    if (valid !== undefined) {
      candidates.push(valid);
    }
  }
  if (candidates.length === 0) return undefined;

  const url =
    candidates.find((candidate) => /oauth|authorize|login|device/i.test(candidate)) ??
    candidates[candidates.length - 1];
  if (url === undefined) return undefined;

  const userCode = extractUserCodeFromText(clean) ?? extractUserCodeFromUrl(url);
  if (userCode !== undefined) {
    return { kind: "deviceCode", url, userCode };
  }
  return { kind: "browser", url };
}

export function classifyMinimaxLoginFailure(rawOutput: string): string {
  const clean = normalizeOutput(rawOutput);
  if (/access[_\s-]?denied|declined/i.test(clean)) {
    return "MiniMax Code sign-in was declined in the browser.";
  }
  if (/cancelled|canceled/i.test(clean)) {
    return "MiniMax Code sign-in was cancelled.";
  }
  if (/expired|timed out|timeout/i.test(clean)) {
    return "MiniMax Code sign-in expired. Start sign-in again.";
  }
  if (/enotfound|econnrefused|network|fetch failed|unable to connect/i.test(clean)) {
    return "Could not reach MiniMax Code to complete sign-in. Check your network connection and try again.";
  }
  return "MiniMax Code sign-in failed. Start sign-in again.";
}

export function parseMinimaxRegionValue(raw: string | undefined): MinimaxRegion | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "cn" || normalized === "mainland-cn") return MINIMAX_AUTH_METHOD_CN;
  if (normalized === "global" || normalized === "en" || normalized === "intl") {
    return MINIMAX_AUTH_METHOD_GLOBAL;
  }
  return undefined;
}

export const resolveMinimaxDefaultRegion = Effect.fn("MinimaxAuth.resolveDefaultRegion")(
  function* (input: {
    readonly environment: NodeJS.ProcessEnv;
    readonly homeDirectory: string;
  }): Effect.fn.Return<MinimaxRegion, never, FileSystem.FileSystem | Path.Path> {
    const envRegion =
      parseMinimaxRegionValue(input.environment.MINIMAX_REGION) ??
      parseMinimaxRegionValue(input.environment.MINIMAX_OAUTH_REGION);
    if (envRegion !== undefined) return envRegion;

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const rawDataDir = resolveMinimaxDataDir(input.environment);
    const dataDir =
      rawDataDir !== undefined
        ? expandHomePath(rawDataDir, input.homeDirectory)
        : path.join(input.homeDirectory, ".minimax");

    const stored = yield* readMinimaxStoredOAuthCredential(dataDir);
    if (stored !== undefined) return stored.region;

    const hasGlobalState = yield* fs
      .exists(path.join(dataDir, "auth", "prod", "global", "mcode-public", "auth-state.json"))
      .pipe(Effect.orElseSucceed(() => false));
    const hasCnState = yield* fs
      .exists(path.join(dataDir, "auth", "prod", "cn", "mcode-public", "auth-state.json"))
      .pipe(Effect.orElseSucceed(() => false));
    if (hasGlobalState && !hasCnState) return MINIMAX_AUTH_METHOD_GLOBAL;

    return MINIMAX_AUTH_METHOD_CN;
  },
);

function resolveMinimaxLoginRegion(methodId: string): MinimaxRegion | undefined {
  if (methodId === MINIMAX_AUTH_METHOD_CN || methodId === MINIMAX_AUTH_METHOD_GLOBAL) {
    return methodId;
  }
  return undefined;
}

export interface MinimaxAuth {
  readonly controller: ProviderAuthController;
  readonly usesApiKey: boolean;
}

export interface MinimaxAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: MinimaxSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly cwd: string;
  readonly credentialBindingKey: string;
  readonly onChanged: (signedIn: boolean) => Effect.Effect<void, ProviderSetupError>;
  readonly logoutTimeoutMs?: number;
}

export const makeMinimaxAuth = Effect.fn("makeMinimaxAuth")(function* (
  options: MinimaxAuthOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const hasApiKeyEnv = Boolean(options.environment[MINIMAX_API_KEY_ENV_VAR]?.trim());
  const logoutTimeoutMs = options.logoutTimeoutMs ?? MINIMAX_LOGOUT_TIMEOUT_MS;

  const rawDataDir = resolveMinimaxDataDir(options.environment);
  const dataDir =
    rawDataDir !== undefined
      ? expandHomePath(rawDataDir, options.homeDirectory)
      : pathService.join(options.homeDirectory, ".minimax");

  const defaultRegion = yield* resolveMinimaxDefaultRegion({
    environment: options.environment,
    homeDirectory: options.homeDirectory,
  });

  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const authenticate = Effect.fn("MinimaxAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (!options.settings.enabled) {
      return yield* failure("start", "Enable MiniMax Code before signing in.");
    }
    if (hasApiKeyEnv) {
      return yield* failure(
        "start",
        `Remove ${MINIMAX_API_KEY_ENV_VAR} from this provider's environment before using browser sign-in.`,
      );
    }

    const region = resolveMinimaxLoginRegion(methodId);
    if (region === undefined) {
      return yield* failure("start", "The provider did not advertise this sign-in method.");
    }

    yield* fileSystem.makeDirectory(options.cwd, { recursive: true }).pipe(Effect.ignore);
    const binaryPath = yield* resolveMinimaxBinaryPath(
      options.settings,
      options.environment,
      options.homeDirectory,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const spawnCommand = yield* resolveSpawnCommand(
      binaryPath,
      ["login", "--no-browser", "--region", region],
      { env: options.environment },
    ).pipe(
      Effect.mapError((cause) =>
        failure("start", "Could not resolve the MiniMax Code CLI command.", cause),
      ),
    );

    const scope = yield* Scope.Scope;
    const child = yield* spawner
      .spawn(
        ChildProcess.make(spawnCommand.command, [...spawnCommand.args], {
          cwd: options.cwd,
          env: options.environment,
          extendEnv: false,
          shell: spawnCommand.shell,
          forceKillAfter: "1 second",
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not start MiniMax Code sign-in.", cause),
        ),
      );

    let childExited = false;
    yield* Scope.addFinalizer(
      scope,
      Effect.suspend(() => (childExited ? Effect.void : child.kill().pipe(Effect.ignore))).pipe(
        Effect.uninterruptible,
      ),
    );

    const interactionLock = yield* Semaphore.make(1);
    let accumulated = "";
    let publishedKind: "none" | "browser" | "deviceCode" = "none";
    let lastInteractionKey: string | undefined;

    const handleChunk = (chunk: string) =>
      interactionLock.withPermit(
        Effect.gen(function* () {
          accumulated = (accumulated + chunk).slice(-MAX_PARSE_BUFFER_CHARS);
          const parsed = parseMinimaxLoginInteraction(accumulated);
          if (parsed === undefined) return;

          if (parsed.kind === "deviceCode") {
            const key = `device:${parsed.url}#${parsed.userCode}`;
            if (key !== lastInteractionKey) {
              publishedKind = "deviceCode";
              lastInteractionKey = key;
              yield* context.setInteraction({
                type: "deviceCode",
                id: `${context.flowId}:device`,
                url: parsed.url,
                userCode: parsed.userCode,
              });
            }
            return;
          }

          if (publishedKind !== "deviceCode") {
            const key = `browser:${parsed.url}`;
            if (key !== lastInteractionKey) {
              publishedKind = "browser";
              lastInteractionKey = key;
              yield* context.setInteraction({
                type: "browser",
                id: `${context.flowId}:browser`,
                url: parsed.url,
                requiresConsent: false,
              });
            }
          }
        }),
      );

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
        failure("start", "MiniMax Code sign-in exited unexpectedly.", cause),
      ),
    );
    yield* Effect.all([Fiber.await(stdoutFiber), Fiber.await(stderrFiber)], {
      concurrency: "unbounded",
      discard: true,
    });

    if (exitCode !== 0) {
      return yield* failure("start", classifyMinimaxLoginFailure(accumulated));
    }

    yield* context.verifying;
    yield* options.onChanged(true);
  });

  const logout = Effect.gen(function* () {
    if (hasApiKeyEnv) {
      return yield* failure(
        "logout",
        `Remove ${MINIMAX_API_KEY_ENV_VAR} from this provider's environment to disconnect it.`,
      );
    }

    yield* fileSystem.makeDirectory(options.cwd, { recursive: true }).pipe(Effect.ignore);
    const binaryPath = yield* resolveMinimaxBinaryPath(
      options.settings,
      options.environment,
      options.homeDirectory,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );

    const stored = yield* readMinimaxStoredOAuthCredential(dataDir).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const logoutArgs = stored !== undefined ? ["logout", "--region", stored.region] : ["logout"];

    const spawnCommand = yield* resolveSpawnCommand(binaryPath, logoutArgs, {
      env: options.environment,
    }).pipe(
      Effect.mapError((cause) =>
        failure("logout", "Could not resolve the MiniMax Code CLI command.", cause),
      ),
    );

    const result = yield* spawnAndCollect(
      binaryPath,
      ChildProcess.make(spawnCommand.command, [...spawnCommand.args], {
        cwd: options.cwd,
        env: options.environment,
        extendEnv: false,
        shell: spawnCommand.shell,
        forceKillAfter: "1 second",
      }),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.timeoutOrElse({
        duration: Duration.millis(logoutTimeoutMs),
        orElse: () => Effect.fail(failure("logout", "MiniMax Code sign-out timed out. Try again.")),
      }),
      Effect.mapError((cause) =>
        isSetupError(cause)
          ? cause
          : failure("logout", "Could not sign out of MiniMax Code. Try again.", cause),
      ),
    );

    if (result.code !== 0) {
      return yield* failure("logout", "MiniMax Code sign-out failed. Try again.");
    }

    yield* options.onChanged(false);
    return "Signed out of MiniMax Code.";
  });

  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: options.credentialBindingKey },
    methods: Effect.succeed(MINIMAX_AUTH_METHODS),
    defaultMethodId: defaultRegion,
    authenticate,
    logout,
  });

  return {
    controller,
    usesApiKey: hasApiKeyEnv,
  } satisfies MinimaxAuth;
});
