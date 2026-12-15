// Apollo shim for the vendored oh-my-pi UI (MIT, see cli/THIRD-PARTY-NOTICES.md): stands in for omp's
// ui/transcript/figures/presented-block.tsx (the roles and term type the presented look reads).
import type { TspSpan } from "@oh-my-pi/pi-wire";

export const PRESENTED_ROLES = [
	"omp.presented",
	"omp.notice.ttsr",
	"omp.notice.todo",
	"omp.advisor",
	"omp.skill",
	"omp.diagnostics.late",
	"omp.notice.async",
] as const;

/** Terminal facts of a compact presented row. */
export type PresentedTerm = {
	readonly role: "omp.presented";
	/** The summary row (omp's), or undefined when the presenter gave a label. */
	readonly summary?: readonly TspSpan[];
};
