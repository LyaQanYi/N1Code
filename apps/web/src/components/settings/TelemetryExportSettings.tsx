import { T, useGT } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";

import { SettingsRow, SettingsSection } from "./settingsLayout";

export function TelemetryExportSettings() {
  const gt = useGT();
  return (
    <SettingsSection title={gt`Telemetry & OpenTelemetry export`} id="telemetry-export">
      <SettingsRow
        title={gt`Outbound telemetry permanently disabled`}
        description={gt`N1 Code runs in strict local-only mode. PostHog product analytics, OpenTelemetry (OTLP) external trace/metric/log export, cloud relay tracing, and remote auto-updates are disabled at compile and runtime. Diagnostics remain strictly on this machine.`}
        control={
          <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">
            <ShieldCheckIcon className="size-3.5" />
            <T>Local only</T>
          </span>
        }
      />
    </SettingsSection>
  );
}
