export declare function isRuntimeExternalCliDependency(id: string): boolean;
/** Use neverBundle: false from alwaysBundle means no opinion and leaves transitive packages bundled. */
export declare function isExternalCliDependency(id: string): boolean;
export declare function shouldBundleCliDependency(id: string): boolean;
export declare function selectCliRuntimeExternalDependencies(dependencies: Readonly<Record<string, string>>): Record<string, string>;
/** regionCount distinguishes a clean bundle from a changed marker format the scan cannot see. */
export declare function findInlinedExternalPackages(source: string): {
    readonly regionCount: number;
    readonly inlined: ReadonlyArray<string>;
    readonly inlinedPackages: ReadonlyArray<string>;
};
