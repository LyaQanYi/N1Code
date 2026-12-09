interface CachedTestTask {
    command: string;
    cwd?: string;
    dependsOn?: Array<string>;
    cache: false | {
        input: Array<string | {
            auto: true;
        }>;
        output: Array<string>;
    };
}
interface TaskRunSummary {
    tasks: Array<{
        task_name: string;
        command: string;
        result: {
            CacheHit?: {
                source: string;
                saved_duration_ms: number;
            };
        };
    }>;
}
export declare function readRunSummary(cacheRoot: string, run: string): TaskRunSummary | undefined;
export declare function matchesTestPath(file: string, filters: Array<string>): boolean;
export declare function cachedTestTasks(raw: string | undefined, root?: string): Record<string, CachedTestTask>;
export {};
