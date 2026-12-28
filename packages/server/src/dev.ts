/** What `@blazefw/vite-plugin` needs to answer calls in `vite dev` by the same rules. */
export { byName, prepareArgs, type Check, type ServerFnParam } from "./rpc/args.js";
export { isBlazeServer, isRefused, type BlazeServer } from "./access.js";
