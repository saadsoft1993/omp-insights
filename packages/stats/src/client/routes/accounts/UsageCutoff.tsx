import { useEffect, useId, useState } from "react";
import type { ConnectionAccount } from "../../data/connections";
import { LoginError, type LimitResult, setLimit } from "../../data/login-flow";

export const DEFAULT_CUTOFF_PCT = 90;

const REASONS: Record<string, string> = {
	"single-account": "Alert only: this provider has one account",
	"no-policy": "Alert only: give this account a priority to make the cutoff route traffic",
	"no-usage-data": "Alert only: no usage data for this provider",
};

/** The effect line under the cutoff field, from what the hub says is in force now. */
export function cutoffEffectText(account: ConnectionAccount): string | null {
	if (account.cutoffEffect === "routing") return "Routes traffic";
	if (account.cutoffEffect === "alert-only")
		return (account.cutoffReason && REASONS[account.cutoffReason]) || "Alert only";
	return null;
}

export function UsageCutoff({
	account,
	machine,
	machineName,
	fleet,
	disabledReason,
	names,
	onChanged,
}: {
	account: ConnectionAccount;
	/** Machine id as the fleet knows it; empty for a hub on its own. */
	machine: string;
	machineName: string;
	fleet: boolean;
	/** Why the controls are off, or empty when they are on. */
	disabledReason: string;
	/** Machine names by id, for the per-machine results. */
	names: (id: string) => string;
	onChanged: () => void;
}) {
	const id = useId();
	const saved = account.cutoffSource === "account" && account.cutoffPct != null ? String(account.cutoffPct) : "";
	const savedEnforce = !!account.enforce;
	const [value, setValue] = useState(saved);
	const [enforce, setEnforce] = useState(savedEnforce);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [result, setResult] = useState<LimitResult | null>(null);
	const [refused, setRefused] = useState(false);
	// A fresh answer from the hub replaces the draft.
	useEffect(() => {
		setValue(saved);
		setEnforce(savedEnforce);
	}, [saved, savedEnforce, account.credentialId]);
	const off = !!disabledReason || refused;
	const effect = cutoffEffectText(account);
	// What clearing the field leaves in force: the hub's `cutoffDefaultPct`, or for an older hub a guess from the source.
	const fallback = account.cutoffSource === "none" ? null : DEFAULT_CUTOFF_PCT;
	const emptyPct = account.cutoffDefaultPct === undefined ? fallback : account.cutoffDefaultPct;
	const placeholder = emptyPct === null ? "No cutoff" : `Default (${emptyPct}%)`;
	const save = async () => {
		setError("");
		setResult(null);
		const text = value.trim();
		const pct = text === "" ? null : Number(text);
		if (pct !== null && (!Number.isInteger(pct) || pct < 50 || pct > 100)) {
			setError("Enter a whole number from 50 to 100, or leave it empty.");
			return;
		}
		setBusy(true);
		try {
			const answer = await setLimit({
				machine: machine || undefined,
				credentialId: account.credentialId as number,
				cutoffPct: pct,
				enforce,
				fleet,
			});
			setResult(answer);
			onChanged();
		} catch (e) {
			if (e instanceof LoginError && e.status === 403) setRefused(true);
			setError(e instanceof Error ? e.message : "Could not save the cutoff.");
		} finally {
			setBusy(false);
		}
	};
	const lines: string[] = [];
	if (result) {
		for (const [target, status] of Object.entries(result.applied ?? {})) {
			if (status === "ok") continue;
			const reason = result.rejectedReason?.[target];
			lines.push(
				status === "pending"
					? `Will be applied when ${names(target)} is back.`
					: status === "rejected"
						? `${names(target)}: rejected${reason ? `: ${reason}` : ""}`
						: `${names(target)}: alert only`,
			);
		}
		if (!result.applied && result.effect === "alert-only")
			lines.push((result.reason && REASONS[result.reason]) || "Alert only");
	}
	return (
		<div className="usage-cutoff" data-effect={account.cutoffEffect}>
			<div className="usage-cutoff-head">
				<label htmlFor={`${id}-pct`}>
					<strong>Usage cutoff</strong>
				</label>
				<span className="muted">{fleet ? `Applies to every machine` : "This machine only"}</span>
			</div>
			<div className="usage-cutoff-controls">
				<input
					id={`${id}-pct`}
					type="number"
					inputMode="numeric"
					min={50}
					max={100}
					step={1}
					value={value}
					placeholder={placeholder}
					disabled={off || busy}
					onChange={e => setValue(e.target.value)}
				/>
				<span aria-hidden="true">%</span>
				<label className="usage-cutoff-enforce">
					<input
						type="checkbox"
						checked={enforce}
						disabled={off || busy}
						onChange={e => setEnforce(e.target.checked)}
					/>{" "}
					Enforce (hard cap)
				</label>
				<button className="btn" disabled={off || busy} onClick={() => void save()}>
					{busy ? "Saving…" : "Save"}
				</button>
			</div>
			<small className="usage-cutoff-note">Enforce needs the omp patch (phase 2); not enforced yet.</small>
			{effect && (
				<small className="usage-cutoff-effect" data-effect={account.cutoffEffect}>
					{effect}
				</small>
			)}
			{disabledReason && <small>{disabledReason}</small>}
			{refused && <small>Changes are turned off on {machineName}.</small>}
			{error && <p role="alert">{error}</p>}
			{result && (
				<div role="status" className="usage-cutoff-result">
					<small>Saved.</small>
					{lines.map(line => (
						<small key={line}>{line}</small>
					))}
					{result.warning && <small>{result.warning}</small>}
				</div>
			)}
		</div>
	);
}
