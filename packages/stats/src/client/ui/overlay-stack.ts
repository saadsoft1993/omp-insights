/** Open dialogs and drawers, oldest first: Escape closes the newest one only, so an overlay opened from another closes alone. */
const open: symbol[] = [];

/** Register an overlay as the newest. Call `release` when it closes. */
export function enterOverlay(): { isTop: () => boolean; release: () => void } {
	const self = Symbol("overlay");
	open.push(self);
	return {
		isTop: () => open.at(-1) === self,
		release: () => {
			open.splice(open.indexOf(self), 1);
		},
	};
}
