import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DigestRoute } from "../src/client/routes/DigestRoute";

type FetchInput = string | URL | Request;
type FetchInit = RequestInit | BunFetchRequestInit;

const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
let root: Root | null = null;

function installGlobal(name: string, value: unknown): void {
	originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
	Object.defineProperty(globalThis, name, { configurable: true, value, writable: true });
}

afterEach(async () => {
	const activeRoot = root;
	if (activeRoot) {
		await act(async () => {
			activeRoot.unmount();
		});
		root = null;
	}
	vi.restoreAllMocks();
	for (const [name, descriptor] of originalGlobals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
	originalGlobals.clear();
});

const SUB = {
	person: "owner",
	channel: "slack",
	slack_member_id: null,
	time: "09:00",
	tz: "Asia/Karachi",
	days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
	sections: ["totals", "per_project"],
	enabled: true,
};

function digestFor(day: string, extra: Record<string, unknown> = {}) {
	return {
		day,
		days: ["2026-11-26", "2026-11-25"],
		notices: [],
		historyDays: 30,
		digest: {
			title: `OMP daily digest — ${day}`,
			text: `OMP daily digest — ${day}\n\nTotals\nCost: $1.00`,
			sections: [
				{ id: "totals", title: "Totals", lines: ["Cost: $1.00"] },
				{
					id: "per_project",
					title: "Per project",
					lines: ["sms (School Management System)", "  Cost: $1.00"],
					refs: { "0": { kind: "project", path: "/p/sms" } },
				},
				{
					id: "runaway_sessions",
					title: "Runaway sessions",
					lines: ["sms · 01a1e593 · macbook — cost $31.40 (limit $25.00)"],
					refs: { "0": { kind: "session", session: "01a1e593", machine: "macbook" } },
				},
			],
			delivery: { status: "sent", route: "slack" },
			...extra,
		},
	};
}

async function mount(handler: (url: string, init?: FetchInit) => unknown) {
	const domWindow = parseHTML('<html><body><div id="root"></div></body></html>').window;
	for (const [name, value] of [
		["window", domWindow],
		["document", domWindow.document],
		["navigator", domWindow.navigator],
		["Node", domWindow.Node],
		["Element", domWindow.Element],
		["HTMLElement", domWindow.HTMLElement],
		["HTMLIFrameElement", domWindow.HTMLIFrameElement],
		["SVGElement", domWindow.SVGElement],
		["IS_REACT_ACT_ENVIRONMENT", true],
	] as const)
		installGlobal(name, value);
	const calls: { url: string; init?: FetchInit }[] = [];
	const fetchStub = Object.assign(
		async (input: FetchInput, init?: FetchInit) => {
			const url = input instanceof Request ? input.url : input.toString();
			calls.push({ url, init });
			return Response.json(handler(url, init));
		},
		{ preconnect: globalThis.fetch.preconnect },
	);
	vi.spyOn(globalThis, "fetch").mockImplementation(fetchStub);
	const container = domWindow.document.getElementById("root");
	if (!container) throw new Error("Expected test root");
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(<DigestRoute active />);
	});
	await act(async () => {
		await Bun.sleep(20);
	});
	return { container, calls, window: domWindow };
}

function routes(extra: Record<string, unknown> = {}, saved: { version: number }[] = []) {
	return (url: string, init?: FetchInit) => {
		if (url.includes("/api/hub/settings")) {
			if (init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as { value: unknown[]; version: number };
				saved.push({ version: body.version });
				return {
					setting: { name: "digest_subscriptions", value: body.value, version: body.version + 1 },
					saved: "Saved. In effect now.",
				};
			}
			return { peopleHub: true, settings: [{ name: "digest_subscriptions", value: [SUB], version: 4 }] };
		}
		const day = new URL(url, "http://hub").searchParams.get("day") ?? "2026-11-26";
		return digestFor(day, extra);
	};
}

describe("DigestRoute", () => {
	it("loads the latest digest with its delivery state and links project and session lines", async () => {
		const { container, calls } = await mount(routes());
		expect(calls.some(c => c.url.endsWith("/api/hub/digest"))).toBe(true);
		const text = container.textContent ?? "";
		expect(text).toContain("OMP daily digest — 2026-11-26");
		expect(text).toContain("Sent by Slack");
		const hrefs = [...container.querySelectorAll("a")].map(a => a.getAttribute("href"));
		expect(hrefs).toContain("#/projects?project=%2Fp%2Fsms");
		expect(hrefs).toContain("#/sessions/01a1e593");
	});

	it("asks for another day when the date is switched", async () => {
		const { container, calls } = await mount(routes());
		const other = [...container.querySelectorAll('[aria-label="Digest day"] button')].find(b =>
			(b.textContent ?? "").includes("25 Nov"),
		) as unknown as HTMLButtonElement;
		await act(async () => {
			other.click();
		});
		await act(async () => {
			await Bun.sleep(20);
		});
		expect(calls.some(c => c.url.includes("/api/hub/digest?day=2026-11-25"))).toBe(true);
		expect(container.textContent).toContain("OMP daily digest — 2026-11-25");
	});

	it("shows late data and a machine that is still missing", async () => {
		const { container } = await mount(
			routes({
				updated: "09:11",
				missing: ["macbook"],
				delivery: { status: "fallback", route: "ntfy", reason: "no Slack member ID is set" },
			}),
		);
		const text = container.textContent ?? "";
		expect(text).toContain("updated 09:11 with late data");
		expect(text).toContain("waiting for macbook");
		expect(text).toContain("Sent by ntfy instead of Slack: no Slack member ID is set");
	});

	it("saves the owner's subscription with the version it was loaded at", async () => {
		const saved: { version: number }[] = [];
		const { container, calls } = await mount(routes({}, saved));
		const time = container.querySelector('input[aria-label="Slack member ID"]') as unknown as HTMLInputElement;
		// the DOM shim has no native value setter, so call the input's React handler as a change event would
		const propsKey = Object.keys(time).find(key => key.startsWith("__reactProps$")) as keyof typeof time;
		const props = time[propsKey] as unknown as { onChange: (event: { target: { value: string } }) => void };
		await act(async () => {
			props.onChange({ target: { value: "U012ABCDEF" } });
		});
		const save = [...container.querySelectorAll("button")].find(
			b => b.textContent === "Save",
		) as unknown as HTMLButtonElement;
		await act(async () => {
			save.click();
		});
		await act(async () => {
			await Bun.sleep(20);
		});
		expect(saved).toEqual([{ version: 4 }]);
		const post = calls.find(c => c.init?.method === "POST");
		expect(JSON.parse(String(post?.init?.body)).value[0].slack_member_id).toBe("U012ABCDEF");
		expect(container.textContent).toContain("Saved. In effect now.");
	});

	it("says there is no digest for an empty day", async () => {
		const { container } = await mount(() => ({
			day: null,
			digest: null,
			days: [],
			notices: ["Digest is off: the secret store is unreadable. The hub keeps trying every 5 minutes."],
			historyDays: 30,
		}));
		expect(container.textContent).toContain("No digest yet");
		expect(container.textContent).toContain("Digest is off: the secret store is unreadable");
	});
});
