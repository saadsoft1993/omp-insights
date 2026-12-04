import { useEffect, useRef, useState } from "react";
import { ApiError } from "../api";
import type { HeldReply, HubSession } from "../data/hub";
import { newMessageId } from "../data/session-ask";
import {
	type NotesChoice,
	outcomeText,
	PENDING_TEXT,
	type PlanNotesAccepted,
	pollPlanNotes,
	postPlanNotes,
} from "../data/session-plan-notes";

/** One approve-with-notes request the page follows, shown in its session's drawer or inbox card. */
export interface NotesJob {
	state: "pending" | "done";
	tone: "ok" | "bad" | "warn";
	text: string;
	/** Not settled when the page stopped waiting: the request a read-only "Check again" follows. */
	recheck?: { instanceId: string; requestId: string; machine: string | undefined };
}

export interface NotesRequest {
	reviewId: string;
	choice: NotesChoice;
	notes: string;
	role?: string;
}

export interface PlanNotesJobs {
	job: (s: HubSession) => NotesJob | null;
	start: (s: HubSession, request: NotesRequest) => Promise<void>;
	recheck: (s: HubSession) => void;
}

/** Approve-with-notes requests followed by this page; state lives as long as the page is mounted. */
export function usePlanNotesJobs(refetch: () => void): PlanNotesJobs {
	const [notesJobs, setNotesJobs] = useState<Record<string, NotesJob>>({});
	const pollers = useRef(new Map<string, AbortController>());
	useEffect(() => {
		const running = pollers.current;
		return () => {
			for (const controller of running.values()) controller.abort();
		};
	}, []);

	const jobKey = (s: HubSession) => `${s.machine ?? ""}:${s.instanceId}`;
	const setJob = (key: string, job: NotesJob) => setNotesJobs(jobs => ({ ...jobs, [key]: job }));

	/** Read-only polling of one request; also what "Check again" runs. Never sends the approval again. */
	const follow = (
		key: string,
		instanceId: string,
		requestId: string,
		machine: string | undefined,
		controller: AbortController,
	) => {
		setJob(key, { state: "pending", tone: "warn", text: PENDING_TEXT });
		pollPlanNotes({ instanceId, requestId, machine, signal: controller.signal })
			.then(outcome => {
				if (controller.signal.aborted) return;
				setJob(key, {
					state: "done",
					tone:
						outcome.state === "sent"
							? "ok"
							: outcome.state === "unknown" || outcome.state === "unconfirmed"
								? "warn"
								: "bad",
					text: outcomeText(outcome),
					...(outcome.state === "unknown" || outcome.state === "unconfirmed"
						? { recheck: { instanceId, requestId, machine } }
						: {}),
				});
				refetch();
			})
			.catch(() => undefined)
			.finally(() => {
				if (pollers.current.get(key) === controller) pollers.current.delete(key);
			});
	};

	/** The controller is registered before the POST, so leaving the page aborts a late reply's follow-up too. */
	const claim = (key: string) => {
		pollers.current.get(key)?.abort();
		const controller = new AbortController();
		pollers.current.set(key, controller);
		return controller;
	};

	const start = async (s: HubSession, request: NotesRequest) => {
		const key = jobKey(s);
		const requestId = newMessageId("plan");
		const controller = claim(key);
		let accepted: PlanNotesAccepted | HeldReply | "in-use";
		try {
			accepted = await postPlanNotes(
				s.instanceId,
				{ sessionId: s.sessionId ?? "", requestId, ...request },
				s.machine,
			);
		} catch (error) {
			// Already submitted under this id (a network retry): follow it instead of failing.
			if (!(error instanceof ApiError && error.code === "request_in_use")) {
				if (pollers.current.get(key) === controller) pollers.current.delete(key);
				throw error;
			}
			accepted = "in-use";
		}
		if (controller.signal.aborted) return;
		if (accepted !== "in-use" && "outcome" in accepted) {
			// Held for the owner: the plan was not approved and nothing is pending, so there is nothing to follow.
			pollers.current.delete(key);
			setJob(key, { state: "done", tone: "warn", text: accepted.message });
			return;
		}
		if (accepted !== "in-use" && accepted.notes === "sent") {
			pollers.current.delete(key);
			setJob(key, { state: "done", tone: "ok", text: outcomeText({ state: "sent" }) });
			return;
		}
		if (accepted !== "in-use" && accepted.notes === "failed") {
			pollers.current.delete(key);
			setJob(key, {
				state: "done",
				tone: "bad",
				text: outcomeText({ state: "failed", reason: accepted.reason ?? "no reason given" }),
			});
			return;
		}
		follow(key, s.instanceId, requestId, s.machine, controller);
	};

	const recheck = (s: HubSession) => {
		const key = jobKey(s);
		const job = notesJobs[key];
		if (!job?.recheck) return;
		const { instanceId, requestId, machine } = job.recheck;
		follow(key, instanceId, requestId, machine, claim(key));
	};

	return { job: s => notesJobs[jobKey(s)] ?? null, start, recheck };
}

/** The line that follows an approve-with-notes request, with "Check again" when it is not settled. */
export function NotesJobLine({ job, onRecheck }: { job: NotesJob | null; onRecheck: () => void }) {
	if (!job) return null;
	return (
		<div className="sd-row">
			<p className="sd-result" data-tone={job.tone} role="status">
				{job.text}
			</p>
			{job.recheck && (
				<button type="button" className="btn" data-size="sm" onClick={onRecheck}>
					Check again
				</button>
			)}
		</div>
	);
}
