// Adapted from oh-my-pi (MIT): packages/coding-agent/src/ui/node-tree.ts at 19.4.1. See cli/THIRD-PARTY-NOTICES.md.
import type { UiNode } from "@oh-my-pi/pi-tui";

/** The first node (depth-first, `node` included) passing `test`. */
export function findNode(node: UiNode, test: (node: UiNode) => boolean): UiNode | undefined {
	if (test(node)) return node;
	for (const child of node.children()) {
		const hit = findNode(child, test);
		if (hit) return hit;
	}
	return undefined;
}
