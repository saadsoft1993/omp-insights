import { useState } from "react";
import { getHubPause, type HubPauseState } from "../data/hub";
import { setPauseAllPeople } from "../data/hub-settings";
import { useQuery } from "../data/query";
import { StepUpCancelledError } from "../data/stepup";
import { type Notice, NoticeLine } from "./hub-common";

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const WHO: Record<string, string> = {
	"owner-dashboard": "from the dashboard",
	"owner-cli": "from the hub's command line",
};

/** "Paused from the dashboard on 26 Nov, 14:05." (who and when only when the hub knows them). */
export function pauseLine(state: HubPauseState | null, unknown = false): string {
	if (unknown) return "State unknown: couldn't reach the hub. You can still try Pause or Resume.";
	if (!state) return "Stops every person's access at once. Resuming asks for a code.";
	if (!state.paused) return "Not paused. Pausing stops every person's access at once; resuming asks for a code.";
	const who = state.by ? (WHO[state.by] ?? `by ${state.by}`) : null;
	const when = state.since ? new Date(state.since * 1000).toLocaleString() : null;
	if (who && when) return `Paused ${who} on ${when}.`;
	if (who) return `Paused ${who}.`;
	if (when) return `Paused on ${when}.`;
	return "Paused (the hub paused it itself, after a check or a restart).";
}

/**
 * Pause all people: every person's access stops at once. Pausing is instant; lifting it asks for a step-up code
 * (the dialog opens by itself when the hub answers 428). Shows the hub's current state.
 */
export function PauseAllPeople() {
	const pause = useQuery(["hub-pause"], ({ signal }) => getHubPause(signal), {
		scope: "local",
		pollMs: 30_000,
		errorAfter: 1,
	});
	const [busy, setBusy] = useState<"on" | "off" | null>(null);
	const [notice, setNotice] = useState<Notice | null>(null);
	/** What a successful POST just did, kept until a later read of the hub replaces it. */
	const [applied, setApplied] = useState<{ state: HubPauseState; at: number } | null>(null);
	const read = pause.data && typeof pause.data.paused === "boolean" ? pause.data : null;
	// A failed refresh means the state is not known: never show the last cached answer as if it were current.
	const unknown = pause.error !== null;
	const state = unknown ? null : applied && applied.at >= (pause.updatedAt ?? 0) ? applied.state : read;

	const run = async (on: boolean) => {
		setBusy(on ? "on" : "off");
		setNotice(null);
		try {
			const result = await setPauseAllPeople(on);
			const paused = typeof result?.paused === "boolean" ? result.paused : on;
			const at = Date.now();
			setApplied({
				state: {
					paused,
					by: paused ? "owner-dashboard" : null,
					since: paused ? Math.floor(at / 1000) : null,
					broken: null,
				},
				at,
			});
			setNotice({
				tone: "ok",
				text: on ? "Paused. Nobody but you can use this hub." : "Resumed. People can use their access again.",
			});
		} catch (error) {
			// Closing the confirmation dialog is a choice, not a failure.
			if (error instanceof StepUpCancelledError) {
				setNotice({ tone: "ok", text: "Cancelled. Nothing changed." });
			} else {
				setNotice({ tone: "bad", text: `Could not ${on ? "pause" : "resume"}: ${errorText(error)}` });
			}
		} finally {
			setBusy(null);
			pause.refetch();
		}
	};

	return (
		<section className="ops-pause" aria-label="Pause all people">
			<div className="ops-pause-text">
				<b>
					Pause all people
					{state && (
						<span className="badge ops-this" data-tone={state.paused ? "bad" : "ok"}>
							{state.paused ? "Paused" : "Running"}
						</span>
					)}
				</b>
				<span className="ops-dim">{pauseLine(state, unknown)}</span>
			</div>
			<div className="ops-pause-actions">
				<div className="hub-controls">
					<button
						type="button"
						className="btn"
						data-size="sm"
						data-variant="danger"
						disabled={busy !== null || state?.paused === true}
						onClick={() => void run(true)}
					>
						{busy === "on" ? "Pausing…" : "Pause all people"}
					</button>
					<button
						type="button"
						className="btn"
						data-size="sm"
						disabled={busy !== null || state?.paused === false || state?.broken != null}
						onClick={() => void run(false)}
					>
						{busy === "off" ? "Resuming…" : "Resume people…"}
					</button>
				</div>
			</div>
			{state?.broken != null && (
				<p className="hub-notice" data-tone="bad" role="alert">
					The security log is broken ({state.broken}), so people stay paused. Look at the log first. On the hub
					host, <code>serve.py --pause-people off --force-lift-pause</code> lifts it anyway.
				</p>
			)}
			<NoticeLine notice={notice} />
		</section>
	);
}
