import type { StreamEvent, StreamSource } from "../../src/client/data/hub-stream";

/** A stand-in for `EventSource` the test drives by hand: `open`, `emit`, `fail`. */
export class FakeEventSource implements StreamSource {
	static instances: FakeEventSource[] = [];
	static reset(): void {
		FakeEventSource.instances = [];
	}
	static get last(): FakeEventSource {
		const last = FakeEventSource.instances.at(-1);
		if (!last) throw new Error("no FakeEventSource was opened");
		return last;
	}

	/** 0 connecting, 1 open, 2 closed. */
	readyState = 0;
	closed = false;
	onopen: ((event: unknown) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	private readonly listeners = new Map<string, ((event: StreamEvent) => void)[]>();

	constructor(readonly url: string) {
		FakeEventSource.instances.push(this);
	}

	addEventListener(name: string, listener: (event: StreamEvent) => void): void {
		this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]);
	}

	close(): void {
		this.closed = true;
		this.readyState = 2;
	}

	/** The connection is up. */
	open(): void {
		this.readyState = 1;
		this.onopen?.({});
	}

	/** One frame: `data` is JSON-encoded unless it is already a string. */
	emit(name: string, data: unknown): void {
		const text = typeof data === "string" ? data : JSON.stringify(data);
		for (const listener of this.listeners.get(name) ?? []) listener({ data: text });
	}

	/** The connection broke. `closed`: the browser gave up (a refusal), otherwise it will retry by itself. */
	fail(closed = false): void {
		this.readyState = closed ? 2 : 0;
		this.onerror?.({});
	}
}
