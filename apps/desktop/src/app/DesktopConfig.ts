import { OtlpHeadersFromString, OtlpProtocol } from "@n1code/shared/observability";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Option from "effect/Option";

const trimNonEmptyOption = (value: string): Option.Option<string> => {
  const trimmed = value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
};

export const trimmedString = (name: string) =>
  Config.String(name).pipe(Config.option, Config.map(Option.flatMap(trimNonEmptyOption)));

const optionalBoolean = (name: string) => Config.Boolean(name).pipe(Config.option);

const fallbackOption = <A>(
  primary: Config.Config<Option.Option<A>>,
  legacy: Config.Config<Option.Option<A>>,
) =>
  primary.pipe(
    Config.flatMap(
      Option.match({
        onSome: (value) => Config.succeed(Option.some(value)),
        onNone: () => legacy,
      }),
    ),
  );

const trimmedStringWithLegacy = (primary: string, legacy: string) =>
  fallbackOption(trimmedString(primary), trimmedString(legacy));

const optionalBooleanWithLegacy = (primary: string, legacy: string) =>
  fallbackOption(optionalBoolean(primary), optionalBoolean(legacy)).pipe(
    Config.map(Option.getOrElse(() => false)),
  );

const commaSeparatedStrings = (primary: string, legacy: string) =>
  trimmedStringWithLegacy(primary, legacy).pipe(
    Config.map(
      Option.match({
        onNone: () => [],
        onSome: (value) =>
          value
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
      }),
    ),
  );

const compactEnv = (env: Readonly<Record<string, string | undefined>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

export const DesktopConfig = Config.all({
  appDataDirectory: trimmedString("APPDATA"),
  xdgConfigHome: trimmedString("XDG_CONFIG_HOME"),
  xdgDataHome: trimmedString("XDG_DATA_HOME"),
  t3Home: trimmedStringWithLegacy("N1CODE_HOME", "T3CODE_HOME"),
  devServerUrl: Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option),
  appUserModelIdOverride: trimmedStringWithLegacy(
    "N1CODE_DESKTOP_APP_USER_MODEL_ID",
    "T3CODE_DESKTOP_APP_USER_MODEL_ID",
  ),
  devRemoteT3ServerEntryPath: trimmedStringWithLegacy(
    "N1CODE_DEV_REMOTE_SERVER_ENTRY_PATH",
    "T3CODE_DEV_REMOTE_T3_SERVER_ENTRY_PATH",
  ),
  configuredBackendPort: fallbackOption(
    Config.Port("N1CODE_PORT").pipe(Config.option),
    Config.Port("T3CODE_PORT").pipe(Config.option),
  ),
  commitHashOverride: trimmedStringWithLegacy("N1CODE_COMMIT_HASH", "T3CODE_COMMIT_HASH"),
  desktopLanHostOverride: trimmedStringWithLegacy(
    "N1CODE_DESKTOP_LAN_HOST",
    "T3CODE_DESKTOP_LAN_HOST",
  ),
  desktopHttpsEndpointUrls: commaSeparatedStrings(
    "N1CODE_DESKTOP_HTTPS_ENDPOINTS",
    "T3CODE_DESKTOP_HTTPS_ENDPOINTS",
  ),
  otlpTracesUrl: trimmedStringWithLegacy("N1CODE_OTLP_TRACES_URL", "T3CODE_OTLP_TRACES_URL"),
  otlpMetricsUrl: trimmedStringWithLegacy("N1CODE_OTLP_METRICS_URL", "T3CODE_OTLP_METRICS_URL"),
  otlpLogsUrl: trimmedStringWithLegacy("N1CODE_OTLP_LOGS_URL", "T3CODE_OTLP_LOGS_URL"),
  otlpExportIntervalMs: fallbackOption(
    Config.Int("N1CODE_OTLP_EXPORT_INTERVAL_MS").pipe(Config.option),
    Config.Int("T3CODE_OTLP_EXPORT_INTERVAL_MS").pipe(Config.option),
  ).pipe(Config.map(Option.getOrElse(() => 10_000))),
  otlpHeaders: fallbackOption(
    Config.schema(OtlpHeadersFromString, "N1CODE_OTLP_HEADERS").pipe(Config.option),
    Config.schema(OtlpHeadersFromString, "T3CODE_OTLP_HEADERS").pipe(Config.option),
  ),
  otlpProtocol: fallbackOption(
    Config.schema(OtlpProtocol, "N1CODE_OTLP_PROTOCOL").pipe(Config.option),
    Config.schema(OtlpProtocol, "T3CODE_OTLP_PROTOCOL").pipe(Config.option),
  ).pipe(Config.map(Option.getOrElse(() => "http/json" as const))),
  desktopLauncherPath: trimmedStringWithLegacy(
    "N1CODE_DESKTOP_LAUNCHER_PATH",
    "T3CODE_DESKTOP_LAUNCHER_PATH",
  ),
  appImagePath: trimmedString("APPIMAGE"),
  disableAutoUpdate: optionalBooleanWithLegacy(
    "N1CODE_DISABLE_AUTO_UPDATE",
    "T3CODE_DISABLE_AUTO_UPDATE",
  ),
  mockUpdates: optionalBooleanWithLegacy(
    "N1CODE_DESKTOP_MOCK_UPDATES",
    "T3CODE_DESKTOP_MOCK_UPDATES",
  ),
  mockUpdateServerPort: fallbackOption(
    Config.Port("N1CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT").pipe(Config.option),
    Config.Port("T3CODE_DESKTOP_MOCK_UPDATE_SERVER_PORT").pipe(Config.option),
  ).pipe(Config.map(Option.getOrElse(() => 3000))),
});

export const layerTest = (env: Readonly<Record<string, string | undefined>>) =>
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: compactEnv(env) }));
