/** What the page shows. `split-panels.ts` makes it during the build. */
export interface Panels {
  /** The file as written, cut into its top-level statements. */
  source: { side: 'server' | 'browser' | 'both'; code: string }[];
  server: string;
  /** Cut the same way. `call` marks what the compiler put in place of a server function. */
  browser: { call: boolean; code: string }[];
  /** Version of the compiler that made them. */
  version: string;
}
