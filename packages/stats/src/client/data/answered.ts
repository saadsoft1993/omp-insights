import { useSyncExternalStore } from "react";

/**
 * "Sent" holds for the specific question or plan review that was answered, until it is gone from the row or
 * {@link ANSWERED_HOLD_MS} pass. A reply that lags the answer (the session still lists the question for a moment) must
 * never bring the form back; a different id shows at once.
 */
export const ANSWERED_HOLD_MS = 10_000;

const answered = new Map<string, number>();
const listeners = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function emit(): void {
	for (const listener of listeners) listener();
}

/** The key of a question (`ask`) or plan review (`plan`) on one session. */
export function answeredKey(kind: "ask" | "plan", machine: string | undefined, sessionId: string, id: string): string {
	return `${kind}/${machine ?? ""}/${sessionId}/${id}`;
}

export function markAnswered(key: string, now: number = Date.now()): void {
	answered.set(key, now);
	const old = timers.get(key);
	if (old) clearTimeout(old);
	timers.set(
		key,
		setTimeout(() => forgetAnswered(key), Math.max(0, ANSWERED_HOLD_MS - (Date.now() - now)) + 5),
	);
	emit();
}

export function forgetAnswered(key: string): void {
	const timer = timers.get(key);
	if (timer) clearTimeout(timer);
	timers.delete(key);
	if (answered.delete(key)) emit();
}

/** Whether `key` was answered less than the hold ago. */
export function isAnswered(key: string | null, now: number = Date.now()): boolean {
	if (key === null) return false;
	const at = answered.get(key);
	return at !== undefined && now - at < ANSWERED_HOLD_MS;
}

/** Re-renders when the answer is marked and again when the hold ends. */
export function useAnswered(key: string | null): boolean {
	return useSyncExternalStore(
		listener => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => isAnswered(key),
		() => false,
	);
}

/** Tests only. */
export function clearAnsweredForTests(): void {
	for (const timer of timers.values()) clearTimeout(timer);
	timers.clear();
	answered.clear();
	emit();
}
