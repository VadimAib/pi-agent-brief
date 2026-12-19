/**
 * pi-agent-brief — entry point.
 *
 * `package.json` points `pi.extensions` here, so this file only re-exports the factory.
 * All wiring lives in `src/index.ts`; all logic lives in the modules it connects.
 */
export { default } from "./src/index.ts";
