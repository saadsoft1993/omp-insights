import { Copy } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { ApiError } from "../../api";
import { type QueryResult } from "../../data/query";
import { NOT_A_PEOPLE_HUB } from "../../data/people";
import { StepUpCancelledError } from "../../data/stepup";
import { ErrorState, TableSkeleton } from "../../ui";
import { type Notice, NoticeLine } from "../hub-common";
import "./access.css";

/** The words for a failed call: the hub's own text, except for a hub that does not hold the people list. */
export function failureText(error: unknown): string {
	if (error instanceof ApiError && error.status === 404 && /people are kept/i.test(error.message))
		return NOT_A_PEOPLE_HUB;
	return error instanceof Error ? error.message : String(error);
}

/**
 * Read the list again each time its screen is shown. Several tabs show the same people, roles and grants, and a
 * change made on one must be on the others at once, not when the next live update arrives. A screen that is not
 * shown (`active` false) reads nothing.
 */
export function useRevalidate(query: QueryResult<unknown>, active = true): void {
	const { refetch } = query;
	useEffect(() => {
		if (active) refetch();
	}, [active, refetch]);
}

/** Closing the step-up dialog is a choice, not a failure. */
export function isCancelled(error: unknown): boolean {
	return error instanceof StepUpCancelledError;
}

export const CANCELLED: Notice = { tone: "ok", text: "Cancelled. Nothing changed." };

/** Loading, error (with Try again), then the data. A refresh error keeps the data on screen under the error. */
export function Loaded<T>({
	query,
	what,
	children,
}: {
	query: QueryResult<T>;
	/** "the people" in "Could not load the people". */
	what: string;
	children: (data: T) => ReactNode;
}) {
	const error = query.error ? (
		<ErrorState
			error={`Could not load ${what}: ${failureText(query.error)}`}
			onRetry={query.refetch}
			retryLabel="Try again"
		/>
	) : null;
	if (query.data === null) return error ?? <TableSkeleton rows={4} />;
	return (
		<>
			{error}
			{children(query.data)}
		</>
	);
}

export function Field({
	label,
	error,
	hint,
	children,
}: {
	label: string;
	error?: string | null;
	hint?: ReactNode;
	children: (props: { id: string; "aria-invalid": boolean; "aria-describedby": string | undefined }) => ReactNode;
}) {
	const id = `f-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
	const messageId = `${id}-msg`;
	return (
		<div className="access-field">
			<label htmlFor={id}>{label}</label>
			{children({ id, "aria-invalid": Boolean(error), "aria-describedby": error || hint ? messageId : undefined })}
			{error ? (
				<p id={messageId} className="access-error" role="alert">
					{error}
				</p>
			) : hint ? (
				<p id={messageId} className="ops-dim access-hint">
					{hint}
				</p>
			) : null}
		</div>
	);
}

/** Text with a Copy button; the page says it was copied (the clipboard can be refused, and then it says so). */
export function CopyBlock({
	text,
	label,
	copyLabel = "Copy",
	copiedText = "Copied.",
	failText = "Could not copy. Select the text and copy it.",
}: {
	text: string;
	label: string;
	copyLabel?: string;
	copiedText?: string;
	failText?: string;
}) {
	const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(text);
			setState("copied");
		} catch {
			setState("failed");
		}
	};
	return (
		<div className="access-copy">
			<pre className="access-pre" aria-label={label}>
				{text}
			</pre>
			<div className="access-copy-row">
				<button type="button" className="btn" data-size="sm" onClick={() => void copy()}>
					<Copy size={13} /> {copyLabel}
				</button>
				{state === "copied" && <span role="status">{copiedText}</span>}
				{state === "failed" && (
					<span role="alert" className="ops-bad">
						{failText}
					</span>
				)}
			</div>
		</div>
	);
}

export { NoticeLine, type Notice };
