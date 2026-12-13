import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => [
      typeof initial === "function" ? (initial as () => T)() : initial,
      () => {},
    ],
    useEffect: () => {},
    useSyncExternalStore: <T>(_subscribe: () => () => void, getSnapshot: () => T) => getSnapshot(),
  };
});

vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
vi.mock("nitro-ui-navigation", () => ({
  useNavigation: () => ({ push: () => {} }),
  useRoute: () => ({ params: {} }),
}));
vi.mock("nitro-ui-renderer", () => ({
  Text: "Text",
  View: "View",
}));
vi.mock("../../connection/cache.ts", () => ({ environmentCacheSize: vi.fn() }));
vi.mock("../../platform/native.ts", () => ({
  openUrl: vi.fn(),
  t3Platform: () => ({ appVersion: () => "1.0.0 (1)" }),
}));
vi.mock("../../state/clientCache.ts", () => ({ clearEnvironmentCaches: {} }));
vi.mock("../../state/environments.ts", () => ({
  environmentCatalog: { catalogValueAtom: {} },
  environmentPresentations: { presentationsAtom: {} },
}));
vi.mock("../../state/preferences.ts", () => ({
  preferencesAtom: {},
  savePreferences: vi.fn(),
}));
vi.mock("../../state/registry.ts", () => ({ appAtomRegistry: {} }));
vi.mock("../../ui/ActivityIndicator.tsx", () => ({ ActivityIndicator: "ActivityIndicator" }));
vi.mock("../../ui/Button.tsx", () => ({ Button: "Button" }));
vi.mock("../../ui/fonts.ts", () => ({ useAppearanceTypography: () => ({ monoFont: null }) }));
vi.mock("../../ui/Grouped.tsx", () => ({
  GroupedRow: "GroupedRow",
  GroupedSection: "GroupedSection",
}));
vi.mock("../../ui/Icon.tsx", () => ({ Icon: "Icon" }));
vi.mock("../../ui/NavigationBar.tsx", () => ({ NavigationBar: "NavigationBar" }));
vi.mock("../../ui/Pressable.tsx", () => ({ Pressable: "Pressable" }));
vi.mock("../../ui/ScrollPage.tsx", () => ({ ScrollPage: "ScrollPage" }));
vi.mock("../../ui/theme.ts", () => ({
  useTheme: () => ({
    screen: "#fff",
    foreground: "#000",
    secondary: "#666",
    tertiary: "#999",
    muted: "#777",
    icon: "#333",
    iconSubtle: "#888",
    primary: "#00f",
    primaryText: "#00f",
    danger: "#f00",
  }),
}));
vi.mock("../../ui/uikit.ts", () => ({
  copyText: vi.fn(),
  hitchRecorder: { isOn: () => false, report: () => "", set: vi.fn(), clear: vi.fn() },
  shareFile: vi.fn(),
}));
vi.mock("../../ui/WebView.tsx", () => ({ WebView: "WebView" }));
vi.mock("./controls.tsx", () => ({
  ActionRow: "ActionRow",
  ConfirmRow: "ConfirmRow",
  Note: "Note",
  SettingsPage: "SettingsPage",
  TextBlock: "TextBlock",
  ToggleRow: "ToggleRow",
}));
vi.mock("./crashLog.ts", () => ({
  clearStartupCrashRecords: vi.fn(),
  loadStartupCrashRecords: vi.fn(async () => []),
}));
vi.mock("./licenses.ts", () => ({
  filterNitroLicenses: () => [],
  findNitroLicense: () => undefined,
  NITRO_LICENSES: [],
}));

import { LegalScreen } from "./AboutScreens.tsx";

function findElementByType(
  node: ReactNode,
  targetType: string,
): { readonly props: Record<string, unknown> } | null {
  if (node == null || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementByType(child, targetType);
      if (found !== null) return found;
    }
    return null;
  }
  if ("type" in node && "props" in node) {
    const element = node as { readonly type: unknown; readonly props: Record<string, unknown> };
    if (element.type === targetType) return element;
    return findElementByType(element.props.children as ReactNode, targetType);
  }
  return null;
}

describe("mobile-nitro LegalScreen", () => {
  it("loads N1 Code repository legal documents and removes upstream t3.codes URLs", () => {
    const webView = findElementByType(LegalScreen(), "WebView");
    expect(webView).not.toBeNull();
    const source = webView?.props.source as { readonly url?: string } | undefined;
    const allowedURLs = webView?.props.allowedURLs as ReadonlyArray<string> | undefined;

    expect(source?.url).toBe("https://github.com/LyaQanYi/N1Code/blob/main/LICENSE");
    expect(source?.url).not.toContain("t3.codes");
    expect(allowedURLs).toContain("https://github.com/LyaQanYi/N1Code/blob/main/LICENSE");
    expect(allowedURLs).toContain("https://github.com/LyaQanYi/N1Code/blob/main/TRADEMARK.md");
    expect(allowedURLs).toContain("https://github.com/LyaQanYi/N1Code/blob/main/SECURITY.md");
    expect(allowedURLs?.every((url) => !url.includes("t3.codes"))).toBe(true);
  });
});
