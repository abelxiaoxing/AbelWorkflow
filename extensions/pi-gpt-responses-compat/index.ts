import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerCompatibility from "./compat.mjs";

export default function (pi: ExtensionAPI) {
  registerCompatibility(pi);
}
