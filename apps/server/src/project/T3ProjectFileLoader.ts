import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import {
  PROJECT_FILE_NAMES,
  ProjectFileNameSchema,
  type ProjectFileName,
  type ProjectId,
  type ProjectResolveConfigResult,
  type ServerSettings,
  type T3ProjectFile,
} from "@n1code/contracts";
import {
  type LegacyProjectSettingsFields,
  resolveProjectSettings,
} from "@n1code/shared/projectSettings";
import { T3ProjectFileFromJson } from "@n1code/shared/t3ProjectFile";

const decodeT3ProjectFileJson = Schema.decodeEffect(T3ProjectFileFromJson);

const formatSchemaErrorReason = (error: Schema.SchemaError): string =>
  error.message
    .replace(/\s*\n\s*/g, " ")
    .trim()
    .slice(0, 500);

export interface LoadedProjectFileText {
  readonly fileName: ProjectFileName;
  readonly filePath: string;
  readonly contents: string;
}

interface LoadedProjectFile {
  readonly fileName: ProjectFileName;
  readonly filePath: string;
  readonly file: T3ProjectFile;
}

export interface ProjectFileReadFailure {
  readonly fileName: ProjectFileName;
  readonly filePath: string;
  readonly error: PlatformError.PlatformError;
}

interface ResolveProjectConfigServiceInput {
  readonly cwd: string;
  readonly projectId?: ProjectId | null | undefined;
  readonly settings: ServerSettings;
  readonly project?: LegacyProjectSettingsFields | null | undefined;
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
    fileName: ProjectFileNameSchema,
    filePath: Schema.String,
    reason: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.reason
      ? `Failed to ${this.operation} project config at ${this.filePath}: ${this.reason}`
      : `Failed to ${this.operation} project config at ${this.filePath}.`;
  }
}

/**
 * Loads and validates `n1.json` (falling back to `t3.json` ONLY when `n1.json` does not exist).
 * An existing file that fails to read or fails JSON/schema validation fails explicitly without fallback.
 */
export const loadProjectFileStrict = Effect.fn("T3ProjectFileLoader.loadStrict")(function* (
  workspaceRoot: string,
  options?: {
    readonly regularFileOnly?: boolean;
    readonly path?: Path.Path;
  },
): Effect.fn.Return<
  Option.Option<LoadedProjectFile>,
  T3ProjectFileLoadError,
  FileSystem.FileSystem
> {
  const loaded = yield* readProjectFileText(workspaceRoot, options).pipe(
    Effect.mapError(
      (failure) =>
        new T3ProjectFileLoadError({
          operation: "read",
          workspaceRoot,
          fileName: failure.fileName,
          filePath: failure.filePath,
          reason: failure.error.reason._tag,
          cause: failure.error,
        }),
    ),
  );
  if (Option.isNone(loaded)) {
    return Option.none<LoadedProjectFile>();
  }
  const file = yield* decodeT3ProjectFileJson(loaded.value.contents).pipe(
    Effect.catchTags({
      SchemaError: (error) =>
        Effect.fail(
          new T3ProjectFileLoadError({
            operation: "decode",
            workspaceRoot,
            fileName: loaded.value.fileName,
            filePath: loaded.value.filePath,
            reason: formatSchemaErrorReason(error),
            cause: error,
          }),
        ),
    }),
  );
  return Option.some<LoadedProjectFile>({
    fileName: loaded.value.fileName,
    filePath: loaded.value.filePath,
    file,
  });
});

export class T3ProjectFileLoader extends Context.Service<
  T3ProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with warnings for invalid files. */
    readonly load: (workspaceRoot: string) => Effect.Effect<Option.Option<T3ProjectFile>>;
    /** Fails explicitly on unreadable or invalid `n1.json`/`t3.json` without falling back across files. */
    readonly loadStrict: (
      workspaceRoot: string,
    ) => Effect.Effect<Option.Option<LoadedProjectFile>, T3ProjectFileLoadError>;
    /** Resolves authoritative project config, settings, sources, scripts, and any config error. */
    readonly resolveConfig: (
      input: ResolveProjectConfigServiceInput,
    ) => Effect.Effect<ProjectResolveConfigResult>;
  }
>()("@n1-code/cli/project/T3ProjectFileLoader") {}

const logT3ProjectFileLoadError = (error: T3ProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      fileName: error.fileName,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

const buildResolvedConfigResult = (
  input: ResolveProjectConfigServiceInput,
  loaded:
    | { readonly kind: "missing" }
    | { readonly kind: "valid"; readonly value: LoadedProjectFile }
    | { readonly kind: "invalid"; readonly error: T3ProjectFileLoadError },
): ProjectResolveConfigResult => {
  const file = loaded.kind === "valid" ? loaded.value.file : null;
  const fileName = loaded.kind === "valid" ? loaded.value.fileName : null;
  const resolved = resolveProjectSettings(
    input.settings,
    input.projectId ?? null,
    input.project,
    file,
    fileName,
  );
  const effectiveSettings = {
    defaultThreadEnvMode: resolved.settings.defaultThreadEnvMode,
    worktreeSubmodules: resolved.settings.worktreeSubmodules,
    newWorktreesStartFromOrigin: resolved.settings.newWorktreesStartFromOrigin,
    defaultRuntimeMode: resolved.settings.defaultRuntimeMode,
    defaultModelSelection: resolved.settings.defaultModelSelection,
  };
  const sources = {
    defaultThreadEnvMode: resolved.sources.defaultThreadEnvMode,
    worktreeSubmodules: resolved.sources.worktreeSubmodules,
    newWorktreesStartFromOrigin: resolved.sources.newWorktreesStartFromOrigin,
    defaultRuntimeMode: resolved.sources.defaultRuntimeMode,
    defaultModelSelection: resolved.sources.defaultModelSelection,
  };
  if (loaded.kind === "valid") {
    return {
      status: "valid",
      fileName: loaded.value.fileName,
      filePath: loaded.value.filePath,
      file: loaded.value.file,
      scripts: loaded.value.file.scripts ?? [],
      effectiveSettings,
      sources,
      error: null,
    };
  }
  if (loaded.kind === "invalid") {
    return {
      status: "invalid",
      fileName: loaded.error.fileName,
      filePath: loaded.error.filePath,
      file: null,
      scripts: [],
      effectiveSettings,
      sources,
      error: {
        operation: loaded.error.operation,
        fileName: loaded.error.fileName,
        filePath: loaded.error.filePath,
        message: loaded.error.message,
      },
    };
  }
  return {
    status: "missing",
    fileName: null,
    filePath: null,
    file: null,
    scripts: [],
    effectiveSettings,
    sources,
    error: null,
  };
};

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const loadStrict: T3ProjectFileLoader["Service"]["loadStrict"] = Effect.fn(
    "T3ProjectFileLoader.loadStrict",
  )(function* (workspaceRoot) {
    return yield* loadProjectFileStrict(workspaceRoot, { path }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
  });

  const load: T3ProjectFileLoader["Service"]["load"] = Effect.fn("T3ProjectFileLoader.load")(
    function* (workspaceRoot) {
      return yield* loadStrict(workspaceRoot).pipe(
        Effect.map(Option.map((loaded) => loaded.file)),
        Effect.catchTags({
          T3ProjectFileLoadError: (error) =>
            logT3ProjectFileLoadError(error).pipe(Effect.as(Option.none<T3ProjectFile>())),
        }),
      );
    },
  );

  const resolveConfig: T3ProjectFileLoader["Service"]["resolveConfig"] = Effect.fn(
    "T3ProjectFileLoader.resolveConfig",
  )(function* (input) {
    return yield* loadStrict(input.cwd).pipe(
      Effect.map((loaded) =>
        Option.isSome(loaded)
          ? buildResolvedConfigResult(input, { kind: "valid", value: loaded.value })
          : buildResolvedConfigResult(input, { kind: "missing" }),
      ),
      Effect.catchTags({
        T3ProjectFileLoadError: (error) =>
          logT3ProjectFileLoadError(error).pipe(
            Effect.as(buildResolvedConfigResult(input, { kind: "invalid", error })),
          ),
      }),
    );
  });

  return T3ProjectFileLoader.of({ load, loadStrict, resolveConfig });
});

export const layer = Layer.effect(T3ProjectFileLoader, make);
