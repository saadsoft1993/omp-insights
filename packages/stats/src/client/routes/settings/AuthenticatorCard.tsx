import { useState } from "react";
import {
	type AuthenticatorEnrollment,
	confirmAuthenticator,
	getAuthenticator,
	removeAuthenticator,
	startAuthenticator,
	ConfirmRefusedError,
} from "../../data/authenticator";
import { useQuery } from "../../data/query";
import { QrCode } from "../../ui";
import { CANCELLED, failureText, isCancelled, type Notice, NoticeLine, useRevalidate } from "./access-common";
import { pktDateTime, t } from "./authenticator-copy";

const CODE_LENGTH = 6;

/** The secret in groups of four, for typing it into an app by hand. */
export function groupSecret(secret: string): string {
	return secret.replace(/\s+/g, "").replace(/(.{4})(?=.)/g, "$1 ");
}

/** The hub sends seconds since 1970. */
function when(at: number): string {
	return new Date(at * 1000).toLocaleString();
}

const KIND_TEXT: Record<string, string> = { enrolled: "Set up", replaced: "Replaced", removed: "Removed" };

/** Protected changes wait this long after any authenticator change (seconds). */
const HOLD_S = 24 * 60 * 60;

function Enrolling({
	enrollment,
	onDone,
	onCancel,
	onRestart,
}: {
	enrollment: AuthenticatorEnrollment;
	onDone: () => void;
	onCancel: () => void;
	onRestart: (why: string) => void;
}) {
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<Notice | null>(null);
	const confirm = async () => {
		if (code.length !== CODE_LENGTH || busy) return;
		setBusy(true);
		try {
			await confirmAuthenticator(code);
			onDone();
		} catch (error) {
			setCode("");
			if (error instanceof ConfirmRefusedError && error.restart) {
				onRestart(
					error.reason === "locked"
						? "Too many wrong codes. Start the setup again."
						: "That setup is no longer pending. Start the setup again.",
				);
			} else if (error instanceof ConfirmRefusedError) {
				const left = error.triesLeft;
				setNotice({
					tone: "bad",
					text:
						left === null
							? "That code is not right."
							: `That code is not right. ${left} ${left === 1 ? "try" : "tries"} left.`,
				});
			} else setNotice({ tone: "bad", text: failureText(error) });
		} finally {
			setBusy(false);
		}
	};
	return (
		<form
			className="access-auth-enroll"
			onSubmit={event => {
				event.preventDefault();
				void confirm();
			}}
		>
			<p className="ops-dim">Scan this with your authenticator app, then type the 6-digit code it shows.</p>
			<QrCode text={enrollment.uri} label="QR code for your authenticator app" />
			<p className="ops-dim">Or enter this key by hand:</p>
			<code className="access-auth-secret" aria-label="Setup key">
				{groupSecret(enrollment.secret)}
			</code>
			<label htmlFor="authenticator-code">6-digit code</label>
			<input
				id="authenticator-code"
				className="input stepup-code"
				type="text"
				inputMode="numeric"
				pattern="[0-9]*"
				autoComplete="off"
				maxLength={CODE_LENGTH}
				value={code}
				disabled={busy}
				onChange={event => setCode(event.target.value.replace(/\D/g, "").slice(0, CODE_LENGTH))}
			/>
			<span className="ops-actions">
				<button
					type="button"
					className="btn"
					data-size="sm"
					data-variant="primary"
					disabled={busy || code.length !== CODE_LENGTH}
					onClick={() => void confirm()}
				>
					{busy ? "Confirming…" : "Confirm"}
				</button>
				<button type="button" className="btn" data-size="sm" disabled={busy} onClick={onCancel}>
					Cancel
				</button>
			</span>
			<NoticeLine notice={notice} />
		</form>
	);
}

/** Settings › Authenticator app: owner only; the hub answers 404 when there is no such card, and then nothing shows. */
export function AuthenticatorCard({ active }: { active: boolean }) {
	const status = useQuery(["hub-authenticator"], ({ signal }) => getAuthenticator(signal), {
		enabled: active,
		scope: "local",
	});
	useRevalidate(status, active);
	const [enrollment, setEnrollment] = useState<AuthenticatorEnrollment | null>(null);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<Notice | null>(null);

	const hidden = (status.error as { status?: number } | null)?.status === 404;
	if (hidden) return null;
	if (status.data === null)
		return status.error ? <NoticeLine notice={{ tone: "bad", text: failureText(status.error) }} /> : null;
	const data = status.data;
	const codesOff = data.stepUp === false;
	const paused = data.appLockedUntil !== null && data.appLockedUntil * 1000 > Date.now();
	const holdUntil =
		data.lastChange && data.lastChange.at + HOLD_S > Date.now() / 1000 ? data.lastChange.at + HOLD_S : null;

	const run = async (action: () => Promise<void>) => {
		setBusy(true);
		setNotice(null);
		try {
			await action();
		} catch (error) {
			setNotice(isCancelled(error) ? CANCELLED : { tone: "bad", text: failureText(error) });
		} finally {
			setBusy(false);
		}
	};
	const setUp = () =>
		run(async () => {
			setEnrollment(await startAuthenticator());
		});
	const remove = () =>
		run(async () => {
			await removeAuthenticator();
			setNotice({ tone: "ok", text: "Authenticator app removed." });
			status.refetch();
		});

	return (
		<details className="access-group" open data-name="authenticator">
			<summary>Authenticator app</summary>
			<div className="access-setting">
				{enrollment ? (
					<Enrolling
						enrollment={enrollment}
						onDone={() => {
							setEnrollment(null);
							setNotice({ tone: "ok", text: "Authenticator app set up." });
							status.refetch();
						}}
						onCancel={() => setEnrollment(null)}
						onRestart={why => {
							setEnrollment(null);
							setNotice({ tone: "bad", text: why });
						}}
					/>
				) : data.enrolled ? (
					<>
						<p>Set up on {data.enrolledAt === null ? "an earlier date" : when(data.enrolledAt)}.</p>
						<p className={paused ? "hub-notice" : "ops-dim"} data-tone={paused ? "warn" : undefined}>
							{paused
								? `App codes are paused until ${when(data.appLockedUntil as number)} after repeated wrong codes. Wait, or run serve.py --authenticator-remove on the hub host.`
								: "Its 6-digit code approves changes."}
						</p>
						{codesOff && <p className="ops-dim">Step-up codes are switched off on this hub.</p>}
						<p
							className={data.lockedLast24h > 0 ? "hub-notice" : "ops-dim"}
							data-tone={data.lockedLast24h > 0 ? "warn" : undefined}
						>
							Locked attempts in the last 24 h: {data.lockedLast24h}
						</p>
						<p>
							<b>{t("auth.replace.warn")}</b>
						</p>
						<p className="ops-dim">{t("auth.protectednote")}</p>
						{holdUntil !== null && (
							<p className="ops-dim">{t("auth.holdnote", { until: pktDateTime(holdUntil) })}</p>
						)}
						<span className="ops-actions">
							<button type="button" className="btn" data-size="sm" disabled={busy} onClick={() => void setUp()}>
								Replace
							</button>
							<button type="button" className="btn" data-size="sm" disabled={busy} onClick={() => void remove()}>
								Remove
							</button>
						</span>
					</>
				) : (
					<>
						<p className="ops-dim">
							{codesOff
								? "Step-up codes are switched off on this hub. You can set up the app now; it is used once codes are switched back on."
								: "Not set up. Step-up codes go to your phone only. With an authenticator app they also work from the app."}
						</p>
						{data.lockedLast24h > 0 && (
							<p className="hub-notice" data-tone="warn">
								Locked attempts in the last 24 h: {data.lockedLast24h}
							</p>
						)}
						<p className="ops-dim">{t("auth.protectednote")}</p>
						{holdUntil !== null && (
							<p className="ops-dim">{t("auth.holdnote", { until: pktDateTime(holdUntil) })}</p>
						)}
						<button
							type="button"
							className="btn"
							data-size="sm"
							data-variant="primary"
							disabled={busy}
							onClick={() => void setUp()}
						>
							Set up
						</button>
					</>
				)}
				{!enrollment && data.lastChange && (
					<p className="ops-dim" data-last-change>
						Last change: {KIND_TEXT[data.lastChange.kind] ?? data.lastChange.kind}, {when(data.lastChange.at)}
					</p>
				)}
				<NoticeLine notice={notice} />
			</div>
		</details>
	);
}
