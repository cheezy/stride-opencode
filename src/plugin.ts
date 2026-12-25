// The module OpenCode loads: package.json's `main` and its `./server` export
// name it. It must keep exactly one export, the default `{ id, server }`
// object. OpenCode V1 calls or refuses every other export of a module whose
// default is a function (packages/opencode/src/plugin/index.ts at v1.19.6), so
// a helper belongs in ./index or beside it, never here.
export { default } from "./index";
