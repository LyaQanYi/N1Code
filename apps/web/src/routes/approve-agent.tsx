import { createFileRoute, redirect } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { isHostedStaticApp } from "../hostedPairing";

// Lazy behind hasCloudPublicConfig(): ApproveAgentSurface is cloud-only, so pure-local builds
// keep its chunk out of the route entry graph.
const ApproveAgentSurface = lazy(() =>
  import("../components/auth/ApproveAgentSurface").then((module) => ({
    default: module.ApproveAgentSurface,
  })),
);

function ApproveAgentRouteView() {
  if (!hasCloudPublicConfig()) return null;
  return (
    <Suspense fallback={null}>
      <ApproveAgentSurface />
    </Suspense>
  );
}

export const Route = createFileRoute("/approve-agent")({
  beforeLoad: () => {
    if (!isHostedStaticApp() || !hasCloudPublicConfig()) {
      throw redirect({ to: "/", replace: true });
    }
  },
  component: ApproveAgentRouteView,
});
