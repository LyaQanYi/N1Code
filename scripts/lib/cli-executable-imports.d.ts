/** Node single-executable imports resolve only builtins; use createRequire for file-backed external packages. */
export declare function findEsmImportsOfExternalPackages(source: string): ReadonlyArray<string>;
