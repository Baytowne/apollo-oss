// Adapted from oh-my-pi (MIT): packages/coding-agent/src/ui/transcript/tool-block.tsx at 19.4.1 (imageSize only).
// See cli/THIRD-PARTY-NOTICES.md. Apollo's tool block is cli/src/ui/tools.tsx.
import { readImageHeaderDimensions } from "../../utils/image-resize";

export function imageSize(bytes: Uint8Array): { w: number; h: number } | undefined {
  const size = readImageHeaderDimensions(bytes);
  return size ? { w: size.width, h: size.height } : undefined;
}
