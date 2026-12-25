// The module OpenCode loads: package.json's `main` and its `./server` export
// name it. It must keep exactly one export, the default object. V1 calls its
// `server`, V2 calls its `setup`, and each ignores the other's. OpenCode V1
// calls or refuses every other export of a module whose default is a function
// (packages/opencode/src/plugin/index.ts at v1.19.6), so a helper belongs
// beside it, never here. A plugin loaded from a path must name its id.
import { StridePlugin } from "./v1";
import { setup } from "./v2";

export default { id: "stride", server: StridePlugin, setup };
