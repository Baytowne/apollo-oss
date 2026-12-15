// A release build stamps the release's version (scripts/build.ts --version, a compile-time define); from source it is
// the package version. `apollo update` compares it with the signed release manifest.
declare const APOLLO_CLI_VERSION: string | undefined;
export const VERSION: string = typeof APOLLO_CLI_VERSION === "string" ? APOLLO_CLI_VERSION : "0.1.0";
