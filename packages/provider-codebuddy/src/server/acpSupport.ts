import {
  ProviderDriverKind,
  type ProviderApprovalOption,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@n1code/contracts";
import * as AcpSessionRuntime from "@n1code/provider-acp/server/AcpSessionRuntime";
import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@n1code/provider-acp/server/clientPolicy";
import * as ProviderAdapter from "@n1code/provider-core/server/ProviderAdapter";
import * as HostProcess from "@n1code/shared/HostProcess";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  CODEBUDDY_CONFIG_DIR_ENV_VAR,
  CODEBUDDY_DEFAULT_BINARY,
  WORKBUDDY_CONFIG_DIR_ENV_VAR,
  WORKBUDDY_MACOS_BUNDLED_CLI,
  resolveCodebuddyConfigDir,
  resolveCodebuddyLaunchArgs,
  type CodebuddyLaunchArgsResolution,
  type CodebuddySettings,
} from "../settings.ts";

/** CodeBuddy / WorkBuddy ACP session config option ids advertised by `session/new`. */
export const CODEBUDDY_MODE_CONFIG_ID = "mode";
export const CODEBUDDY_MODEL_CONFIG_ID = "model";
export const CODEBUDDY_THOUGHT_LEVEL_CONFIG_ID = "thought_level";

export const CODEBUDDY_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

export function codebuddyModeValue(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
}): "default" | "acceptEdits" | "plan" | "auto" | "bypassPermissions" {
  if (policy.interactionMode === "plan") {
    return "plan";
  }
  if (policy.approvalPolicy !== undefined || policy.sandboxPolicy !== undefined) {
    return "default";
  }
  switch (policy.runtimeMode) {
    case "full-access":
      return "bypassPermissions";
    case "auto":
      return "auto";
    case "auto-accept-edits":
      return "acceptEdits";
    case "approval-required":
      return "default";
  }
}

export interface CodebuddyLaunchTarget {
  readonly binaryPath: string;
  readonly isWorkbuddyLiteBundle: boolean;
  readonly envOverrides: Readonly<Record<string, string>>;
}

const checkIsWorkbuddyLiteBundle = Effect.fn("CodebuddyAcpSupport.checkIsWorkbuddyLiteBundle")(
  function* (
    binaryPath: string,
  ): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (binaryPath.endsWith("codebuddy-lite-wb.mjs")) return true;
    const distDir = path.resolve(path.dirname(binaryPath), "..", "dist");
    const hasLiteWb = yield* fs
      .exists(path.join(distDir, "codebuddy-lite-wb.mjs"))
      .pipe(Effect.orElseSucceed(() => false));
    if (!hasLiteWb) return false;
    const hasFullOrHeadless = yield* Effect.all([
      fs.exists(path.join(distDir, "codebuddy.js")).pipe(Effect.orElseSucceed(() => false)),
      fs
        .exists(path.join(distDir, "codebuddy-headless.js"))
        .pipe(Effect.orElseSucceed(() => false)),
    ]).pipe(Effect.map(([full, headless]) => full || headless));
    return !hasFullOrHeadless;
  },
);

/**
 * Resolves the CodeBuddy / WorkBuddy CLI executable. Checks an explicit `settings.binaryPath`
 * first, then `PATH`, then common standalone install paths, then the installed macOS WorkBuddy
 * Desktop bundle (`/Applications/WorkBuddy.app/.../cli/bin/codebuddy`).
 */
export const resolveCodebuddyLaunchTarget = Effect.fn("CodebuddyAcpSupport.resolveLaunchTarget")(
  function* (
    settings: Pick<CodebuddySettings, "binaryPath"> | null | undefined,
    environment: NodeJS.ProcessEnv = process.env,
    homeDirectory?: string,
  ): Effect.fn.Return<CodebuddyLaunchTarget, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const isWindows = platform === "win32";
    const isMac = platform === "darwin";

    const resolvedHome =
      homeDirectory?.trim() ||
      environment.HOME?.trim() ||
      environment.USERPROFILE?.trim() ||
      (yield* HostProcess.HomeDirectory);

    const finalize = Effect.fnUntraced(function* (binaryPath: string) {
      const isWorkbuddyLiteBundle = yield* checkIsWorkbuddyLiteBundle(binaryPath);
      const explicitConfigDir = resolveCodebuddyConfigDir(environment);
      const envOverrides: Record<string, string> = {
        DISABLE_AUTOUPDATER: "1",
      };
      if (isWorkbuddyLiteBundle) {
        envOverrides["CODEBUDDY_FORCE_LITE_WB_BUNDLE"] = "1";
        envOverrides["CODEBUDDY_FORCE_HEADLESS_BUNDLE"] = "1";
        if (explicitConfigDir === undefined && resolvedHome) {
          const wbDir = path.join(resolvedHome, ".workbuddy");
          envOverrides[CODEBUDDY_CONFIG_DIR_ENV_VAR] = wbDir;
          envOverrides[WORKBUDDY_CONFIG_DIR_ENV_VAR] = wbDir;
        }
      }
      return {
        binaryPath,
        isWorkbuddyLiteBundle,
        envOverrides,
      } satisfies CodebuddyLaunchTarget;
    });

    const configured = settings?.binaryPath?.trim();
    if (
      configured &&
      configured.length > 0 &&
      configured !== CODEBUDDY_DEFAULT_BINARY &&
      configured !== "codebuddy.exe"
    ) {
      return yield* finalize(configured);
    }

    const candidateNames = isWindows
      ? [
          `${CODEBUDDY_DEFAULT_BINARY}.cmd`,
          `${CODEBUDDY_DEFAULT_BINARY}.exe`,
          CODEBUDDY_DEFAULT_BINARY,
        ]
      : [CODEBUDDY_DEFAULT_BINARY];

    // 1. Check PATH
    const pathEnv = environment.PATH ?? environment.Path ?? environment.path ?? "";
    const pathDelimiter = isWindows ? ";" : ":";
    for (const dir of pathEnv.split(pathDelimiter)) {
      const trimmed = dir.trim();
      if (trimmed.length === 0) continue;
      for (const name of candidateNames) {
        const candidate = path.join(trimmed, name);
        if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
          return yield* finalize(candidate);
        }
      }
    }

    // 2. Common standalone install locations
    const standaloneCandidates = isWindows
      ? [
          path.join(resolvedHome, ".codebuddy", "bin", "codebuddy.exe"),
          path.join(resolvedHome, ".local", "bin", "codebuddy.exe"),
        ]
      : [
          path.join(resolvedHome, ".codebuddy", "bin", "codebuddy"),
          path.join(resolvedHome, ".local", "bin", "codebuddy"),
          "/opt/homebrew/bin/codebuddy",
          "/usr/local/bin/codebuddy",
        ];
    for (const candidate of standaloneCandidates) {
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        return yield* finalize(candidate);
      }
    }

    // 3. Bundled WorkBuddy Desktop CLI on macOS
    if (isMac) {
      const appCandidates = [
        WORKBUDDY_MACOS_BUNDLED_CLI,
        path.join(
          resolvedHome,
          "Applications",
          "WorkBuddy.app",
          "Contents",
          "Resources",
          "app.asar.unpacked",
          "cli",
          "bin",
          "codebuddy",
        ),
      ];
      for (const candidate of appCandidates) {
        if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
          return yield* finalize(candidate);
        }
      }
    }

    return yield* finalize(CODEBUDDY_DEFAULT_BINARY);
  },
);

export function buildCodebuddyAcpArgs(
  target: Pick<CodebuddyLaunchTarget, "isWorkbuddyLiteBundle">,
  extraArgs: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (target.isWorkbuddyLiteBundle) {
    // WorkBuddy's lite-wb bundle routes ACP stdio through ServerModeStrategy (`--serve --acp`).
    return [
      "--serve",
      "--acp",
      "--acp-transport",
      "stdio",
      "--port",
      "0",
      "--auth",
      "none",
      ...extraArgs,
    ];
  }
  return ["--acp", "--acp-transport", "stdio", ...extraArgs];
}

/**
 * Filters non-JSON banner lines (such as `--serve` HTTP server info) from CodeBuddy's stdout
 * stream so strict NDJSON JSON-RPC decoding in `effect-acp` receives only protocol frames.
 */
export const stripCodebuddyStdoutNoise: NonNullable<
  AcpSessionRuntime.AcpSessionRuntimeOptions["transformStdout"]
> = (stdout) =>
  stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((line) => line.trimStart().startsWith("{")),
    Stream.map((line) => `${line}\n`),
    Stream.encodeText,
  );

export function codebuddyApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  const has = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    request.options.some((option) => option.kind === kind && option.optionId.trim().length > 0);
  return [
    ...(has("allow_once") ? [{ decision: "accept", label: "Allow once" } as const] : []),
    ...(has("allow_always")
      ? [{ decision: "acceptForSession", label: "Allow for session" } as const]
      : []),
    ...(has("reject_once") ? [{ decision: "decline", label: "Deny" } as const] : []),
    { decision: "cancel", label: "Cancel" },
  ];
}

export function codebuddyPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  const disposition = acpPermissionDisposition(policy, request);
  const offersOnce = request.options.some(
    (option) => option.kind === "allow_once" && option.optionId.trim().length > 0,
  );
  return disposition === "allow" && !offersOnce ? "ask" : disposition;
}

type CodebuddyAcpRuntimeSettings = Pick<CodebuddySettings, "binaryPath" | "launchArgs">;

export interface CodebuddyAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn" | "transformStdout"
> {
  readonly settings: CodebuddyAcpRuntimeSettings | null | undefined;
  readonly environment?: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;
}

function hasUnclosedCliQuote(args: string): boolean {
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const char = args[index];
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      } else if (char === "\\" && quote === '"') {
        const next = args[index + 1];
        if (next !== undefined && ['"', "\\", "$", "`"].includes(next)) {
          index += 1;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === "\\") {
      const next = args[index + 1];
      if (next !== undefined && /[\s'"]/u.test(next)) {
        index += 1;
      }
    }
  }
  return quote !== undefined;
}

export function validateCodebuddyLaunchArgs(launchArgs: string): CodebuddyLaunchArgsResolution {
  if (hasUnclosedCliQuote(launchArgs)) {
    return {
      ok: false,
      message: "CodeBuddy launch arguments contain an unclosed quote.",
    };
  }
  return resolveCodebuddyLaunchArgs(launchArgs);
}

export const makeCodebuddyAcpRuntime = Effect.fn("CodebuddyAcpSupport.makeAcpRuntime")(function* (
  input: CodebuddyAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | SecureRandom.SecureRandom
  | Scope.Scope
> {
  const { settings, environment, homeDirectory, ...runtimeOptions } = input;
  const target = yield* resolveCodebuddyLaunchTarget(settings, environment, homeDirectory);
  const resolvedLaunch = validateCodebuddyLaunchArgs(settings?.launchArgs ?? "");
  if (!resolvedLaunch.ok) {
    return yield* new EffectAcpErrors.AcpSpawnError({
      command: target.binaryPath,
      cause: new ProviderAdapter.ProviderAdapterProtocolError({
        driver: ProviderDriverKind.make("codebuddy"),
        detail: resolvedLaunch.message,
      }),
    });
  }
  const spawnEnv: NodeJS.ProcessEnv = {
    ...(environment ?? process.env),
    ...target.envOverrides,
  };
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      transformStdout: stripCodebuddyStdoutNoise,
      spawn: {
        command: target.binaryPath,
        args: buildCodebuddyAcpArgs(target, resolvedLaunch.args),
        cwd: input.cwd,
        env: spawnEnv,
      },
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
