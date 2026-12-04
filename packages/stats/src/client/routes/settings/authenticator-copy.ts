/** Strings and the time format used by the authenticator card. `{name}` marks a value the page fills in. */
export const COPY = {
	"auth.replace.warn":
		"Replacing or removing the app blocks protected changes for 24 hours and sends you a notice. It needs the current app code.",
	"auth.protectednote": "Protected changes accept the app code only.",
	"auth.holdnote": "Protected changes are blocked until {until}.",
} as const;

export type CopyId = keyof typeof COPY;

/** The text for `id`, with each `{name}` replaced by its value (a placeholder without a value stays as written). */
export function t(id: CopyId, values: Record<string, string | number> = {}): string {
	return COPY[id].replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));
}

const PKT = "Asia/Karachi";

/** `Mon 30 Nov, 17:05 PKT`, from epoch seconds. */
export function pktDateTime(sec: number): string {
	const out: Record<string, string> = {};
	for (const p of new Intl.DateTimeFormat("en-GB", {
		timeZone: PKT,
		hour12: false,
		weekday: "short",
		day: "numeric",
		month: "short",
		hour: "2-digit",
		minute: "2-digit",
	}).formatToParts(new Date(sec * 1000)))
		out[p.type] = p.value;
	return `${out.weekday} ${out.day} ${out.month}, ${out.hour}:${out.minute} PKT`;
}
