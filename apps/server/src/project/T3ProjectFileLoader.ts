import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { PROJECT_FILE_NAMES, type ProjectFileName, type T3ProjectFile } from "@n1code/contracts";
import { T3ProjectFileFromJson } from "@n1code/shared/t3ProjectFile";

const decodeT3ProjectFileJson = Schema.decodeEffect(T3ProjectFileFromJson);

export interface LoadedProjectFileText {
  readonly fileName: ProjectFileName;
  readonly filePath: string;
  readonly contents: string;
}

export interface ProjectFileReadFailure {
  readonly fileName: ProjectFileName;
  readonly filePath: string;
  readonly error: PlatformError.PlatformError;
}

/**
 * Reads a repository's project config file, preferring `n1.json` and falling back
 * to `t3.json` only when `n1.json` does not exist.
 */
export const readProjectFileText = Effect.fnUntraced(function* (
  workspaceRoot: string,
  options?: {
    readonly regularFileOnly?: boolean;
    readonly path?: Path.Path;
  },
): Effect.fn.Return<
  Option.Option<LoadedProjectFileText>,
  ProjectFileReadFailure,
  FileSystem.FileSystem
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const join = options?.path
    ? (root: string, fileName: string) => options.path!.join(root, fileName)
    : (root: string, fileName: string) =>
        root.endsWith("/") || root.endsWith("\\") ? `${root}${fileName}` : `${root}/${fileName}`;
  for (const fileName of PROJECT_FILE_NAMES) {
    const filePath = join(workspaceRoot, fileName);
    if (options?.regularFileOnly) {
      const info = yield* fileSystem.stat(filePath).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound"
              ? Effect.succeed(Option.none<FileSystem.File.Info>())
              : Effect.fail<ProjectFileReadFailure>({ fileName, filePath, error }),
        }),
      );
      if (Option.isNone(info) || info.value.type !== "File") {
        continue;
      }
    }
    const raw = yield* fileSystem.readFileString(filePath).pipe(
      Effect.asSome,
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : Effect.fail<ProjectFileReadFailure>({ fileName, filePath, error }),
      }),
    );
    if (Option.isSome(raw)) {
      return Option.some<LoadedProjectFileText>({
        fileName,
        filePath,
        contents: raw.value,
      });
    }
  }
  return Option.none<LoadedProjectFileText>();
});

export class T3ProjectFileLoadError extends Schema.TaggedError<T3ProjectFileLoadError>()(
  "T3ProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} project config at ${this.filePath}.`;
  }
}

export class T3ProjectFileLoader extends Context.Service<
  T3ProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with warnings for invalid files. */
    readonly load: (workspaceRoot: string) => Effect.Effect<Option.Option<T3ProjectFile>>;
  }
>()("@n1-code/cli/project/T3ProjectFileLoader") {}

const logT3ProjectFileLoadError = (error: T3ProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: T3ProjectFileLoader["Service"]["load"] = Effect.fn("T3ProjectFileLoader.load")(
    function* (workspaceRoot) {
      const loaded = yield* readProjectFileText(workspaceRoot, { path }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.catch((failure) =>
          logT3ProjectFileLoadError(
            new T3ProjectFileLoadError({
              operation: "read",
              workspaceRoot,
              filePath: failure.filePath,
              cause: failure.error,
            }),
          ).pipe(Effect.as(Option.none<LoadedProjectFileText>())),
        ),
      );
      if (Option.isNone(loaded)) {
        return Option.none<T3ProjectFile>();
      }
      return yield* decodeT3ProjectFileJson(loaded.value.contents).pipe(
        Effect.asSome,
        Effect.catchTags({
          SchemaError: (error) =>
            logT3ProjectFileLoadError(
              new T3ProjectFileLoadError({
                operation: "decode",
                workspaceRoot,
                filePath: loaded.value.filePath,
                cause: error,
              }),
            ).pipe(Effect.as(Option.none<T3ProjectFile>())),
        }),
      );
    },
  );

  return T3ProjectFileLoader.of({ load });
});

export const layer = Layer.effect(T3ProjectFileLoader, make);
