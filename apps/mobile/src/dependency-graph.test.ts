import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

/** Dynamic imports cannot create Metro initialization cycles: they resolve after both modules initialize. */

const SOURCE_ROOT = __dirname;

const PLATFORM_EXTENSION_ORDER = {
  android: [".android.ts", ".android.tsx", ".native.ts", ".native.tsx", ".ts", ".tsx"],
  ios: [".ios.ts", ".ios.tsx", ".native.ts", ".native.tsx", ".ts", ".tsx"],
} as const;

type Platform = keyof typeof PLATFORM_EXTENSION_ORDER;

const PLATFORMS = Object.keys(PLATFORM_EXTENSION_ORDER) as ReadonlyArray<Platform>;

const isGraphFile = (filePath: string): boolean =>
  /\.tsx?$/.test(filePath) &&
  !filePath.includes(".test.") &&
  !filePath.includes("test-support") &&
  !filePath.endsWith(".d.ts");

function isRelevantForPlatform(filePath: string, platform: Platform): boolean {
  const name = NodePath.basename(filePath);
  if (platform === "android") {
    return !name.includes(".ios.");
  }
  return !name.includes(".android.");
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of NodeFS.readdirSync(dir)) {
    const filePath = NodePath.join(dir, entry);
    if (NodeFS.statSync(filePath).isDirectory()) {
      collectSourceFiles(filePath, out);
    } else if (isGraphFile(filePath)) {
      out.push(filePath);
    }
  }
  return out;
}

function resolveRelative(
  fromFile: string,
  specifier: string,
  extensionOrder: ReadonlyArray<string>,
): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const base = NodePath.resolve(NodePath.dirname(fromFile), specifier);
  for (const ext of extensionOrder) {
    for (const candidate of [base + ext, NodePath.join(base, `index${ext}`)]) {
      try {
        if (NodeFS.statSync(candidate).isFile()) {
          const resolved = NodePath.resolve(candidate);
          return resolved.startsWith(SOURCE_ROOT + NodePath.sep) ? resolved : null;
        }
      } catch {}
    }
  }
  return null;
}

interface ParsedImport {
  readonly specifier: string;
  readonly isDynamic: boolean;
}

function parseImports(source: string): ParsedImport[] {
  const parsed: ParsedImport[] = [];
  const staticRe = /(?:^|\n)\s*(?:import|export)[\s\S]*?from\s+["']([^"']+)["']/g;
  const bareRe = /(?:^|\n)\s*import\s+["']([^"']+)["']/g;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of source.matchAll(staticRe)) {
    parsed.push({ specifier: match[1]!, isDynamic: false });
  }
  for (const match of source.matchAll(bareRe)) {
    parsed.push({ specifier: match[1]!, isDynamic: false });
  }
  for (const match of source.matchAll(dynamicRe)) {
    parsed.push({ specifier: match[1]!, isDynamic: true });
  }
  return parsed;
}

type Layer = "state" | "lib" | "components" | "native" | "features" | "other";

function toPosixRelative(filePath: string): string {
  return NodePath.relative(SOURCE_ROOT, filePath).split(NodePath.sep).join("/");
}

function layerOf(relativePath: string): Layer {
  const top = relativePath.split("/")[0]!;
  if (top === "features") return "features";
  return top === "state" || top === "lib" || top === "components" || top === "native"
    ? (top as Layer)
    : "other";
}

// Pre-existing upward imports ratcheted here: new edges fail, and resolved edges must be removed.
const KNOWN_SHARED_CROSS_LAYER_EDGES: ReadonlyArray<string> = [
  "components/AssistantCitationSheet.tsx -> features/threads/threadMessageJump.ts",
  "components/AssistantCitationSheet.tsx -> features/threads/useOpenLinkedThread.ts",
  "components/ComposerContextSheet.tsx -> features/files/SourceFileSurface.tsx",
  "components/ComposerContextSheet.tsx -> features/review/ReviewCommentCard.tsx",
  "components/ComposerContextSheet.tsx -> features/review/reviewCommentSelection.ts",
  "components/ComposerContextSheet.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "components/ComposerContextSheet.tsx -> features/terminal/terminalTheme.ts",
  "components/ComposerEditor.tsx -> features/threads/useOpenThreadLink.ts",
  "components/ComposerSurface.tsx -> features/layout/AdaptiveWorkspaceLayout.tsx",
  "components/ComposerSurface.tsx -> features/layout/workspace/useSystemWorkspaceTabBar.ts",
  "components/ComposerSurface.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "components/ComposerSurface.tsx -> features/settings/appearance/useScaledTextRole.ts",
  "components/ComposerSurface.tsx -> features/threads/compactEditorInsets.ts",
  "components/LoadingScreen.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "components/PdfPreview.tsx -> features/files/FilePreviewFeedback.tsx",
  "components/ProjectFavicon.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "components/ProviderIcon.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "components/ui/AppBar.tsx -> features/layout/AdaptiveWorkspaceLayout.tsx",
  "components/ui/AppBar.tsx -> features/layout/inspector-bar-store.tsx",
  "components/ui/AppBar.tsx -> features/layout/native-mail-search-toolbar.ts",
  "components/ui/AppBar.tsx -> features/layout/useSidebarToggle.ts",
  "components/ui/AppBar.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "components/ui/GlassBackdrop.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "components/ui/GlassSurface.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "components/ui/Menu.tsx -> features/development/perf-probe-hooks.ts",
  "components/ui/Menu.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "components/ui/NavigationRow.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "components/ui/ScreenContent.tsx -> features/layout/adaptive-workspace-context.ts",
  "components/ui/useAndroidControlSizing.ts -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "components/ui/useBarInset.ts -> features/layout/adaptive-workspace-context.ts",
  "components/ui/useBarInset.ts -> features/layout/native-mail-search-toolbar.ts",
  "components/ui/useControlTheme.ts -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "components/ui/useToolbarLayout.ts -> features/settings/appearance/useScaledTextRole.ts",
  "lib/android-workspace-navigation.ts -> features/settings/settings-navigation.ts",
  "lib/appearancePreferences.ts -> features/terminal/terminalPreferences.ts",
  "lib/attachmentDocument.ts -> state/assets.ts",
  "lib/attachmentUpload.ts -> state/assets.ts",
  "lib/attachmentUpload.ts -> state/atom-registry.ts",
  "lib/attachmentUpload.ts -> state/attachments.ts",
  "lib/attachmentUpload.ts -> state/session.ts",
  "lib/composerAttachmentUploadQueue.ts -> state/new-task-draft-key.ts",
  "lib/composerContextClipboard.ts -> state/assets.ts",
  "lib/composerContextClipboard.ts -> state/atom-registry.ts",
  "lib/composerContextClipboard.ts -> state/session.ts",
  "lib/composerContextClipboard.ts -> state/threads.ts",
  "lib/composerContextClipboard.ts -> state/use-composer-drafts.ts",
  "lib/composerContextClipboard.ts -> state/workspace.ts",
  "lib/runtime.ts -> features/cloud/dpop.ts",
  "lib/runtime.ts -> features/cloud/managedRelayLayer.ts",
  "lib/runtime.ts -> features/cloud/publicConfig.ts",
  "lib/runtime.ts -> features/observability/tracing.ts",
  "lib/useMobileNavigationTheme.ts -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "lib/useUniwindTheme.ts -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "native/EnrichedMarkdownText.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "native/HighlightedCodeBlock.tsx -> features/threads/CopyTextButton.tsx",
  "native/HighlightedCodeBlock.tsx -> features/threads/markdownCodeHighlightState.ts",
  "native/T3ComposerEditor.native.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "native/T3ComposerEditor.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "native/T3ComposerEditor.tsx -> features/settings/appearance/useScaledTextRole.ts",
  "native/T3KeyboardCommands.native.tsx -> features/keyboard/hardwareKeyboardCommands.ts",
  "native/T3KeyboardCommands.tsx -> features/keyboard/hardwareKeyboardCommands.ts",
  "native/useEnrichedLinkVariants.ts -> features/settings/appearance/AppearancePreferencesProvider.tsx",
  "native/v5-workspace-context.tsx -> features/layout/inspector-panes.ts",
  "state/linkedThread.ts -> features/connection/linkedEnvironmentPrefill.ts",
  "state/linkedThread.ts -> features/connection/pairing.ts",
  "state/pending-new-tasks-model.ts -> features/threads/new-task-context-presentation.ts",
  "state/pull-requests.ts -> features/pull-requests/pullRequestList.ts",
  "state/usage.ts -> features/home/home-route-visibility.ts",
  "state/use-composer-drafts.ts -> features/sharing/incoming-share-storage.ts",
  "state/use-remote-environment-registry.ts -> features/cloud/publicConfig.ts",
  "state/use-remote-environment-registry.ts -> features/connection/useConnectionController.ts",
  "state/use-remote-environment-registry.ts -> features/connection/useRetryEnvironment.ts",
  "state/use-selected-thread-worktree.ts -> features/terminal/terminalLaunchContext.ts",
  "state/use-thread-composer-state.ts -> features/threads/pending-thread-feed.ts",
  "state/use-thread-composer-state.ts -> features/threads/useStartSideChat.ts",
];

const KNOWN_PLATFORM_CROSS_LAYER_EDGES: Record<Platform, ReadonlyArray<string>> = {
  android: [
    "components/PdfPreview.android.tsx -> features/files/FilePasswordPrompt.tsx",
    "components/PdfPreview.android.tsx -> features/files/FilePreviewFeedback.tsx",
    "components/ScrollComposeButton.android.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
    "components/ui/AndroidScreenHeader.android.tsx -> features/settings/appearance/useScaledTextRole.ts",
    "components/ui/AppBar.android.tsx -> features/layout/adaptive-workspace-context.ts",
    "components/ui/AppBar.android.tsx -> features/layout/inspector-bar-store.tsx",
    "components/ui/AppBar.android.tsx -> features/layout/useSidebarToggle.ts",
    "components/ui/AppBar.android.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
    "components/ui/Button.android.tsx -> features/settings/appearance/useScaledTextRole.ts",
    "components/ui/Dialog.android.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
    "components/ui/Dialog.android.tsx -> features/settings/appearance/useScaledTextRole.ts",
    "components/ui/FloatingActionButton.android.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
    "components/ui/FloatingActionButton.android.tsx -> features/settings/appearance/useScaledTextRole.ts",
    "components/ui/MenuPopup.android.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
    "components/ui/SplitButton.android.tsx -> features/settings/appearance/useScaledTextRole.ts",
    "native/voiceTranscription.android.ts -> features/voice-input/lazyVoiceRecorder.ts",
  ],
  ios: [
    "components/ui/nativeHeaderMenu.ios.tsx -> features/development/perf-probe-hooks.ts",
    "native/T3ComposerEditor.ios.tsx -> features/settings/appearance/AppearancePreferencesProvider.tsx",
    "native/T3ComposerEditor.ios.tsx -> features/settings/appearance/useScaledTextRole.ts",
  ],
};

interface PlatformGraph {
  readonly platform: Platform;
  readonly files: ReadonlyArray<string>;
  readonly staticEdges: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly crossLayerEdges: ReadonlySet<string>;
}

function buildPlatformGraph(platform: Platform): PlatformGraph {
  const extensionOrder = PLATFORM_EXTENSION_ORDER[platform];
  const files = collectSourceFiles(SOURCE_ROOT)
    .filter((file) => isRelevantForPlatform(file, platform))
    .sort();
  const staticEdges = new Map<string, string[]>();
  const crossLayerEdges = new Set<string>();
  for (const file of files) {
    const targets = new Set<string>();
    for (const { specifier, isDynamic } of parseImports(NodeFS.readFileSync(file, "utf8"))) {
      const resolved = resolveRelative(file, specifier, extensionOrder);
      if (resolved === null || resolved === file) {
        continue;
      }
      const from = toPosixRelative(file);
      const to = toPosixRelative(resolved);
      const fromLayer = layerOf(from);
      const toLayer = layerOf(to);
      const upward =
        (fromLayer === "state" ||
          fromLayer === "lib" ||
          fromLayer === "components" ||
          fromLayer === "native") &&
        (toLayer === "features" || (fromLayer === "lib" && toLayer === "state"));
      if (upward) {
        crossLayerEdges.add(`${from} -> ${to}`);
      }
      if (!isDynamic) {
        targets.add(resolved);
      }
    }
    staticEdges.set(file, [...targets]);
  }
  return { platform, files, staticEdges, crossLayerEdges };
}

function findCycles(graph: PlatformGraph): ReadonlyArray<ReadonlyArray<string>> {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  let nextIndex = 0;

  const enter = (node: string): void => {
    index.set(node, nextIndex);
    low.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);
  };

  for (const root of graph.files) {
    if (index.has(root)) continue;
    const work: Array<[string, number]> = [[root, 0]];
    enter(root);
    while (work.length > 0) {
      const frame = work[work.length - 1]!;
      const neighbors = graph.staticEdges.get(frame[0]) ?? [];
      let advanced = false;
      for (let i = frame[1]; i < neighbors.length; i += 1) {
        const child = neighbors[i]!;
        if (!graph.staticEdges.has(child)) continue;
        if (!index.has(child)) {
          work[work.length - 1] = [frame[0], i + 1];
          work.push([child, 0]);
          enter(child);
          advanced = true;
          break;
        } else if (onStack.has(child)) {
          low.set(frame[0], Math.min(low.get(frame[0])!, index.get(child)!));
        }
      }
      if (advanced) continue;
      work.pop();
      const parent = work[work.length - 1];
      if (parent) {
        low.set(parent[0], Math.min(low.get(parent[0])!, low.get(frame[0])!));
      }
      if (low.get(frame[0]) === index.get(frame[0])) {
        const component: string[] = [];
        let member: string;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          component.push(member);
        } while (member !== frame[0]);
        if (component.length > 1) {
          cycles.push(component.sort().map(toPosixRelative));
        }
      }
    }
  }
  return cycles;
}

const graphs = PLATFORMS.map(buildPlatformGraph);

describe("mobile dependency graph", () => {
  it.each(PLATFORMS)("has no circular imports under %s resolution", (platform) => {
    const graph = graphs.find((candidate) => candidate.platform === platform)!;
    expect(graph.files.length).toBeGreaterThan(500);
    expect(findCycles(graph)).toEqual([]);
  });

  it.each(PLATFORMS)("adds no new upward cross-layer imports under %s resolution", (platform) => {
    const graph = graphs.find((candidate) => candidate.platform === platform)!;
    const baseline = new Set([
      ...KNOWN_SHARED_CROSS_LAYER_EDGES,
      ...KNOWN_PLATFORM_CROSS_LAYER_EDGES[platform],
    ]);
    const unexpected = [...graph.crossLayerEdges].filter((edge) => !baseline.has(edge)).sort();
    const stale = [...baseline].filter((edge) => !graph.crossLayerEdges.has(edge)).sort();
    expect(unexpected, "New upward cross-layer imports are forbidden").toEqual([]);
    expect(stale, "Remove resolved edges from KNOWN_*_CROSS_LAYER_EDGES").toEqual([]);
  });
});
