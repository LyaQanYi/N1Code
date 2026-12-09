/**
 * Repo-relative paths of the test files a `vitest run` command line names, or undefined
 * unless every filter is an existing test file. Configs use it to set up only the
 * projects that own those files; undefined keeps every project.
 */
export declare function cliTestFiles(argv?: string[], cwd?: string): Promise<string[] | undefined>;
