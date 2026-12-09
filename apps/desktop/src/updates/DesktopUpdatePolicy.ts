/**
 * DesktopUpdatePolicy - N1 Code local-only build permanently disables remote auto-updates.
 */
import type { ManagedUpdatesMode } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export interface UpdatePolicy {
  readonly mode: ManagedUpdatesMode;
  readonly feedUrl: string | undefined;
  readonly allowNightly: boolean;
  /** Why the updater is restricted, shown in place of update actions; `null` when unmanaged. */
  readonly message: string | null;
}

export class DesktopUpdatePolicy extends Context.Service<DesktopUpdatePolicy, UpdatePolicy>()(
  "@t3tools/desktop/updates/DesktopUpdatePolicy",
) {}

export const unmanagedUpdatePolicy: UpdatePolicy = {
  mode: "off",
  feedUrl: undefined,
  allowNightly: false,
  message: "Remote auto-updates are disabled in N1 Code local-only mode.",
};

export const layer = Layer.succeed(DesktopUpdatePolicy, unmanagedUpdatePolicy);

export const layerTest = (policy: UpdatePolicy = unmanagedUpdatePolicy) =>
  Layer.succeed(DesktopUpdatePolicy, policy);
