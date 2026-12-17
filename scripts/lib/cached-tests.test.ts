// @effect-diagnostics nodeBuiltinImport:off - verifies native task caching in isolated subprocesses.
import { describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { cachedTestTasks, matchesTestPath, readRunSummary } from "./cached-tests.ts";

describe("cachedTestTasks", () => {
  it("formats task commands cleanly for Windows and POSIX without POSIX-only single quotes on Windows", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-args-"));
    try {
      await NodeFSP.mkdir(NodePath.join(directory, "packages/demo/src/[...locale]"), {
        recursive: true,
      });
      await NodeFSP.writeFile(NodePath.join(directory, "package.json"), '{"type":"module"}');
      await NodeFSP.writeFile(
        NodePath.join(directory, "packages/demo/package.json"),
        '{"name":"demo","scripts":{"test":"vp test run --dir ."}}',
      );
      const raw = JSON.stringify({
        run: "platform-check",
        groupSize: 10,
        files: [
          "packages\\demo\\src\\plain.test.ts",
          "packages/demo/src/[...locale]/space file.test.ts",
          "packages/demo/src/it's.test.ts",
        ],
      });

      const winTasks = cachedTestTasks(raw, directory, "win32");
      const winTask = Object.entries(winTasks).find(
        ([name]) => name.startsWith("test-cache:") && name !== "test-cache:run",
      )?.[1];
      expect(winTask?.cwd).toBe("packages/demo");
      expect(winTask?.command).toBe(
        'vp test run --dir . "src/[...locale]/space file.test.ts" "src/it\'s.test.ts" src/plain.test.ts',
      );
      expect(winTask?.command).not.toContain("'\"'\"'");

      const posixTasks = cachedTestTasks(raw, directory, "linux");
      const posixTask = Object.entries(posixTasks).find(
        ([name]) => name.startsWith("test-cache:") && name !== "test-cache:run",
      )?.[1];
      expect(posixTask?.cwd).toBe("packages/demo");
      expect(posixTask?.command).toBe(
        "vp test run --dir . 'src/[...locale]/space file.test.ts' 'src/it'\\''s.test.ts' src/plain.test.ts",
      );

      expect(matchesTestPath("packages\\demo\\src\\plain.test.ts", ["packages/demo"])).toBe(true);
      expect(matchesTestPath("packages/demo/src/plain.test.ts", ["packages\\demo"])).toBe(true);
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects test paths containing control characters", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-ctrl-"));
    try {
      await NodeFSP.writeFile(NodePath.join(directory, "package.json"), '{"type":"module"}');
      const raw = JSON.stringify({
        run: "ctrl-check",
        groupSize: 1,
        files: ["bad\npath.test.ts"],
      });
      expect(() => cachedTestTasks(raw, directory, "win32")).toThrow("control characters");
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });

  it("reuses individual results, invalidates filesystem inputs, and never caches failures", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-"));
    const root = NodePath.resolve(import.meta.dirname, "../..");
    let runId = 0;
    const run = (files = ["a.test.ts", "b.test.ts"], uncached: Array<string> = []) =>
      new Promise<number | null>((resolve, reject) => {
        runId += 1;
        const child = NodeChildProcess.spawn(
          process.execPath,
          [NodePath.join(root, "node_modules/vite-plus/dist/bin.js"), "run", "test-cache"],
          {
            cwd: directory,
            env: {
              ...process.env,
              NODE_OPTIONS: "",
              VP_REMOTE_CACHE: "off",
              T3_CACHED_TESTS: JSON.stringify({
                run: String(runId),
                files,
                groupSize: 1,
                uncached,
              }),
              VITE_CACHE_PATH: NodePath.join(directory, "cache"),
              PATH: `${NodePath.join(root, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
            },
            stdio: "ignore",
          },
        );
        child.once("error", reject);
        child.once("close", resolve);
      });
    const summary = async () =>
      readRunSummary(NodePath.join(directory, "cache"), String(runId))!.tasks.filter(
        (task) => task.result.CacheHit,
      ).length;
    try {
      await NodeFSP.mkdir(NodePath.join(directory, "node_modules"));
      await NodeFSP.symlink(
        NodePath.join(root, "node_modules/vite-plus"),
        NodePath.join(directory, "node_modules/vite-plus"),
        "dir",
      );
      await NodeFSP.writeFile(NodePath.join(directory, "package.json"), '{"type":"module"}');
      await NodeFSP.writeFile(
        NodePath.join(directory, "vite.config.ts"),
        `import {cachedTestTasks} from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(root, "scripts/lib/cached-tests.ts")).href)}; export default {run:{tasks:cachedTestTasks(process.env.T3_CACHED_TESTS, import.meta.dirname)},test:{include:["*.test.ts"]}};`,
      );
      await NodeFSP.writeFile(
        NodePath.join(directory, "a.test.ts"),
        'import {test,expect} from "vite-plus/test"; import {readFileSync} from "node:fs"; test("fixture",()=>expect(readFileSync("fixture.txt","utf8")).toMatch(/^hello/));',
      );
      await NodeFSP.writeFile(
        NodePath.join(directory, "b.test.ts"),
        'import {test,expect} from "vite-plus/test"; test("independent",()=>expect(1).toBe(1));',
      );
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello");
      expect(await run()).toBe(0);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      expect(await run(["b.test.ts"])).toBe(0);
      expect(await summary()).toBe(1);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello changed");
      expect(await run()).toBe(0);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "broken");
      expect(await run()).toBe(1);
      expect(await run()).toBe(1);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello again");
      await NodeFSP.writeFile(
        NodePath.join(directory, "b.test.ts"),
        'import {test} from "vite-plus/test";import {writeFileSync} from "node:fs";test("report",()=>writeFileSync("report.json","{}"));',
      );
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      await NodeFSP.unlink(NodePath.join(directory, "report.json"));
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      expect(await NodeFSP.readFile(NodePath.join(directory, "report.json"), "utf8")).toBe("{}");
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });
});
