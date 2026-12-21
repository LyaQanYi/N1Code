import { ProviderInstanceId, ThreadId } from "@n1code/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSession from "@n1code/provider-core/server/mcpSession";
import { routineSpan } from "@n1code/shared/observability";

export interface McpCredentialRequest {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  /** False omits the preview capability wherever the token is honored. Defaults to full access. */
  readonly browserToolsAvailable?: boolean;
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  readonly subagent?: boolean;
}

export interface McpIssuedCredential {
  readonly config: McpProviderSession.McpProviderSessionConfig;
}

export interface McpSessionRegistryShape {
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  readonly resolve: (
    rawToken: string,
  ) => Effect.Effect<McpInvocationContext.McpThreadInvocationScope | undefined>;
  readonly touch: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
}

export class McpSessionRegistry extends Context.Service<
  McpSessionRegistry,
  McpSessionRegistryShape
>()("@n1-code/cli/mcp/McpSessionRegistry") {}

interface AliveMark {
  readonly wallMs: number;
  readonly monotonicMs: number;
}

interface CredentialRecord {
  readonly tokenHash: string;
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  lastAlive: AliveMark;
  /** Set when a request finds the token idle; only `touch` clears it, whatever the clocks do. */
  expired: boolean;
  /** First mark at which this record became expired, used to bound retention by grace window. */
  expiredAt: AliveMark | undefined;
}

export interface McpSessionRegistryOptions {
  readonly livenessWindowMs?: number;
  /** How long an expired session remains revivable by a trusted `touch` before lazy eviction. */
  readonly expiredGraceWindowMs?: number;
  /** Minimum elapsed time before `resolve` writes back `lastAlive`. */
  readonly aliveUpdateThrottleMs?: number;
  /** Drives both the wall and monotonic readings. */
  readonly now?: () => number;
}

/**
 * `/mcp` is outside environment auth, so idle tokens stop authenticating.
 * Keep expired records for a bounded grace window so a trusted provider turn can
 * refresh the token its subprocess still holds; evict lazily once the grace window elapses.
 */
const DEFAULT_LIVENESS_WINDOW_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_EXPIRED_GRACE_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;
const DEFAULT_ALIVE_UPDATE_THROTTLE_MS = 60_000;

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const tokenFromBytes = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

// The larger elapsed reading wins: stepping the wall clock back cannot extend a token,
// and wall time that passes while the host sleeps still counts.
const idleMs = (since: AliveMark, now: AliveMark): number =>
  Math.max(now.wallMs - since.wallMs, now.monotonicMs - since.monotonicMs);

const getHttpMcpEndpointHost = (address: NetAddress.IpAddress): string =>
  NetAddress.isUnspecified(address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address));

const makeInspectableWithOptions = Effect.fn("McpSessionRegistry.make")(function* (
  options: McpSessionRegistryOptions = {},
) {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const httpServer = yield* HttpServer.HttpServer;
  const records = new Map<string, CredentialRecord>();
  const byThreadId = new Map<ThreadId, Set<string>>();
  let lastSweep: AliveMark | undefined;
  let lastAliveWrites = 0;
  const { now } = options;
  const currentAliveMark: Effect.Effect<AliveMark> = now
    ? Effect.sync(() => {
        const timestamp = now();
        return { wallMs: timestamp, monotonicMs: timestamp };
      })
    : Effect.all({
        wallMs: Clock.currentTimeMillis,
        monotonicMs: Clock.monotonicTimeNanos.pipe(
          Effect.map((nanos) => Number(nanos / 1_000_000n)),
        ),
      });
  const livenessWindowMs = options.livenessWindowMs ?? DEFAULT_LIVENESS_WINDOW_MS;
  const expiredGraceWindowMs = Math.max(
    0,
    options.expiredGraceWindowMs ?? DEFAULT_EXPIRED_GRACE_WINDOW_MS,
  );
  const aliveUpdateThrottleMs =
    options.aliveUpdateThrottleMs !== undefined
      ? Math.max(0, options.aliveUpdateThrottleMs)
      : Math.min(DEFAULT_ALIVE_UPDATE_THROTTLE_MS, Math.floor(livenessWindowMs / 4));
  const sweepIntervalMs = Math.max(
    1,
    Math.min(
      DEFAULT_ALIVE_UPDATE_THROTTLE_MS,
      expiredGraceWindowMs > 0 ? expiredGraceWindowMs : livenessWindowMs,
    ),
  );
  const endpoint = NetAddress.isInetAddress(httpServer.address)
    ? `http://${getHttpMcpEndpointHost(httpServer.address.address)}:${httpServer.address.port}/mcp`
    : "http://127.0.0.1/mcp";

  const deleteRecord = (record: CredentialRecord): void => {
    records.delete(record.tokenHash);
    const threadHashes = byThreadId.get(record.scope.thread.threadId);
    if (threadHashes) {
      threadHashes.delete(record.tokenHash);
      if (threadHashes.size === 0) {
        byThreadId.delete(record.scope.thread.threadId);
      }
    }
  };

  const isPastGraceWindow = (record: CredentialRecord, alive: AliveMark): boolean =>
    record.expired
      ? idleMs(record.expiredAt ?? record.lastAlive, alive) > expiredGraceWindowMs
      : idleMs(record.lastAlive, alive) > livenessWindowMs + expiredGraceWindowMs;

  const maybeEvictExpired = (alive: AliveMark): void => {
    if (records.size === 0) {
      lastSweep = alive;
      return;
    }
    if (lastSweep !== undefined && idleMs(lastSweep, alive) < sweepIntervalMs) {
      return;
    }
    lastSweep = alive;
    for (const record of records.values()) {
      if (isPastGraceWindow(record, alive)) {
        deleteRecord(record);
      }
    }
  };

  const hashToken = (token: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(token))
      .pipe(Effect.map(bytesToHex), Effect.orDie);

  const issue: McpSessionRegistryShape["issue"] = Effect.fn("McpSessionRegistry.issue")(
    function* (request) {
      const issuedAlive = yield* currentAliveMark;
      const providerSessionId = yield* random.uuidV4();
      const rawToken = yield* random.randomBytes(32).pipe(Effect.map(tokenFromBytes), Effect.orDie);
      const tokenHash = yield* hashToken(rawToken);
      const browserToolsAvailable = request.browserToolsAvailable ?? true;
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: providerSessionId,
        thread: {
          threadId: ThreadId.make(request.threadId),
          providerSessionId,
          providerInstanceId: ProviderInstanceId.make(request.providerInstanceId),
          subagent: request.subagent === true,
        },
        client: undefined,
        capabilities: new Set<McpInvocationContext.McpCapability>([
          "orchestration",
          "worktree",
          "pull-requests",
          "issues",
          ...(request.capabilities ?? (browserToolsAvailable ? (["preview"] as const) : [])),
        ]),
        issuedAt: issuedAlive.wallMs,
      };
      yield* Effect.sync(() => {
        maybeEvictExpired(issuedAlive);
        records.set(tokenHash, {
          tokenHash,
          scope,
          lastAlive: issuedAlive,
          expired: false,
          expiredAt: undefined,
        });
        let threadHashes = byThreadId.get(scope.thread.threadId);
        if (!threadHashes) {
          threadHashes = new Set();
          byThreadId.set(scope.thread.threadId, threadHashes);
        }
        threadHashes.add(tokenHash);
      });
      return {
        config: {
          environmentId,
          threadId: scope.thread.threadId,
          providerSessionId,
          providerInstanceId: scope.thread.providerInstanceId,
          endpoint,
          authorizationHeader: `Bearer ${rawToken}`,
          browserToolsAvailable: scope.capabilities.has("preview"),
          capabilities: scope.capabilities,
        },
      };
    },
  );

  const resolve: McpSessionRegistryShape["resolve"] = Effect.fn("McpSessionRegistry.resolve", {
    attributes: routineSpan,
  })(function* (rawToken) {
    if (rawToken.length === 0) return undefined;
    const tokenHash = yield* hashToken(rawToken);
    const alive = yield* currentAliveMark;
    return yield* Effect.sync(() => {
      maybeEvictExpired(alive);
      const record = records.get(tokenHash);
      if (!record) return undefined;
      if (record.expired) {
        if (isPastGraceWindow(record, alive)) {
          deleteRecord(record);
        }
        return undefined;
      }
      const elapsed = idleMs(record.lastAlive, alive);
      if (elapsed > livenessWindowMs) {
        if (elapsed > livenessWindowMs + expiredGraceWindowMs) {
          deleteRecord(record);
        } else {
          record.expired = true;
          record.expiredAt = alive;
        }
        return undefined;
      }
      if (elapsed > aliveUpdateThrottleMs) {
        record.lastAlive = alive;
        lastAliveWrites += 1;
      }
      return record.scope;
    });
  });

  const touch: McpSessionRegistryShape["touch"] = Effect.fn("McpSessionRegistry.touch")(
    function* (threadId) {
      const alive = yield* currentAliveMark;
      yield* Effect.sync(() => {
        maybeEvictExpired(alive);
        const threadHashes = byThreadId.get(threadId);
        if (!threadHashes) return;
        for (const tokenHash of Array.from(threadHashes)) {
          const record = records.get(tokenHash);
          if (!record) {
            threadHashes.delete(tokenHash);
            continue;
          }
          if (isPastGraceWindow(record, alive)) {
            deleteRecord(record);
            continue;
          }
          record.lastAlive = alive;
          record.expired = false;
          record.expiredAt = undefined;
        }
        if (threadHashes.size === 0) {
          byThreadId.delete(threadId);
        }
      });
    },
  );

  const registry = McpSessionRegistry.of({
    issue,
    resolve,
    touch,
    revokeProviderSession: Effect.fn("McpSessionRegistry.revokeProviderSession")(
      function* (providerSessionId) {
        yield* Effect.sync(() => {
          for (const record of records.values()) {
            if (record.scope.thread.providerSessionId === providerSessionId) {
              deleteRecord(record);
            }
          }
        });
      },
    ),
    revokeThread: Effect.fn("McpSessionRegistry.revokeThread")(function* (threadId) {
      yield* Effect.sync(() => {
        const threadHashes = byThreadId.get(threadId);
        if (!threadHashes) return;
        for (const tokenHash of threadHashes) {
          records.delete(tokenHash);
        }
        byThreadId.delete(threadId);
      });
    }),
    revokeAll: Effect.sync(() => {
      records.clear();
      byThreadId.clear();
    }),
  });

  return {
    registry,
    recordCount: Effect.sync(() => records.size),
    threadIndexCount: Effect.sync(() => byThreadId.size),
    lastAliveWriteCount: Effect.sync(() => lastAliveWrites),
  };
});

const makeWithOptions = (options: McpSessionRegistryOptions = {}) =>
  makeInspectableWithOptions(options).pipe(Effect.map((result) => result.registry));

let activeMcpSessionRegistry: McpSessionRegistryShape | undefined;

const make = Effect.acquireRelease(
  makeWithOptions().pipe(
    Effect.tap((registry) =>
      Effect.sync(() => {
        activeMcpSessionRegistry = registry;
      }),
    ),
  ),
  (registry) =>
    Effect.sync(() => {
      if (activeMcpSessionRegistry === registry) {
        activeMcpSessionRegistry = undefined;
      }
    }),
);

export const layer = Layer.effect(McpSessionRegistry, make);

export const touchActiveMcpThread = (threadId: ThreadId): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.touch(threadId) : Effect.void;

export const __testing = {
  make: makeWithOptions,
  makeInspectable: makeInspectableWithOptions,
};
