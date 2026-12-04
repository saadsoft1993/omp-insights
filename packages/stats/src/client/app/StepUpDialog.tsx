import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import {
	cancelStepUp,
	expireStepUp,
	getStepUpSession,
	restartStepUp,
	submitStepUp,
	subscribeStepUp,
} from "../data/stepup";
import { Modal } from "../ui";
import "./stepup.css";

const CODE_LENGTH = 6;

/** The hub's sentence as sent, with its `backtick` spans shown as code. */
function withCode(sentence: string) {
	return sentence.split("`").map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : part));
}

function clock(ms: number): string {
	const s = Math.max(0, Math.ceil(ms / 1000));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * The confirmation dialog for any hub write that answered 428 (see `hubPostStepUp`). Mounted once, in the shell: it
 * shows what is being approved, how long the code lasts, the typed text when the hub asks for one, the code field,
 * and (as secondary text) how to read the code on the hub host.
 */
export function StepUpDialog() {
	const session = useSyncExternalStore(subscribeStepUp, getStepUpSession, getStepUpSession);
	const summaryId = useId();
	const codeId = useId();
	const typedId = useId();
	const hintId = useId();
	const errorId = useId();
	const codeRef = useRef<HTMLInputElement>(null);
	const [code, setCode] = useState("");
	const [typed, setTyped] = useState("");
	const [now, setNow] = useState(() => Date.now());

	const challengeId = session?.challenge.id ?? null;
	const expiresAt = session?.expiresAt ?? null;
	const attempt = session?.attempt ?? 0;
	const busy = session?.busy ?? false;

	const end = session?.end ?? null;

	// A new challenge starts with empty fields; so does every refusal, expiry and restart (a code is never kept).
	useEffect(() => {
		setCode("");
		setTyped("");
	}, [challengeId, expiresAt]);
	useEffect(() => {
		setCode("");
	}, [attempt, end]);

	// Whenever the code field is there (first open, after a refusal, after Start again) it has focus.
	useEffect(() => {
		if (end === null && !busy) codeRef.current?.focus();
	}, [challengeId, expiresAt, attempt, end, busy]);

	// The countdown keeps checking until the session ends: a request in flight at the deadline is settled afterwards.
	useEffect(() => {
		if (expiresAt === null || end !== null) return;
		setNow(Date.now());
		const timer = setInterval(() => {
			setNow(Date.now());
			expireStepUp();
		}, 250);
		return () => clearInterval(timer);
	}, [expiresAt, end]);

	if (!session) return null;
	const { challenge, error } = session;
	const left = Math.max(0, session.expiresAt - now);
	const typedOk = challenge.typed === null || typed.trim() === challenge.typed;
	const appOnly = challenge.methods.length === 1 && challenge.methods[0] === "app";
	const ready = !busy && end === null && code.length === CODE_LENGTH && typedOk;
	const send = () => {
		if (!ready) return;
		void submitStepUp(code, challenge.typed === null ? null : typed.trim());
		setCode("");
	};

	return (
		<Modal
			open
			title="Confirm this change"
			describedBy={summaryId}
			onClose={cancelStepUp}
			initialFocusRef={codeRef}
			cancelLabel={end === "limit" ? "Close" : "Cancel"}
			primaryAction={
				end === "limit"
					? undefined
					: end
						? { label: busy ? "Starting…" : "Start again", onClick: () => void restartStepUp(), disabled: busy }
						: { label: busy ? "Confirming…" : "Confirm", onClick: send, disabled: !ready }
			}
		>
			<form
				className="stepup"
				onSubmit={event => {
					event.preventDefault();
					send();
				}}
			>
				<p id={summaryId} className="stepup-summary">
					{challenge.summary}
				</p>
				{challenge.howTo !== null && challenge.lead !== null && <p className="stepup-lead">{challenge.lead}</p>}
				<p className="stepup-expiry" data-ended={end === "expired"}>
					{end === "expired" || left <= 0 ? "This code has expired." : `The code works for ${clock(left)} more.`}
				</p>
				{challenge.typed !== null && end === null && (
					<div className="stepup-field">
						<label htmlFor={typedId}>
							Type <b>{challenge.typed}</b> to confirm
						</label>
						<input
							id={typedId}
							className="input"
							type="text"
							autoComplete="off"
							autoCapitalize="off"
							spellCheck={false}
							value={typed}
							disabled={busy}
							onChange={event => setTyped(event.target.value)}
						/>
					</div>
				)}
				{end === null && (
					<div className="stepup-field">
						<label htmlFor={codeId}>6-digit code</label>
						<input
							ref={codeRef}
							id={codeId}
							className="input stepup-code"
							type="text"
							inputMode="numeric"
							pattern="[0-9]*"
							autoComplete="one-time-code"
							maxLength={CODE_LENGTH}
							value={code}
							disabled={busy}
							aria-invalid={error !== null}
							aria-describedby={error ? `${hintId} ${errorId}` : hintId}
							onChange={event => setCode(event.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH))}
						/>
						<span id={hintId} className="ops-dim">
							{challenge.howTo !== null
								? withCode(challenge.howTo)
								: appOnly
									? "Enter the 6-digit code from your authenticator app."
									: challenge.methods.includes("app")
										? "Enter the 6-digit code from your authenticator app, or the code sent to your phone."
										: "We sent it to your phone."}
						</span>
					</div>
				)}
				{error && (
					<p id={errorId} className="hub-notice" data-tone="bad" role="alert">
						{error}
					</p>
				)}
				{challenge.howTo === null && (
					<p className="stepup-host">
						{appOnly ? (
							<>
								Only the app can approve this change. If you lost the phone that holds the app, run{" "}
								<code>serve.py --authenticator-remove</code> on the hub host.
							</>
						) : (
							<>
								On the hub host you can read it with <code>serve.py --confirm {challenge.id}</code>.
							</>
						)}
					</p>
				)}
			</form>
		</Modal>
	);
}
