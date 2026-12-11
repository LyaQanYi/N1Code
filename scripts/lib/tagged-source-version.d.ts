export declare const releasePackageFiles: readonly [
  "apps/server/package.json",
  "apps/desktop/package.json",
  "apps/web/package.json",
  "packages/contracts/package.json",
];
/**
 * A release is tagged on the commit it was built from, and the manifest bump lands on main
 * afterwards, so source at `vX.Y.Z` still carries the previous version. Server, web and desktop
 * builds must all resolve through here, or the client reports a different version than its server.
 */
export declare function resolveTaggedSourceVersion(
  repoRoot: string,
  manifestVersion: string,
): string;
