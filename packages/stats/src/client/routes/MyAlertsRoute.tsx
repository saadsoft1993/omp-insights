import { useEffect, useState } from "react";
import { ApiError } from "../api";
import { ownerNameOf, usePrincipal } from "../data/me";
import {
	type AlertChannel,
	channelLabel,
	digestStateLine,
	getMyAlerts,
	type MyAlerts,
	removeMyAlerts,
	saveMyAlerts,
	testFailure,
	testMyAlert,
} from "../data/inbox";
import { refusal } from "../data/people";
import { useQuery } from "../data/query";
import { EmptyState, PageHeader } from "../ui";
import { Field, Loaded, type Notice, NoticeLine, useRevalidate } from "./settings/access-common";
import "./ops.css";
import "./settings/access.css";

/** Only one thing here is ever sent as text: a topic the person typed. What the hub stores is shown as "set". */
function AlertsForm({ data, owner, onSaved }: { data: MyAlerts; owner: string; onSaved: (answer: MyAlerts) => void }) {
	const [channel, setChannel] = useState<AlertChannel | "">(data.route?.channel ?? "");
	const [types, setTypes] = useState<string[]>(data.route?.types ?? []);
	const [topic, setTopic] = useState("");
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [notice, setNotice] = useState<Notice | null>(null);
	const [busy, setBusy] = useState<"save" | "remove" | "test" | null>(null);

	// The hub's route moved (a save here, or a refresh): the form follows it.
	const key = JSON.stringify(data.route);
	const [seen, setSeen] = useState(key);
	if (seen !== key) {
		setSeen(key);
		setChannel(data.route?.channel ?? "");
		setTypes(data.route?.types ?? []);
	}

	const toggle = (id: string) => setTypes(list => (list.includes(id) ? list.filter(t => t !== id) : [...list, id]));

	const save = async () => {
		setErrors({});
		setNotice(null);
		if (channel === "") return setErrors({ channel: "Pick how you want to be told." });
		if (types.length === 0) return setErrors({ types: "Pick at least one kind of alert." });
		setBusy("save");
		try {
			const answer = await saveMyAlerts({
				channel,
				types,
				...(channel === "ntfy" && topic.trim() !== "" ? { ntfyTopic: topic.trim() } : {}),
			});
			setTopic("");
			setNotice({ tone: "ok", text: answer.saved ?? "Saved." });
			onSaved(answer);
		} catch (error) {
			const { message, field } = refusal(error);
			if (field && ["channel", "types", "ntfyTopic"].includes(field)) setErrors({ [field]: message });
			else setNotice({ tone: "bad", text: message });
		} finally {
			setBusy(null);
		}
	};

	const remove = async () => {
		setErrors({});
		setNotice(null);
		setBusy("remove");
		try {
			const answer = await removeMyAlerts();
			setTopic("");
			setNotice({ tone: "ok", text: "Your alerts are off." });
			onSaved(answer);
		} catch (error) {
			setNotice({ tone: "bad", text: refusal(error).message });
		} finally {
			setBusy(null);
		}
	};

	const test = async () => {
		setNotice(null);
		setBusy("test");
		try {
			const sent = await testMyAlert();
			setNotice({ tone: "ok", text: `Test alert sent by ${channelLabel(sent.channel)}.` });
		} catch (error) {
			setNotice({ tone: "bad", text: testFailure(error) });
		} finally {
			setBusy(null);
		}
	};

	return (
		<div className="access-form">
			<fieldset className="access-choices" disabled={busy !== null}>
				<legend>How to tell you</legend>
				{data.channels.map(option => (
					<label key={option} className="ops-check">
						<input
							type="radio"
							name="alert-channel"
							checked={channel === option}
							onChange={() => setChannel(option)}
							aria-label={channelLabel(option)}
						/>
						<span>{channelLabel(option)}</span>
					</label>
				))}
			</fieldset>
			{errors.channel && (
				<p className="access-error" role="alert">
					{errors.channel}
				</p>
			)}
			{channel === "ntfy" && (
				<Field
					label="ntfy topic"
					error={errors.ntfyTopic}
					hint={
						data.ntfyTopicSet
							? "A topic is set. It is never shown again; type a new one to replace it."
							: "Anyone who knows the topic can read your alerts: pick one that can't be guessed."
					}
				>
					{props => (
						<input
							{...props}
							type="password"
							className="input"
							autoComplete="off"
							spellCheck={false}
							value={topic}
							placeholder={data.ntfyTopicSet ? "set (type to replace)" : "not set"}
							onChange={e => setTopic(e.target.value)}
						/>
					)}
				</Field>
			)}
			{channel === "ntfy" && (
				<p className="ops-dim" data-testid="ntfy-state">
					ntfy topic: {data.ntfyTopicSet ? "set" : "not set"}
				</p>
			)}
			{channel === "slack" && !data.slackReady && (
				<p className="hub-notice" data-tone="warn" role="status">
					{`We couldn't find your Slack account. Ask ${owner} to check your Slack email in People.`}
				</p>
			)}
			<fieldset className="access-choices" disabled={busy !== null}>
				<legend>Tell me about</legend>
				{data.types.map(type => (
					<label key={type.id} className="ops-check">
						<input type="checkbox" checked={types.includes(type.id)} onChange={() => toggle(type.id)} />
						<span>{type.label}</span>
					</label>
				))}
			</fieldset>
			{errors.types && (
				<p className="access-error" role="alert">
					{errors.types}
				</p>
			)}
			<span className="ops-actions">
				<button
					type="button"
					className="btn"
					data-variant="primary"
					disabled={busy !== null}
					onClick={() => void save()}
				>
					{busy === "save" ? "Saving…" : "Save"}
				</button>
				<button
					type="button"
					className="btn"
					disabled={busy !== null || data.route === null}
					onClick={() => void test()}
				>
					{busy === "test" ? "Sending…" : "Send a test alert"}
				</button>
				<button
					type="button"
					className="btn"
					data-variant="danger"
					disabled={busy !== null || data.route === null}
					onClick={() => void remove()}
				>
					{busy === "remove" ? "Turning off…" : "Turn alerts off"}
				</button>
			</span>
			<NoticeLine notice={notice} />
		</div>
	);
}

/** My alerts: how a person is told when something waits for them, and the state of their digest. */
export function MyAlertsRoute({ active }: { active: boolean }) {
	const owner = ownerNameOf(usePrincipal().person);
	const [fresh, setFresh] = useState<MyAlerts | null>(null);
	const alerts = useQuery(["hub-my-alerts"], ({ signal }) => getMyAlerts(signal), {
		enabled: active,
		scope: "local",
		pollMs: 30_000,
	});
	useRevalidate(alerts, active);
	// A save answers with the new state; show it at once, until the next read replaces it.
	useEffect(() => setFresh(null), [alerts.data]);
	const gone = alerts.error instanceof ApiError && alerts.error.status === 404 && alerts.data === null;
	return (
		<div className="page ops-page">
			<PageHeader
				title="My alerts"
				description={`How you are told when a session waits for you, and your daily digest. ${owner} sets who else is told.`}
			/>
			{gone ? (
				<EmptyState
					title="No alerts on this hub"
					hint="Alerts are kept on the hub that holds the people list. Open this page from that hub."
				/>
			) : (
				<Loaded query={alerts} what="your alerts">
					{loaded => {
						const data = fresh ?? loaded;
						return (
							<>
								{data.problem && (
									<p className="hub-notice" data-tone="warn" role="status">
										{data.problem}
									</p>
								)}
								{data.route === null && (
									<p className="ops-dim" data-testid="no-alerts">
										You are not getting alerts yet. Pick a channel and what to hear about.
									</p>
								)}
								<section aria-label="Alerts" className="access-tab">
									<h2 className="access-subhead">Alerts</h2>
									<AlertsForm data={data} owner={owner} onSaved={setFresh} />
								</section>
								<section aria-label="Digest" className="access-tab">
									<h2 className="access-subhead">Daily digest</h2>
									{data.digest.length === 0 ? (
										<p className="ops-dim">You have no digest. {owner} can set one up for you.</p>
									) : (
										<ul className="access-list">
											{data.digest.map((state, i) => (
												<li key={`${state.channel}-${i}`} data-state={state.state}>
													<span className="badge" data-tone={state.state === "active" ? "ok" : "warn"}>
														{state.state}
													</span>{" "}
													{digestStateLine(state, owner)}
												</li>
											))}
										</ul>
									)}
									{data.note && <p className="ops-dim">{data.note}</p>}
								</section>
							</>
						);
					}}
				</Loaded>
			)}
		</div>
	);
}
