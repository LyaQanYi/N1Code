import type { ProviderApprovalOption, RuntimeMode } from "@t3tools/contracts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";

import {
  MINIMAX_DEFAULT_BINARY,
  resolveMinimaxLaunchArgs,
  type MinimaxSettings,
} from "../settings.ts";

/** MiniMax Code ACP session config option ids advertised by `mcode acp` (`session/new`). */
export const MINIMAX_PERMISSION_MODE_CONFIG_ID = "permissionMode";
export const MINIMAX_MODEL_CONFIG_ID = "model";
export const MINIMAX_EFFORT_CONFIG_ID = "thinkingEffort";

/**
 * MiniMax Code ACP offers `default` (Ask), `auto` (Auto), and `bypassPermissions` (Full access),
 * matching N1 Code's approval-required, auto, and full-access runtime modes.
 */
export const MINIMAX_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

export function minimaxPermissionModeValue(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
}): "default" | "auto" | "bypassPermissions" {
  if (policy.approvalPolicy !== undefined || policy.sandboxPolicy !== undefined) {
    return "default";
  }
  switch (policy.runtimeMode) {
    case "full-access":
      return "bypassPermissions";
    case "auto":
    case "auto-accept-edits":
      return "auto";
    case "approval-required":
      return "default";
  }
}

/**
 * Resolves the `mcode` binary path. Checks an explicit `settings.binaryPath` first, then `PATH`,
 * then the official installer's default location (`~/.minimax-code/bin/mcode`) so desktop launches
 * find `mcode` even when GUI shells do not inherit `~/.zshrc` PATH entries.
 */
export const resolveMinimaxBinaryPath = Effect.fn("MinimaxAcpSupport.resolveBinaryPath")(function* (
  settings: Pick<MinimaxSettings, "binaryPath"> | null | undefined,
  environment: NodeJS.ProcessEnv = process.env,
  homeDirectory?: string,
): Effect.fn.Return<string, never, FileSystem.FileSystem | Path.Path> {
  const configured = settings?.binaryPath?.trim();
  if (configured && configured.length > 0 && configured !== MINIMAX_DEFAULT_BINARY) {
    return configured;
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const isWindows = platform === "win32";
  const candidateNames = isWindows
    ? [`${MINIMAX_DEFAULT_BINARY}.cmd`, `${MINIMAX_DEFAULT_BINARY}.exe`, MINIMAX_DEFAULT_BINARY]
    : [MINIMAX_DEFAULT_BINARY];

  const pathEnv = environment.PATH ?? environment.Path ?? environment.path ?? "";
  const pathDelimiter = isWindows ? ";" : ":";
  for (const dir of pathEnv.split(pathDelimiter)) {
    const trimmed = dir.trim();
    if (trimmed.length === 0) continue;
    for (const name of candidateNames) {
      const candidate = path.join(trimmed, name);
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        return candidate;
      }
    }
  }

  const resolvedHome =
    homeDirectory?.trim() ||
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    (yield* HostProcess.HomeDirectory);
  if (resolvedHome) {
    for (const name of candidateNames) {
      const installerCandidate = path.join(resolvedHome, ".minimax-code", "bin", name);
      if (yield* fs.exists(installerCandidate).pipe(Effect.orElseSucceed(() => false))) {
        return installerCandidate;
      }
    }
  }

  return MINIMAX_DEFAULT_BINARY;
});

export function minimaxApprovalOptions(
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

export function minimaxPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  const disposition = acpPermissionDisposition(policy, request);
  const offersOnce = request.options.some(
    (option) => option.kind === "allow_once" && option.optionId.trim().length > 0,
  );
  return disposition === "allow" && !offersOnce ? "ask" : disposition;
}

type MinimaxAcpRuntimeSettings = Pick<MinimaxSettings, "binaryPath" | "launchArgs">;

export interface MinimaxAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly settings: MinimaxAcpRuntimeSettings | null | undefined;
  readonly environment?: NodeJS.ProcessEnv;
  readonly homeDirectory?: string;
}

export const makeMinimaxAcpRuntime = Effect.fn("MinimaxAcpSupport.makeMinimaxAcpRuntime")(
  function* (
    input: MinimaxAcpRuntimeInput,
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
    const command = yield* resolveMinimaxBinaryPath(settings, environment, homeDirectory);
    const resolvedLaunch = resolveMinimaxLaunchArgs(settings?.launchArgs ?? "");
    const extraArgs = resolvedLaunch.ok ? resolvedLaunch.args : [];
    const context = yield* Layer.build(
      AcpSessionRuntime.layer({
        ...runtimeOptions,
        spawn: {
          command,
          args: ["acp", ...extraArgs],
          cwd: input.cwd,
          ...(environment === undefined ? {} : { env: environment }),
        },
      }),
    );
    return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
  },
);
