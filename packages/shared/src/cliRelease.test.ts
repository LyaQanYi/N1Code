import { describe, expect, it } from "vite-plus/test";

import {
  acceptsTrackSwitchRelease,
  CLI_COMMAND_NAME,
  CLI_HOME_DISPLAY_PATH,
  CLI_NPM_PACKAGE_NAME,
  CLI_RELEASES_PAGE_URL,
  CLI_WINDOWS_SHIM_NAME,
  cliArchiveFileName,
  cliArchiveTarCommand,
  cliExecutableName,
  cliReleaseChannelForVersion,
  cliReleaseDownloadBaseUrl,
  cliReleaseTagUrl,
  isSemverPrereleaseVersion,
  matchesCliRuntimeVersionOutput,
  newestCliRelease,
  newestCliReleaseVersion,
  parseChecksums,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  n1-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *n1-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("n1-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("n1-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest non-draft release on the requested channel and propagates its resolved channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true, prerelease: true },
      { tag_name: "v1.2.4-preview.20260912.8", prerelease: true },
      { tag_name: "v1.2.4-nightly.20260912.7", prerelease: true },
      { tag_name: "v0.1.1", prerelease: true },
      { tag_name: "v1.2.4-rc.1" },
      { tag_name: "v1.2.4-beta.1" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3", prerelease: false },
      { tag_name: "v1.2.3-nightly.20260911.2", prerelease: true },
    ];
    expect(newestCliRelease(releases, "preview")).toEqual({
      version: "1.2.4-preview.20260912.8",
      channel: "preview",
    });
    expect(newestCliRelease(releases, "preview", { includeDrafts: true })).toEqual({
      version: "1.2.4-preview.20260912.9",
      channel: "preview",
    });
    expect(newestCliRelease(releases, "nightly")).toEqual({
      version: "1.2.4-nightly.20260912.7",
      channel: "nightly",
    });
    expect(newestCliRelease(releases, "stable")).toEqual({
      version: "1.2.3",
      channel: "stable",
    });
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "preview", { includeDrafts: true })).toBe(
      "1.2.4-preview.20260912.9",
    );
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliRelease([{ tag_name: "v0.1.1", prerelease: true }], "stable")).toBeUndefined();
    expect(newestCliRelease([{ tag_name: "v0.1.1", prerelease: true }], "preview")).toEqual({
      version: "0.1.1",
      channel: "preview",
    });
    expect(newestCliRelease([{ tag_name: "v1.2.4-rc.1" }], "stable")).toBeUndefined();
    expect(newestCliRelease([{ tag_name: "v1.2.4-beta.1" }], "stable")).toBeUndefined();
    expect(newestCliRelease([{ tag_name: "v1.2.4-rc.1" }], "preview")).toEqual({
      version: "1.2.4-rc.1",
      channel: "preview",
    });
    expect(newestCliRelease([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
    expect(cliReleaseChannelForVersion("0.1.1")).toBe("stable");
    expect(cliReleaseChannelForVersion("0.1.1", { prerelease: true })).toBe("preview");
    expect(cliReleaseChannelForVersion("1.2.4-rc.1")).toBe("preview");
    expect(cliReleaseChannelForVersion("1.2.4-nightly.20260912.7", { prerelease: true })).toBe(
      "nightly",
    );
    expect(isSemverPrereleaseVersion("0.1.1-rc.1")).toBe(true);
    expect(isSemverPrereleaseVersion("0.1.1-beta.1+build.4")).toBe(true);
    expect(isSemverPrereleaseVersion("0.1.1+build.4")).toBe(false);
    expect(isSemverPrereleaseVersion("0.1.1")).toBe(false);
    expect(acceptsTrackSwitchRelease("1.2.4-rc.1", "latest", "1.2.3")).toBe(false);
    expect(acceptsTrackSwitchRelease("1.2.4", "latest", "1.2.3")).toBe(true);
  });

  it("uses LyaQanYi/N1Code release URLs, n1 identity constants, and rejects upstream t3 runtime identity", () => {
    expect(CLI_COMMAND_NAME).toBe("n1");
    expect(CLI_WINDOWS_SHIM_NAME).toBe("n1.cmd");
    expect(CLI_NPM_PACKAGE_NAME).toBe("@n1-code/cli");
    expect(CLI_HOME_DISPLAY_PATH).toBe("~/.n1");
    expect(cliExecutableName("linux")).toBe("n1");
    expect(cliExecutableName("win32")).toBe("n1.exe");
    expect(CLI_RELEASES_PAGE_URL).toBe("https://github.com/LyaQanYi/N1Code/releases");
    expect(cliReleaseTagUrl("0.1.1")).toBe(
      "https://api.github.com/repos/LyaQanYi/N1Code/releases/tags/v0.1.1",
    );
    expect(cliReleaseDownloadBaseUrl("0.1.0")).toBe(
      "https://github.com/LyaQanYi/N1Code/releases/download/v0.1.0",
    );
    expect(cliArchiveFileName("0.1.0", "linux-x64")).toBe("n1-0.1.0-linux-x64.tar.gz");
    expect(cliArchiveFileName("0.1.0", "win32-x64")).toBe("n1-0.1.0-win32-x64.zip");
    expect(matchesCliRuntimeVersionOutput("n1 v0.1.0\n", "0.1.0")).toBe(true);
    expect(matchesCliRuntimeVersionOutput("t3 v0.1.0\n", "0.1.0")).toBe(false);
    expect(matchesCliRuntimeVersionOutput("n1 v0.1.1\n", "0.1.0")).toBe(false);
  });
});
