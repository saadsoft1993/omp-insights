import { useEffect, useReducer, useRef } from "react";

/**
 * `value` while it is there; once it goes missing, the last value for `ms` more. A row that one payload leaves out
 * (a list run that raced, a machine in the middle of a hiccup) then keeps its panel instead of unmounting it.
 */
export function useKept<T>(value: T | undefined, ms: number): T | undefined {
	const last = useRef<{ value: T; at: number } | null>(null);
	const [, tick] = useReducer((n: number) => n + 1, 0);
	if (value !== undefined) last.current = { value, at: Date.now() };
	const lastAt = last.current?.at ?? null;
	useEffect(() => {
		if (value !== undefined || lastAt === null) return;
		const wait = lastAt + ms - Date.now();
		if (wait <= 0) return;
		const timer = setTimeout(tick, wait + 20);
		return () => clearTimeout(timer);
	}, [value, lastAt, ms]);
	if (value !== undefined) return value;
	return last.current && Date.now() - last.current.at < ms ? last.current.value : undefined;
}
