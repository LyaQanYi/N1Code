import * as HostProcess from "@n1code/shared/HostProcess";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  BUILD_MIGRATION_HEAD,
  databaseMigrationHead,
} from "../persistence/databaseMigrationHead.ts";
import { migrationManifest } from "../persistence/Migrations.ts";
import * as ProcessRunner from "../processRunner.ts";
import { pinnedRuntimePaths } from "./pinnedRuntime.ts";
import {
  runServicePreflight,
  runStagedServicePreflight,
  verifyPinnedRuntimeIdentity,
} from "./servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

// regression: #13239 a stale CLI shadowing the updated one kept "updating" to itself
it.each([1])("blocks legacy launcher protocol %i with exact recovery steps", (launcherProtocol) => {
  const result = runServicePreflight({
    databasePath: "/missing/state.sqlite",
    launcherProtocol,
    version: "9.8.7",
  });

  expect(result).toMatchObject({ status: "blocked", version: "9.8.7" });
  const reason = result.status === "blocked" ? result.reason : "";
  expect(reason).toMatch(new RegExp(`\\b${launcherProtocol}\\b`));
  expect(reason).toMatch(new RegExp(`\\b${SERVICE_LAUNCHER_PROTOCOL}\\b`));
  expect(reason).toContain("@n1-code/cli@9.8.7");
  expect(reason).toContain(
    "Reinstall the local N1 Code CLI from your workspace matching version 9.8.7.",
  );
  expect(reason).toContain("~/.local/bin/t3 service install");
  expect(reason).toContain("t3 --version");
  expect(reason).toContain("which -a t3");
});

// regression: #34502 every installed launcher was protocol 3, so protocol 4 blocked every remote update
it.each([3, SERVICE_LAUNCHER_PROTOCOL])(
  "is ready under launcher protocol %i and reports it back",
  (launcherProtocol) => {
    // A released server accepts a ready result only when it names that server's own protocol.
    expect(
      runServicePreflight({
        databasePath: "/missing/state.sqlite",
        launcherProtocol,
        version: "9.8.7",
      }),
    ).toEqual({ status: "ready", version: "9.8.7", launcherProtocol });
  },
);

it.layer(NodeServices.layer)("service preflight database", (it) => {
  it.effect("blocks a database that a newer build migrated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databasePath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
        "state.sqlite",
      );
      const db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
      const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest) insert.run(id, name);
      const preflight = () =>
        runServicePreflight({ databasePath, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL });

      expect(preflight().status).toBe("ready");
      expect(databaseMigrationHead(databasePath)).toBe(BUILD_MIGRATION_HEAD);

      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        "ForkMigration",
        BUILD_MIGRATION_HEAD,
      );
      const conflict = preflight();
      expect(conflict.status).toBe("blocked");
      expect(conflict.status === "blocked" ? conflict.reason : "").toContain("ForkMigration");
      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        migrationManifest.at(-1)![1],
        BUILD_MIGRATION_HEAD,
      );

      // Startup reconciles this V2 preview history, so it must not block an update.
      const preview = path.join(path.dirname(databasePath), "preview.sqlite");
      const previewDb = new NodeSqlite.DatabaseSync(preview);
      previewDb.exec(
        "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)",
      );
      const insertPreview = previewDb.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest.filter(([id]) => id < 53)) {
        insertPreview.run(id, name);
      }
      insertPreview.run(53, "PullRequestFilesViewed");
      insertPreview.run(54, "OrchestrationV2");
      insertPreview.run(55, "RemoveRedundantProjectionIndexes");
      previewDb.close();
      expect(
        runServicePreflight({ databasePath: preview, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL })
          .status,
      ).toBe("ready");

      const newerId = Math.max(...migrationManifest.map(([id]) => id)) + 1;
      insert.run(newerId, "FromNightly");
      db.close();
      const result = preflight();
      expect(result.status).toBe("blocked");
      expect(result.status === "blocked" ? result.reason : "").toContain(`${newerId}_FromNightly`);
      // Servers report this head, so clients see a database a newer build migrated.
      expect(databaseMigrationHead(databasePath)).toBe(newerId);

      // A database that exists but cannot be read has an unknown history, so it blocks.
      const unreadable = path.join(path.dirname(databasePath), "unreadable.sqlite");
      yield* fs.writeFileString(unreadable, "not a database");
      expect(databaseMigrationHead(unreadable)).toBeUndefined();
      expect(
        runServicePreflight({
          databasePath: unreadable,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        }).status,
      ).toBe("blocked");
      // A missing database is a fresh install.
      expect(databaseMigrationHead(path.join(path.dirname(databasePath), "missing.sqlite"))).toBe(
        BUILD_MIGRATION_HEAD,
      );
    }),
  );

  it.effect("verifies n1 runtime identity before invoking staged __service-preflight", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const runtime = pinnedRuntimePaths(path, "/tmp/n1-test", "1.2.3", "linux");
      const calls: Array<ReadonlyArray<string>> = [];
      const makeRunner = (versionStdout: string, versionCode = 0) =>
        ProcessRunner.ProcessRunner.of({
          run: (input) => {
            calls.push(input.args);
            if (input.args.includes("--version")) {
              return Effect.succeed({
                stdout: versionStdout,
                stderr: "",
                code: ChildProcessSpawner.ExitCode(versionCode),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              });
            }
            return Effect.succeed({
              stdout: JSON.stringify({
                status: "ready",
                version: "1.2.3",
                launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
              }),
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            });
          },
        });

      const impostorError = yield* runStagedServicePreflight({
        runner: makeRunner("t3 v1.2.3\n"),
        runtime,
        targetVersion: "1.2.3",
        databasePath: "/tmp/n1-test/statev2.sqlite",
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      }).pipe(Effect.flip);
      expect(impostorError).toMatchObject({
        _tag: "PinnedRuntimeInstallError",
        step: "verifying the pinned n1 runtime",
      });
      expect(calls).toEqual([["--version"]]);

      calls.length = 0;
      const versionMismatchError = yield* verifyPinnedRuntimeIdentity({
        runner: makeRunner("n1 v9.9.9\n"),
        runtime,
        targetVersion: "1.2.3",
      }).pipe(Effect.flip);
      expect(versionMismatchError).toMatchObject({
        _tag: "PinnedRuntimeInstallError",
        step: "verifying the pinned n1 runtime",
      });

      calls.length = 0;
      yield* runStagedServicePreflight({
        runner: makeRunner("n1 v1.2.3\n"),
        runtime,
        targetVersion: "1.2.3",
        databasePath: "/tmp/n1-test/statev2.sqlite",
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      });
      expect(calls).toEqual([
        ["--version"],
        [
          "__service-preflight",
          "--database-path",
          "/tmp/n1-test/statev2.sqlite",
          "--launcher-protocol",
          String(SERVICE_LAUNCHER_PROTOCOL),
        ],
      ]);
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "rejects a planted fake binary outputting t3 v<ver> before running __service-preflight",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const runner = yield* ProcessRunner.ProcessRunner;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n1-preflight-identity-" });
        const runtime = pinnedRuntimePaths(path, baseDir, "1.2.3", "linux");
        const preflightMarker = path.join(baseDir, "preflight-was-called");
        yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
        yield* fs.writeFileString(
          runtime.entryPath,
          [
            "#!/bin/sh",
            'if [ "$1" = "--version" ]; then',
            '  printf "t3 v1.2.3\\n"',
            "  exit 0",
            "fi",
            `touch '${preflightMarker}'`,
            `printf '{"status":"ready","version":"1.2.3","launcherProtocol":${SERVICE_LAUNCHER_PROTOCOL}}\\n'`,
            "",
          ].join("\n"),
          { mode: 0o755 },
        );

        const error = yield* runStagedServicePreflight({
          runner,
          runtime,
          targetVersion: "1.2.3",
          databasePath: path.join(baseDir, "statev2.sqlite"),
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        }).pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "PinnedRuntimeInstallError",
          step: "verifying the pinned n1 runtime",
        });
        expect(yield* fs.exists(preflightMarker)).toBe(false);
      }).pipe(Effect.provide(ProcessRunner.layer)),
  );
});
