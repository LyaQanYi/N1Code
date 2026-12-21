import { describe, expect, it } from "@effect/vitest";
import type { ReactNode } from "react";
import { vi } from "vite-plus/test";

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => [
      typeof initial === "function" ? (initial as () => T)() : initial,
      () => {},
    ],
    useRef: <T>(initial: T) => ({ current: initial }),
    useEffect: () => {},
    useSyncExternalStore: <T>(_subscribe: () => () => void, getSnapshot: () => T) => getSnapshot(),
  };
});

vi.mock("nitro-core", () => ({}));
vi.mock("nitro-ui-runtime", () => ({}));
vi.mock("nitro-ui-glass", () => ({}));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
vi.mock("nitro-ui-navigation", () => ({
  useNavigation: () => ({ isFocused: () => true, goBack: () => {}, push: () => {} }),
  useRoute: () => ({ params: undefined }),
}));
vi.mock("nitro-ui-renderer", () => ({
  Appearance: { getColorScheme: () => "light", addChangeListener: () => ({ remove: () => {} }) },
  Image: "Image",
  ScrollView: "ScrollView",
  ScrollViewContent: "ScrollViewContent",
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
  registerView: () => "RegisteredView",
  useRootContext: () => ({ safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 } }),
  viewPropsSetters: {},
}));
vi.mock("nitro-ui-renderer/hybrids", () => ({
  ImageLoader: vi.fn(),
}));
vi.mock("nitro-networking", () => ({
  WebSocket: vi.fn(),
}));
vi.mock("app-t3clerk", () => ({
  T3Clerk: vi.fn(),
}));
vi.mock("app-t3voice", () => ({
  T3Voice: vi.fn(),
}));
vi.mock("app-t3uikit", () => ({
  T3UIKit: vi.fn(),
  SymbolIconView: vi.fn(),
  NavigationBarView: vi.fn(),
  MenuButton: vi.fn(),
  ContextMenuView: vi.fn(),
}));
vi.mock("app-t3platform", () => ({
  T3Platform: class MockT3Platform {
    markStartupPhase() {}
    markLiveThreadShellSubmitted() {}
    getAppState() {
      return "active";
    }
    getNetworkPath() {
      return { status: "online", kind: "wifi" };
    }
    setAppStateListener() {}
    setNetworkPathListener() {}
    getCameraPermission() {
      return "undetermined";
    }
    getNotificationPermission() {
      return Promise.resolve("undetermined");
    }
  },
  T3WebSocket: vi.fn(),
}));
vi.mock("../../navigation/rootNavigation.ts", () => ({
  useSelectedSplitDetail: () => null,
}));
vi.mock("../../navigation/splitView.ts", () => ({
  selectSplitDetail: vi.fn(),
  useIsSplitExpanded: () => false,
  useSplitRole: () => null,
}));
vi.mock("../../ui/chromePosture.ts", () => ({
  useIOSChromePosture: () => "phone",
}));
vi.mock("../../ui/safeArea.ts", () => ({
  useSafeArea: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock("../../ui/Grouped.tsx", () => ({
  GroupedRow: "GroupedRow",
  GroupedSection: "GroupedSection",
}));
vi.mock("../../ui/Icon.tsx", () => ({
  Icon: "Icon",
}));
vi.mock("../../ui/NavigationBar.tsx", () => ({
  NavigationBar: "NavigationBar",
}));
vi.mock("../../ui/Pressable.tsx", () => ({
  Pressable: "Pressable",
}));
vi.mock("../../ui/ScrollPage.tsx", () => ({
  ScrollPage: "ScrollPage",
}));
vi.mock("./controls.tsx", () => ({
  ActionRow: "ActionRow",
  NOT_AVAILABLE_YET: "Not available yet",
  Note: "Note",
  SettingsPage: "SettingsPage",
  ToggleRow: "ToggleRow",
}));
vi.mock("./EnvironmentPicker.tsx", () => ({
  useSettingsEnvironmentMenu: () => ({ filters: null, noServerTargets: false }),
}));
vi.mock("./NavigationTabsScreen.tsx", () => ({
  NAVIGATION_TAB_ICONS: {
    threads: "bubble",
    pullRequests: "pr",
    issues: "issue",
    usage: "chart",
  },
}));
vi.mock("../../ui/theme.ts", () => ({
  useTheme: () => ({
    appearance: "light",
    screen: "#fff",
    screenClear: "#fff",
    drawer: "#fff",
    groupedCard: "#fff",
    separator: "#ccc",
    secondary: "#666",
    tertiary: "#999",
    danger: "#f00",
  }),
}));
vi.mock("../../ui/QrScanner.tsx", () => ({
  QrScanner: "QrScanner",
  cameraPermission: () => "undetermined",
  requestCameraPermission: () => Promise.resolve(false),
}));
vi.mock("./T3ConnectProfilePage.tsx", () => ({
  openAccount: vi.fn(),
}));
vi.mock("./EnvironmentRows.tsx", () => ({
  CloudEnvironmentRows: "CloudEnvironmentRows",
}));

import { CLOUD_AUTH_ENABLED } from "../../cloud/config.ts";
import { m } from "../../i18n/messages.ts";
import { AddEnvironmentScreen } from "./AddEnvironmentScreen.tsx";
import { NotificationsScreen } from "./NotificationsScreen.tsx";
import { extractPairingUrlFromQrPayload } from "./pairing.ts";
import { settingsSections } from "./SettingsScreen.tsx";
import { filterSettingsSections } from "./settingsSearch.ts";

interface ElementTreeSummary {
  readonly texts: Array<string>;
  readonly componentNames: Array<string>;
}

function collectElementTree(node: ReactNode, summary: ElementTreeSummary): void {
  if (node == null || typeof node === "boolean") return;
  if (typeof node === "string" || typeof node === "number") {
    summary.texts.push(String(node));
    return;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectElementTree(child, summary);
    return;
  }
  if (typeof node === "object" && "type" in node && "props" in node) {
    const element = node as {
      readonly type: unknown;
      readonly props: { readonly children?: ReactNode };
    };
    if (typeof element.type === "function") {
      summary.componentNames.push(element.type.name);
    } else if (typeof element.type === "string") {
      summary.componentNames.push(element.type);
    }
    collectElementTree(element.props.children, summary);
  }
}

describe("Nitro pure-local settings gating and pairing", () => {
  it("hides N1 Account and Notifications rows in pure-local SettingsScreen", () => {
    expect(CLOUD_AUTH_ENABLED).toBe(false);

    const pureLocal = settingsSections({
      overflowTabs: [],
      environmentCount: 1,
      accountLabel: "Sign in",
      accountLoaded: true,
      noServerTargets: false,
      m,
    });
    const connectionsSection = pureLocal.find((section) => section.title === "Connections");
    expect(connectionsSection?.rows.map((row) => row.id)).toEqual(["environments"]);

    const clerkMatches = filterSettingsSections(pureLocal, "clerk", m);
    expect(clerkMatches).toEqual([]);

    const cloudEnabled = settingsSections({
      overflowTabs: [],
      environmentCount: 1,
      accountLabel: "Sign in",
      accountLoaded: true,
      noServerTargets: false,
      cloudAuthEnabled: true,
      m,
    });
    const cloudConnections = cloudEnabled.find((section) => section.title === "Connections");
    expect(cloudConnections?.rows.map((row) => row.id)).toEqual([
      "account",
      "environments",
      "notifications",
    ]);
  });

  it("hides T3ConnectSection and shows `n1 pair` copy in pure-local AddEnvironmentScreen", () => {
    const summary: ElementTreeSummary = { texts: [], componentNames: [] };
    collectElementTree(AddEnvironmentScreen(), summary);

    const renderedText = summary.texts.join("\n");
    expect(renderedText).toContain("Scan the code from n1 pair or desktop Connections settings");
    expect(renderedText).not.toContain("t3 pair");
    expect(renderedText).not.toContain("T3 Connect");
    expect(renderedText).not.toContain("Or use the managed relay");
    expect(summary.componentNames).not.toContain("T3ConnectSection");
  });

  it("hides cloud push toggles and T3 Connect sign-in prompts in pure-local NotificationsScreen", () => {
    const summary: ElementTreeSummary = { texts: [], componentNames: [] };
    collectElementTree(NotificationsScreen(), summary);

    const renderedText = summary.texts.join("\n");
    expect(renderedText).toContain("Notifications require N1 Connect in this app build.");
    expect(renderedText).not.toContain("T3 Connect");
    expect(summary.componentNames).not.toContain("ConfiguredNotificationsScreen");
    expect(summary.componentNames).not.toContain("ToggleRow");
  });

  it("unwraps n1code*, n1nitro*, and legacy t3code QR pairing links", () => {
    const target = "https://remote.example.com/pair#token=pairing-token";
    const encoded = encodeURIComponent(target);

    expect(extractPairingUrlFromQrPayload(`n1code://pair?pairingUrl=${encoded}`)).toBe(target);
    expect(extractPairingUrlFromQrPayload(`n1code-dev://pair?pairingUrl=${encoded}`)).toBe(target);
    expect(extractPairingUrlFromQrPayload(`n1nitro://connections/new?pairingUrl=${encoded}`)).toBe(
      target,
    );
    expect(
      extractPairingUrlFromQrPayload(`n1nitro-dev://connections/new?pairingUrl=${encoded}`),
    ).toBe(target);
    expect(extractPairingUrlFromQrPayload(`t3code://pair?pairingUrl=${encoded}`)).toBe(target);
  });
});
