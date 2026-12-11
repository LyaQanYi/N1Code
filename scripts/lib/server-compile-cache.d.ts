export declare const runtimeIdentity: () => string;
export declare const cacheKey: (active: string, filename: string) => string;
export declare function seedPreparedCache(
  prepared: string,
  active: string,
  runtime: string,
): boolean;
export declare function enablePreparedServerCache(entry: string, cacheRoot: string): boolean;
export declare function generatePreparedServerCache(resourcesInput: string): Promise<void>;
