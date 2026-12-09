import * as NodeUtil from "node:util";
import {
  ProviderSetupError,
  SignInUrl,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { STEP_API_KEY_ENV_VAR, type StepSettings } from "../settings.ts";
import { mergeStepLaunchEnvironment, resolveStepLaunchTarget } from "./rpc.ts";
import { runStepCliCommand } from "./status.ts";

const STEP_LOGIN_PTY_COLS = 240;
const STEP_LOGIN_PTY_ROWS = 30;
const STEP_LOGOUT_TIMEOUT = Duration.seconds(30);
const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);
const MAX_BUFFER_CHARS = 32_768;

const decodeSignInUrl = Schema.decodeUnknownOption(SignInUrl);
const isSetupError = Schema.is(ProviderSetupError);

export const STEP_AUTH_METHOD_CN = "step_plan";
export const STEP_AUTH_METHOD_OVERSEA = "step_plan_oversea";

export const STEP_AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: STEP_AUTH_METHOD_CN,
    name: "Step Plan (CN)",
    description: "Sign in with Step Plan (platform.stepfun.com)",
    type: "agent",
  },
  {
    id: STEP_AUTH_METHOD_OVERSEA,
    name: "Step Plan (Global)",
    description: "Sign in with Step Plan Oversea (platform.stepfun.ai)",
    type: "agent",
  },
];

export type StepParsedSignInInteraction =
  | { readonly kind: "browser"; readonly url: string }
  | { readonly kind: "deviceCode"; readonly url: string; readonly userCode: string };

function normalizeTerminalOutput(raw: string): string {
  return NodeUtil.stripVTControlCharacters(raw).replace(/\r\n/g, "\n");
}

function visibleLines(raw: string): ReadonlyArray<string> {
  return normalizeTerminalOutput(raw)
    .split("\n")
    .map((line) => {
      const lastCr = line.lastIndexOf("\r");
      return (lastCr >= 0 ? line.slice(lastCr + 1) : line).trim();
    });
}

function trimUrlTrailingPunctuation(candidate: string): string {
  return candidate.replace(/[.,;:!?)\]>'"]+$/u, "");
}

function isStepMenuInformationalUrl(url: URL): boolean {
  const pathname = url.pathname.replace(/\/+$/u, "").toLowerCase();
  return (
    pathname === "/step-plan" ||
    pathname === "/interface-key" ||
    pathname.startsWith("/interface-")
  );
}

function normalizeValidSignInUrl(candidate: string): string | undefined {
  const cleaned = trimUrlTrailingPunctuation(candidate.trim());
  const decoded = decodeSignInUrl(cleaned);
  if (Option.isNone(decoded)) return undefined;
  try {
    const parsed = new URL(decoded.value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (isStepMenuInformationalUrl(parsed)) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

const URL_CONTINUATION_LINE = /^[A-Za-z0-9._~%+-]{1,128}$/u;
const NON_CONTINUATION_WORDS = new Set(["esc", "cancel", "quit", "back", "enter"]);

function extractCandidateUrls(lines: ReadonlyArray<string>): ReadonlyArray<string> {
  const urls: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const matches = line.matchAll(/https?:\/\/[^\s"'<>]+/gi);
    for (const match of matches) {
      let candidate = match[0];
      const matchEnd = (match.index ?? 0) + candidate.length;
      // Reconstruct wrapped URLs when a narrow PTY wraps a query parameter onto the next line.
      if (matchEnd === line.length && (candidate.includes("?") || candidate.length >= 60)) {
        let nextIndex = i + 1;
        while (nextIndex < lines.length) {
          const nextLine = lines[nextIndex] ?? "";
          if (
            nextLine.length === 0 ||
            nextLine.startsWith("http://") ||
            nextLine.startsWith("https://") ||
            NON_CONTINUATION_WORDS.has(nextLine.toLowerCase()) ||
            !URL_CONTINUATION_LINE.test(nextLine)
          ) {
            break;
          }
          candidate += nextLine;
          nextIndex += 1;
        }
      }
      const valid = normalizeValidSignInUrl(candidate);
      if (valid !== undefined) {
        urls.push(valid);
      }
    }
  }
  return urls;
}

const DEVICE_CODE_PATTERNS = [
  /(?:user[_\s-]?code|verification\s+code|enter\s+code|one-time\s+code)\s*[:=]\s*([A-Z0-9]{3,8}(?:-[A-Z0-9]{3,8})+|[A-Z0-9]{6,12})\b/i,
  /\bcode\s+([A-Z0-9]{4}-[A-Z0-9]{4})\b/i,
] as const;

function extractDeviceUserCode(text: string): string | undefined {
  for (const pattern of DEVICE_CODE_PATTERNS) {
    const match = pattern.exec(text);
    const code = match?.[1]?.trim();
    if (code && code.length > 0 && code.length <= 256) {
      return code;
    }
  }
  return undefined;
}

export function isStepLoginMenuPrompt(raw: string): boolean {
  const clean = normalizeTerminalOutput(raw);
  return /Select a login method/i.test(clean);
}

export function isStepPlanRequiredPrompt(raw: string): boolean {
  const clean = normalizeTerminalOutput(raw);
  return /No active Step Plan subscription/i.test(clean);
}

const STEP_CONTINUE_IN_BROWSER_MARKER = /Continue sign-in in your browser/i;
const STEP_AUTH_URL_SIGNAL = /cli-login|flow_id=|oauth|authorize|device/i;

export function parseStepLoginInteraction(raw: string): StepParsedSignInInteraction | undefined {
  const clean = normalizeTerminalOutput(raw);
  const markerMatch = STEP_CONTINUE_IN_BROWSER_MARKER.exec(clean);
  const hasMenuPrompt = isStepLoginMenuPrompt(clean);

  // While the onboarding menu is displayed, ignore menu links until the browser login screen renders
  // (unless an explicit OAuth/device-flow URL has already been emitted).
  const scanSource =
    markerMatch !== null ? clean.slice(markerMatch.index + markerMatch[0].length) : clean;
  const lines = visibleLines(scanSource);
  const candidates = extractCandidateUrls(lines);
  if (candidates.length === 0) return undefined;

  const preferred =
    candidates.find((url) => STEP_AUTH_URL_SIGNAL.test(url)) ??
    (hasMenuPrompt && markerMatch === null ? undefined : candidates[candidates.length - 1]);
  if (preferred === undefined) return undefined;

  const userCode = extractDeviceUserCode(scanSource);
  if (userCode !== undefined) {
    return { kind: "deviceCode", url: preferred, userCode };
  }
  return { kind: "browser", url: preferred };
}

function stepMenuSelectionKey(methodId: string): string {
  return methodId === STEP_AUTH_METHOD_OVERSEA ? "2" : "1";
}

function classifyStepLoginFailure(rawOutput: string): string {
  const clean = normalizeTerminalOutput(rawOutput);
  if (/needs an interactive terminal/i.test(clean)) {
    return "Step Code sign-in requires an interactive terminal (PTY) on this environment.";
  }
  if (/No active Step Plan subscription/i.test(clean)) {
    return "No active Step Plan subscription or usable top-up credits were found for this account.";
  }
  if (/timed out/i.test(clean)) {
    return "Step Code sign-in timed out. Start sign-in again.";
  }
  if (/cancelled|canceled/i.test(clean)) {
    return "Step Code sign-in was cancelled.";
  }
  return "Step Code sign-in failed. Start sign-in again.";
}

const terminateProcessGroup = Effect.fn("StepAuth.terminateProcessGroup")(function* (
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

export interface StepAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: StepSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly credentialBindingKey: string;
  readonly onChanged: (signedIn: boolean) => Effect.Effect<void, ProviderSetupError>;
}

export const makeStepAuth = Effect.fn("makeStepAuth")(function* (options: StepAuthOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  const hasApiKeyEnv = Boolean(options.environment[STEP_API_KEY_ENV_VAR]?.trim());

  const failure = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const publishInteraction = (
    context: ProviderAuthFlow.ProviderAuthFlowContext,
    parsed: StepParsedSignInInteraction,
  ) =>
    parsed.kind === "deviceCode"
      ? context.setInteraction({
          type: "deviceCode",
          id: context.flowId,
          url: parsed.url,
          userCode: parsed.userCode,
        })
      : context.setInteraction({
          type: "browser",
          id: context.flowId,
          url: parsed.url,
          requiresConsent: false,
        });

  const runPtyLogin = Effect.fn("StepAuth.runPtyLogin")(function* (
    ptyAdapter: PtyAdapter.PtyAdapter["Service"],
    command: string,
    args: ReadonlyArray<string>,
    env: NodeJS.ProcessEnv,
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const exited = yield* Deferred.make<number>();
    const chunks = yield* Queue.unbounded<string>();
    const ptyProcess = yield* ptyAdapter
      .spawn({
        shell: command,
        args: [...args],
        cwd: options.cwd,
        cols: STEP_LOGIN_PTY_COLS,
        rows: STEP_LOGIN_PTY_ROWS,
        env,
      })
      .pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not start Step Code sign-in.", cause),
        ),
      );

    let accumulated = "";
    const detachData = ptyProcess.onData((data) => {
      accumulated = (accumulated + data).slice(-MAX_BUFFER_CHARS);
      Queue.offerUnsafe(chunks, data);
    });
    const detachExit = ptyProcess.onExit(({ exitCode }) => {
      Deferred.doneUnsafe(exited, Effect.succeed(exitCode));
    });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        detachData();
        detachExit();
        try {
          ptyProcess.kill();
        } catch {}
      }),
    );

    let sentChoice = false;
    let lastInteractionKey: string | undefined;
    let planRequiredDetected = false;

    const writePty = (data: string) =>
      Effect.sync(() => {
        try {
          ptyProcess.write(data);
        } catch {}
      });

    yield* Queue.take(chunks).pipe(
      Effect.flatMap(() =>
        Effect.gen(function* () {
          if (!sentChoice && isStepLoginMenuPrompt(accumulated)) {
            sentChoice = true;
            yield* writePty(stepMenuSelectionKey(methodId));
          }

          if (!planRequiredDetected && isStepPlanRequiredPrompt(accumulated)) {
            planRequiredDetected = true;
            yield* writePty("q");
            return;
          }

          const parsed = parseStepLoginInteraction(accumulated);
          if (parsed !== undefined) {
            const key =
              parsed.kind === "deviceCode" ? `${parsed.url}#${parsed.userCode}` : parsed.url;
            if (key !== lastInteractionKey) {
              lastInteractionKey = key;
              yield* publishInteraction(context, parsed);
            }
          }
        }),
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    const exitCode = yield* Deferred.await(exited);
    if (planRequiredDetected || isStepPlanRequiredPrompt(accumulated)) {
      return yield* failure("start", classifyStepLoginFailure(accumulated));
    }
    if (exitCode !== 0) {
      return yield* failure("start", classifyStepLoginFailure(accumulated));
    }
  });

  const runSubprocessLogin = Effect.fn("StepAuth.runSubprocessLogin")(function* (
    command: string,
    args: ReadonlyArray<string>,
    shell: boolean,
    env: NodeJS.ProcessEnv,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const scope = yield* Scope.Scope;
    const child = yield* spawner
      .spawn(
        ChildProcess.make(command, [...args], {
          cwd: options.cwd,
          env,
          extendEnv: false,
          shell,
          detached: platform !== "win32",
          stdin: { stream: "pipe", endOnDone: false },
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          failure("start", "Could not start Step Code sign-in.", cause),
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
    let lastInteractionKey: string | undefined;

    const handleChunk = Effect.fnUntraced(function* (chunk: string) {
      accumulated = (accumulated + chunk).slice(-MAX_BUFFER_CHARS);
      const parsed = parseStepLoginInteraction(accumulated);
      if (parsed !== undefined) {
        const key =
          parsed.kind === "deviceCode" ? `${parsed.url}#${parsed.userCode}` : parsed.url;
        if (key !== lastInteractionKey) {
          lastInteractionKey = key;
          yield* publishInteraction(context, parsed);
        }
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
      Effect.mapError((cause) => failure("start", "Step Code sign-in exited unexpectedly.", cause)),
    );
    yield* Effect.all([Fiber.await(stdoutFiber), Fiber.await(stderrFiber)], {
      concurrency: "unbounded",
      discard: true,
    });

    if (exitCode !== 0) {
      return yield* failure("start", classifyStepLoginFailure(accumulated));
    }
  });

  const authenticate = Effect.fn("StepAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (!options.settings.enabled) {
      return yield* failure("start", "Enable Step Code before signing in.");
    }
    if (hasApiKeyEnv) {
      return yield* failure(
        "start",
        `Remove ${STEP_API_KEY_ENV_VAR} from this provider's environment before using browser sign-in.`,
      );
    }

    yield* fileSystem.makeDirectory(options.cwd, { recursive: true }).pipe(Effect.ignore);

    const target = yield* resolveStepLaunchTarget(options.settings, options.environment).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const env = mergeStepLaunchEnvironment(options.environment, target.envOverrides);
    const spawnCommand = yield* resolveSpawnCommand(
      target.command,
      [...target.prefixArgs, "login", "--no-browser"],
      { env },
    ).pipe(
      Effect.mapError((cause) =>
        failure("start", "Could not resolve the Step Code CLI command.", cause),
      ),
    );

    if (Option.isSome(pty)) {
      yield* runPtyLogin(
        pty.value,
        spawnCommand.command,
        spawnCommand.args,
        env,
        methodId,
        context,
      );
    } else {
      yield* runSubprocessLogin(
        spawnCommand.command,
        spawnCommand.args,
        spawnCommand.shell,
        env,
        context,
      );
    }

    yield* context.verifying;
    yield* options.onChanged(true);
  });

  const logout = Effect.gen(function* () {
    if (hasApiKeyEnv) {
      return yield* failure(
        "logout",
        `Remove ${STEP_API_KEY_ENV_VAR} from this provider's environment to disconnect it.`,
      );
    }

    yield* fileSystem.makeDirectory(options.cwd, { recursive: true }).pipe(Effect.ignore);

    const target = yield* resolveStepLaunchTarget(options.settings, options.environment).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const result = yield* runStepCliCommand(target, ["logout"], options.environment, options.cwd).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.timeoutOrElse({
        duration: STEP_LOGOUT_TIMEOUT,
        orElse: () =>
          Effect.fail(failure("logout", "Step Code sign-out timed out. Try again.")),
      }),
      Effect.mapError((cause) =>
        isSetupError(cause)
          ? cause
          : failure("logout", "Could not sign out of Step Code. Try again.", cause),
      ),
    );
    if (result.code !== 0) {
      return yield* failure("logout", "Step Code sign-out failed. Try again.");
    }
    if (/account session could not be removed/i.test(result.stderr)) {
      return yield* failure(
        "logout",
        "Step Code could not remove the stored account session. Try signing out again.",
      );
    }

    yield* options.onChanged(false);
    return "Signed out of Step Code.";
  });

  const controller = yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: { owner: "provider", key: options.credentialBindingKey },
    methods: Effect.succeed(STEP_AUTH_METHODS),
    defaultMethodId: STEP_AUTH_METHOD_CN,
    authenticate,
    logout,
  });

  return {
    controller,
    usesApiKey: hasApiKeyEnv,
  };
});
