import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@n1code/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const hostState = vi.hoisted(() => ({
  startupPhases: [] as Array<string>,
  secureItems: new Map<string, string>(),
  cacheFiles: new Map<string, string>(),
  dpopGenerations: 0,
  uuidCounter: 0,
}));

vi.mock("nitro-ui-runtime", () => ({}));
vi.mock("nitro-ui-core", () => ({
  Platform: { OS: "ios" },
}));
vi.mock("nitro-ui-renderer", () => ({
  Appearance: {
    getColorScheme: () => "dark",
    addChangeListener: () => ({ remove: () => {} }),
  },
}));
vi.mock("nitro-networking", () => ({
  WebSocket: class MockNitroWebSocket {
    readonly url: string;
    constructor(url: string) {
      this.url = url;
    }
  },
}));
vi.mock("app-t3voice", () => ({
  T3Voice: class MockT3Voice {
    preferredLocales(): ReadonlyArray<string> {
      return ["en-US"];
    }
  },
}));
vi.mock("app-t3uikit", () => ({
  T3UIKit: class MockT3UIKit {
    isListScrolling() {
      return false;
    }
    waitForScrollIdle() {
      return Promise.resolve();
    }
    setAndroidNavigationStyle() {}
  },
}));
vi.mock("app-t3platform", () => ({
  T3Platform: class MockT3Platform {
    markStartupPhase(phase: string) {
      hostState.startupPhases.push(phase);
    }
    markLiveThreadShellSubmitted() {}
    takePrefetchedGetSync() {
      return undefined;
    }
    takePrefetchedGet() {
      return Promise.resolve(undefined);
    }
    getSecureItem(key: string) {
      return hostState.secureItems.get(key);
    }
    setSecureItem(key: string, value: string) {
      hostState.secureItems.set(key, value);
    }
    deleteSecureItem(key: string) {
      hostState.secureItems.delete(key);
    }
    generateDpopKey() {
      hostState.dpopGenerations += 1;
      return new ArrayBuffer(97);
    }
    dpopKeyMatches() {
      return false;
    }
    signDpop() {
      return new ArrayBuffer(64);
    }
    randomBytes(length: number) {
      hostState.uuidCounter += 1;
      const bytes = new Uint8Array(length);
      for (let index = 0; index < length; index += 1) {
        bytes[index] = (hostState.uuidCounter + index) & 0xff;
      }
      return bytes.buffer;
    }
    digest() {
      return new Uint8Array(32).buffer;
    }
    getAppState() {
      return "active";
    }
    getLastBackgroundDurationMs() {
      return undefined;
    }
    getNetworkPath() {
      return { status: "online", kind: "wifi" };
    }
    setAppStateListener() {}
    setNetworkPathListener() {}
    readCacheFile(name: string) {
      return Promise.resolve(hostState.cacheFiles.get(name));
    }
    writeCacheFile(name: string, contents: string) {
      hostState.cacheFiles.set(name, contents);
      return Promise.resolve();
    }
    deleteCacheFile(name: string) {
      hostState.cacheFiles.delete(name);
      return Promise.resolve();
    }
    deviceManufacturer() {
      return "Apple";
    }
  },
  T3WebSocket: class MockT3WebSocket {
    readonly url: string;
    readonly headers: Record<string, string> | undefined;
    constructor(url: string, headers?: Record<string, string>) {
      this.url = url;
      this.headers = headers;
    }
  },
}));

import "./platform/globals.ts";
import "./platform/intlPolyfills.ts";
import { RELAY_URL } from "./cloud/config.ts";
import {
  classifyTracedStartupRequest,
  connectionAtomRuntime,
  relayAtomRuntime,
} from "./connection/runtime.ts";
import { ensureGTInitialized } from "./i18n/messages.ts";
import { parseAppLink } from "./navigation/appLinks.ts";
import {
  environmentCatalog,
  environmentPresentations,
  environmentShell,
} from "./state/environments.ts";
import {
  beginNewChat,
  beginNewChatFromPullRequest,
  defaultWorkspaceMode,
  newChatDraftAtom,
  selectNewChatProject,
  updateNewChat,
} from "./state/newChat.ts";
import { appAtomRegistry } from "./state/registry.ts";
import {
  composerSettingsAtom,
  resolveThreadOrchestrationMode,
  selectThreadModel,
  setComposerOrchestrationMode,
  setComposerRuntimeMode,
} from "./state/threads.ts";

describe("mobile-nitro pure-local startup, routing, and state smoke", () => {
  it("boots the real pure-local catalog, i18n, and connection runtime without cloud or relay activity", async () => {
    expect(RELAY_URL).toBe("");
    expect(connectionAtomRuntime).toBeDefined();
    expect(relayAtomRuntime).toBeDefined();
    expect(classifyTracedStartupRequest("http://127.0.0.1:3773/.well-known/t3/environment")).toBe(
      "Environment descriptor",
    );

    await ensureGTInitialized();

    const readCatalog = () => appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    const unmountCatalog = appAtomRegistry.mount(environmentCatalog.catalogAtom);
    try {
      const readyCatalog = await new Promise<ReturnType<typeof readCatalog>>((resolve) => {
        const current = readCatalog();
        if (current.isReady) {
          resolve(current);
          return;
        }
        const unsubscribe = appAtomRegistry.subscribe(
          environmentCatalog.catalogValueAtom,
          (next) => {
            if (next.isReady) {
              unsubscribe();
              resolve(next);
            }
          },
          { immediate: true },
        );
      });

      expect(readyCatalog.isReady).toBe(true);
      expect(readyCatalog.entries.size).toBe(0);
      expect(hostState.dpopGenerations).toBe(0);
      expect(environmentPresentations.connectionPhaseAtom).toBeTypeOf("function");
      expect(environmentShell.stateAtom).toBeTypeOf("function");
      expect(hostState.startupPhases).toContain("Intl polyfills installed");
      expect(hostState.startupPhases).toContain("Connection catalog decoded");
    } finally {
      unmountCatalog();
    }
  });

  it("drives real newChat draft and threads composer state transitions cleanly", async () => {
    const environmentId = EnvironmentId.make("env-local-smoke");
    const projectId = ProjectId.make("project-local-smoke");

    beginNewChat();
    const initialDraft = appAtomRegistry.get(newChatDraftAtom);
    expect(initialDraft).not.toBeNull();
    expect(initialDraft?.environmentId).toBeNull();
    expect(initialDraft?.projectId).toBeNull();

    selectNewChatProject(environmentId, projectId);
    updateNewChat({ workspaceMode: "worktree", baseBranch: "main" });
    const updatedDraft = appAtomRegistry.get(newChatDraftAtom);
    expect(updatedDraft?.environmentId).toBe(environmentId);
    expect(updatedDraft?.projectId).toBe(projectId);
    expect(updatedDraft?.workspaceMode).toBe("worktree");
    expect(updatedDraft?.baseBranch).toBe("main");
    expect(defaultWorkspaceMode(null, null)).toBe("local");

    const prDraft = beginNewChatFromPullRequest({
      environmentId,
      projectId,
      pullRequestReference: "https://github.com/LyaQanYi/N1Code/pull/42",
    });
    expect(prDraft.threadId).not.toBe(initialDraft?.threadId);
    expect(prDraft.workspaceMode).toBe("worktree");
    expect(prDraft.pullRequestReference).toBe("https://github.com/LyaQanYi/N1Code/pull/42");

    const threadRef = {
      environmentId,
      threadId: ThreadId.make("thread-smoke-1"),
    };
    const selection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    };
    selectThreadModel(threadRef, selection);
    setComposerRuntimeMode(threadRef, "full-access");
    await setComposerOrchestrationMode(threadRef, "solo");

    const settings = appAtomRegistry.get(composerSettingsAtom(threadRef));
    expect(settings.modelSelection).toEqual(selection);
    expect(settings.runtimeMode).toBe("full-access");
    expect(settings.orchestrationMode).toBe("solo");
    expect(settings.orchestrationModeSyncStatus).toBe("pending");
    expect(resolveThreadOrchestrationMode(settings, null)).toBe("solo");
  });

  it("routes deep links across N1 Nitro schemes, thread sub-routes, and settings", () => {
    expect(parseAppLink("n1nitro://threads/env-1/thread-9")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-9",
    });
    expect(parseAppLink("n1nitro-dev://threads/env-1/thread-9/git/commit")).toEqual({
      kind: "thread-git-commit",
      environmentId: "env-1",
      threadId: "thread-9",
    });
    expect(parseAppLink("n1code://settings/environments/env-1")).toEqual({
      kind: "settings",
      screen: { name: "Environment", environmentId: "env-1" },
    });
    expect(parseAppLink("n1nitro://new")).toEqual({ kind: "new-chat" });
    expect(parseAppLink("https://not-an-app-scheme.example/threads/1/2")).toBeNull();
  });
});
