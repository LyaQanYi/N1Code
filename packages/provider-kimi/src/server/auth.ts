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
import * as HostProcess from "@n1code/shared/HostProcess";
import { resolveSpawnCommand } from "@n1code/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
  KIMI_API_KEY_ENV_VAR,
  buildKimiEnvironment,
  resolveKimiBinaryPath,
  resolveKimiHomeDir,
  resolveKimiServerToken,
  resolveKimiServerUrl,
  type KimiApiKeySource,
  type KimiSettings,
} from "../settings.ts";
import { resolveKimiLaunchArgs } from "./protocol.ts";
import {
  KimiServerError,
  makeKimiServerClient,
  type KimiServerTimeoutError,
} from "./serverClient.ts";

export type KimiLoginRegion = "mainland-cn" | "global";

export const KIMI_AUTH_METHOD_MAINLAND_CN: KimiLoginRegion = "mainland-cn";
export const KIMI_AUTH_METHOD_GLOBAL: KimiLoginRegion = "global";

export const KIMI_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: KIMI_AUTH_METHOD_MAINLAND_CN,
    name: "China (kimi.com)",
    description: "Sign in with Kimi Code China (kimi.com).",
    type: "agent",
  },
  {
    id: KIMI_AUTH_METHOD_GLOBAL,
    name: "Global (kimi.ai)",
    description: "Sign in with Kimi Code Global (kimi.ai).",
    type: "agent",
  },
];

const KIMI_LOGOUT_TIMEOUT_MS = 20_000;
const KIMI_TERMINAL_FALLBACK_DELAY_MS = 1_500;
const MAX_PARSE_BUFFER_CHARS = 32_768;
const MAX_TERMINAL_BUFFER_CHARS = 16_384;
const MAX_USER_CODE_LENGTH = 256;

const decodeSignInUrl = Schema.decodeUnknownOption(SignInUrl);

export type KimiParsedLoginInteraction =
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

const KIMI_CODE_PATTERNS = [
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
  for (const pattern of KIMI_CODE_PATTERNS) {
    const match = pattern.exec(cleanText);
    const code = match?.[1]?.trim();
    if (code && code.length > 0 && code.length <= MAX_USER_CODE_LENGTH) {
      return code;
    }
  }
  return undefined;
}

export function parseKimiLoginInteraction(raw: string): KimiParsedLoginInteraction | undefined {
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
    candidates.find((candidate) => /authorize|device|oauth|login/i.test(candidate)) ??
    candidates[candidates.length - 1];
  if (url === undefined) return undefined;

  const userCode = extractUserCodeFromText(clean) ?? extractUserCodeFromUrl(url);
  if (userCode !== undefined) {
    return { kind: "deviceCode", url, userCode };
  }
  return { kind: "browser", url };
}

export function classifyKimiLoginFailure(rawOutput: string): string {
  const clean = normalizeOutput(rawOutput);
  if (/access[_\s-]?denied/i.test(clean)) {
    return "Kimi Code sign-in was declined in the browser.";
  }
  if (/login cancelled|canceled|cancelled/i.test(clean)) {
    return "Kimi Code sign-in was cancelled.";
  }
  if (/expired|timed out|timeout/i.test(clean)) {
    return "Kimi Code sign-in expired. Start sign-in again.";
  }
  if (/invalid\s+--region/i.test(clean)) {
    return "Selected Kimi Code sign-in region is not supported by this CLI version.";
  }
  if (/enotfound|econnrefused|network|fetch failed|unable to connect/i.test(clean)) {
    return "Could not reach Kimi Code to complete sign-in. Check your network connection and try again.";
  }
  return "Kimi Code sign-in failed. Start sign-in again.";
}

export function parseKimiRegionValue(raw: string | undefined): KimiLoginRegion | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "mainland-cn" || normalized === "cn") return KIMI_AUTH_METHOD_MAINLAND_CN;
  if (normalized === "global" || normalized === "intl" || normalized === "en") {
    return KIMI_AUTH_METHOD_GLOBAL;
  }
  return undefined;
}

export function resolveKimiEffectiveHomeDir(input: {
  readonly settings: Pick<KimiSettings, "homeDir">;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory: string;
}): string {
  const configuredHomeDir = resolveKimiHomeDir(input.settings, input.environment);
  if (configuredHomeDir !== undefined) {
    return expandHomePath(configuredHomeDir, input.homeDirectory);
  }
  const baseHome =
    input.environment.HOME?.trim() || input.environment.USERPROFILE?.trim() || input.homeDirectory;
  return expandHomePath("~/.kimi-code", baseHome);
}

export const resolveKimiDefaultRegion = Effect.fn("KimiAuth.resolveDefaultRegion")(
  function* (input: {
    readonly settings: Pick<KimiSettings, "homeDir">;
    readonly environment: NodeJS.ProcessEnv;
    readonly homeDirectory: string;
  }): Effect.fn.Return<KimiLoginRegion, never, FileSystem.FileSystem | Path.Path> {
    const envRegion =
      parseKimiRegionValue(input.environment.KIMI_CODE_REGION) ??
      parseKimiRegionValue(input.environment.KIMI_REGION);
    if (envRegion !== undefined) return envRegion;

    const envOAuthHost =
      input.environment.KIMI_CODE_OAUTH_HOST?.trim().toLowerCase() ??
      input.environment.KIMI_OAUTH_HOST?.trim().toLowerCase();
    if (envOAuthHost) {
      if (envOAuthHost.includes("kimi.ai")) return KIMI_AUTH_METHOD_GLOBAL;
      if (envOAuthHost.includes("kimi.com")) return KIMI_AUTH_METHOD_MAINLAND_CN;
    }

    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const effectiveHomeDir = resolveKimiEffectiveHomeDir(input);
    const markerText = yield* fs
      .readFileString(path.join(effectiveHomeDir, "region"))
      .pipe(Effect.orElseSucceed(() => undefined));
    const markerRegion = parseKimiRegionValue(markerText);
    return markerRegion ?? KIMI_AUTH_METHOD_MAINLAND_CN;
  },
);

function resolveKimiLoginRegion(methodId: string): KimiLoginRegion | undefined {
  if (methodId === KIMI_AUTH_METHOD_MAINLAND_CN || methodId === KIMI_AUTH_METHOD_GLOBAL) {
    return methodId;
  }
  return undefined;
}

const logoutKimiViaServer = Effect.fn("KimiAuth.logoutViaServer")(function* (input: {
  readonly settings: KimiSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly timeoutMs: number;
}) {
  const serverUrl = resolveKimiServerUrl(input.settings);
  const serverToken = resolveKimiServerToken(input.settings);
  const resolvedLaunchArgs =
    serverUrl === undefined
      ? resolveKimiLaunchArgs(input.settings.launchArgs)
      : ({ ok: true, args: [] } as const);
  if (!resolvedLaunchArgs.ok) {
    return yield* new KimiServerError({
      operation: "launch",
      detail: resolvedLaunchArgs.message,
    });
  }

  const client = yield* makeKimiServerClient({
    ...(serverUrl !== undefined ? { serverUrl, serverToken } : {}),
    binaryPath: resolveKimiBinaryPath(input.settings),
    env: input.environment,
    cwd: input.cwd,
    launchArgs: resolvedLaunchArgs.args,
    startupTimeoutMs: input.timeoutMs,
    requestTimeoutMs: input.timeoutMs,
  });
  yield* client.logoutOAuth(undefined, input.timeoutMs);
  if (client.managed) {
    yield* client.shutdown(1_000);
  }
}, Effect.scoped);

const removeLocalKimiOAuthFiles = Effect.fn("KimiAuth.removeLocalOAuthFiles")(function* (
  kimiHomeDir: string,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targets = [
    path.join(kimiHomeDir, "credentials", "kimi-code.json"),
    path.join(kimiHomeDir, "oauth", "kimi-code"),
  ];
  let removedAny = false;
  for (const target of targets) {
    const exists = yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false));
    if (!exists) continue;
    const removed = yield* fs.remove(target, { force: true }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (removed) removedAny = true;
  }
  return removedAny;
});

export interface KimiAuth {
  readonly controller: ProviderAuthController;
  readonly usesApiKey: boolean;
  readonly effectiveHomeDir: string;
}

export interface KimiAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: KimiSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeDirectory: string;
  readonly cwd: string;
  readonly credentialBindingKey: string;
  readonly onChanged: (signedIn: boolean) => Effect.Effect<void, ProviderSetupError>;
  readonly apiKeySource?: KimiApiKeySource | undefined;
  readonly terminalFallbackDelayMs?: number;
  readonly logoutTimeoutMs?: number;
  readonly logoutViaServer?: Effect.Effect<
    void,
    KimiServerError | KimiServerTimeoutError | ProviderSetupError
  >;
}

export const makeKimiAuth = Effect.fn("makeKimiAuth")(function* (options: KimiAuthOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const hasApiKeyEnv =
    platform === "win32"
      ? Object.entries(options.environment).some(
          ([key, value]) => key.toUpperCase() === KIMI_API_KEY_ENV_VAR && Boolean(value?.trim()),
        )
      : Boolean(options.environment[KIMI_API_KEY_ENV_VAR]?.trim());
  const configuredHomeDir = resolveKimiHomeDir(options.settings, options.environment);
  const effectiveHomeDir = resolveKimiEffectiveHomeDir({
    settings: options.settings,
    environment: options.environment,
    homeDirectory: options.homeDirectory,
  });
  const kimiEnv = buildKimiEnvironment(
    { homeDir: configuredHomeDir !== undefined ? effectiveHomeDir : "" },
    options.environment,
  );
  const terminalFallbackDelayMs =
    options.terminalFallbackDelayMs ?? KIMI_TERMINAL_FALLBACK_DELAY_MS;
  const logoutTimeoutMs = options.logoutTimeoutMs ?? KIMI_LOGOUT_TIMEOUT_MS;

  const defaultRegion = yield* resolveKimiDefaultRegion({
    settings: options.settings,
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

  const authenticate = Effect.fn("KimiAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (!options.settings.enabled) {
      return yield* failure("start", "Enable Kimi Code before signing in.");
    }
    if (hasApiKeyEnv) {
      return yield* failure(
        "start",
        options.apiKeySource === "host-env"
          ? `${KIMI_API_KEY_ENV_VAR} is inherited from the host environment. Disable "Inherit host KIMI_API_KEY" or unset ${KIMI_API_KEY_ENV_VAR} before using browser sign-in.`
          : `Remove ${KIMI_API_KEY_ENV_VAR} from this provider's environment before using browser sign-in.`,
      );
    }

    const region = resolveKimiLoginRegion(methodId);
    if (region === undefined) {
      return yield* failure("start", "The provider did not advertise this sign-in method.");
    }

    yield* fileSystem.makeDirectory(options.cwd, { recursive: true }).pipe(Effect.ignore);
    const binaryPath = resolveKimiBinaryPath(options.settings);
    const spawnCommand = yield* resolveSpawnCommand(binaryPath, ["login", "--region", region], {
      env: kimiEnv,
    }).pipe(
      Effect.mapError((cause) =>
        failure("start", "Could not resolve the Kimi Code CLI command.", cause),
      ),
    );

    const scope = yield* Scope.Scope;
    const child = yield* spawner
      .spawn(
        ChildProcess.make(spawnCommand.command, [...spawnCommand.args], {
          cwd: options.cwd,
          env: kimiEnv,
          extendEnv: false,
          shell: spawnCommand.shell,
          stdin: { stream: "pipe", endOnDone: false },
          forceKillAfter: "1 second",
        }),
      )
      .pipe(
        Effect.mapError((cause) => failure("start", "Could not start Kimi Code sign-in.", cause)),
      );

    let childExited = false;
    yield* Scope.addFinalizer(
      scope,
      Effect.suspend(() => (childExited ? Effect.void : child.kill().pipe(Effect.ignore))).pipe(
        Effect.uninterruptible,
      ),
    );

    const stdinLock = yield* Semaphore.make(1);
    const encoder = new TextEncoder();
    const interactionLock = yield* Semaphore.make(1);
    let accumulated = "";
    let terminalOutput = "";
    let terminalOffset = 0;
    let publishedKind: "none" | "terminal" | "browser" | "deviceCode" = "none";
    let lastInteractionKey: string | undefined;

    const publishTerminal = () =>
      context.setInteraction(
        {
          type: "terminal",
          id: `${context.flowId}:terminal`,
          output: terminalOutput,
          outputOffset: terminalOffset,
        },
        (response) =>
          response.type === "terminal" && response.data.length > 0
            ? stdinLock.withPermit(
                Stream.succeed(encoder.encode(response.data)).pipe(
                  Stream.run(child.stdin),
                  Effect.mapError((cause) =>
                    failure(
                      "respond",
                      "The provider sign-in terminal is no longer available.",
                      cause,
                    ),
                  ),
                ),
              )
            : Effect.void,
      );

    const handleChunk = (chunk: string) =>
      interactionLock.withPermit(
        Effect.gen(function* () {
          accumulated = (accumulated + chunk).slice(-MAX_PARSE_BUFFER_CHARS);
          terminalOffset += chunk.length;
          terminalOutput = (terminalOutput + chunk).slice(-MAX_TERMINAL_BUFFER_CHARS);

          const parsed = parseKimiLoginInteraction(accumulated);
          if (parsed !== undefined) {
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
            return;
          }

          if (publishedKind === "terminal") {
            yield* publishTerminal();
          }
        }),
      );

    const fallbackFiber = yield* Effect.sleep(Duration.millis(terminalFallbackDelayMs)).pipe(
      Effect.andThen(
        interactionLock.withPermit(
          Effect.gen(function* () {
            if (childExited || publishedKind !== "none") return;
            if (normalizeOutput(terminalOutput).trim().length === 0) return;
            publishedKind = "terminal";
            yield* publishTerminal();
          }),
        ),
      ),
      Effect.forkScoped,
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
      Effect.mapError((cause) => failure("start", "Kimi Code sign-in exited unexpectedly.", cause)),
    );
    yield* Fiber.interrupt(fallbackFiber);
    yield* Effect.all([Fiber.await(stdoutFiber), Fiber.await(stderrFiber)], {
      concurrency: "unbounded",
      discard: true,
    });

    if (exitCode !== 0) {
      return yield* failure("start", classifyKimiLoginFailure(accumulated));
    }

    yield* context.verifying;
    yield* options.onChanged(true);
  });

  const logout = Effect.gen(function* () {
    if (hasApiKeyEnv) {
      return yield* failure(
        "logout",
        options.apiKeySource === "host-env"
          ? `${KIMI_API_KEY_ENV_VAR} is inherited from the host environment. Disable "Inherit host KIMI_API_KEY" or unset ${KIMI_API_KEY_ENV_VAR} to disconnect it.`
          : `Remove ${KIMI_API_KEY_ENV_VAR} from this provider's environment to disconnect it.`,
      );
    }

    yield* fileSystem.makeDirectory(options.cwd, { recursive: true }).pipe(Effect.ignore);
    const serverLogout =
      options.logoutViaServer ??
      logoutKimiViaServer({
        settings: options.settings,
        environment: kimiEnv,
        cwd: options.cwd,
        timeoutMs: logoutTimeoutMs,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

    const logoutExit = yield* serverLogout.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(logoutTimeoutMs),
        orElse: () => Effect.fail(failure("logout", "Kimi Code sign-out timed out. Try again.")),
      }),
      Effect.exit,
    );

    if (Exit.isFailure(logoutExit)) {
      const serverUrl = resolveKimiServerUrl(options.settings);
      const removedLocal =
        serverUrl === undefined
          ? yield* removeLocalKimiOAuthFiles(effectiveHomeDir).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, pathService),
            )
          : false;
      if (!removedLocal) {
        return yield* failure("logout", "Could not sign out of Kimi Code. Try again.");
      }
    }

    yield* options.onChanged(false);
    return "Signed out of Kimi Code.";
  });

  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: options.credentialBindingKey },
    methods: Effect.succeed(KIMI_AUTH_METHODS),
    defaultMethodId: defaultRegion,
    authenticate,
    logout,
  });

  return {
    controller,
    usesApiKey: hasApiKeyEnv,
    effectiveHomeDir,
  } satisfies KimiAuth;
});
