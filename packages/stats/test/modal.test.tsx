import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { act } from "react";
import { Modal, type ModalProps } from "../src/client/ui/Modal";
import { byText, click, keydown, mount, unmount } from "./helpers/memory-dom";

afterEach(unmount);

function dialog(): Element {
	return document.querySelector('[role="dialog"]') as Element;
}

function footerButton(label: string): HTMLElement {
	return byText(dialog() as Element, ".modal-footer button", label) as HTMLElement;
}

function closeIcon(): HTMLElement {
	return dialog().querySelector('button[aria-label="Close"]') as HTMLElement;
}

/** Tab keydown on the element that has focus, as the browser would deliver it. */
async function tab(shift: boolean): Promise<Event> {
	const target = document.activeElement as Element;
	const win = globalThis.window as unknown as { Event: typeof Event };
	const event = new win.Event("keydown", { bubbles: true, cancelable: true });
	Object.assign(event, { key: "Tab", shiftKey: shift });
	await act(async () => {
		target.dispatchEvent(event);
	});
	return event;
}

function Fixture(props: Partial<ModalProps> & { withField?: boolean }) {
	const { withField, ...rest } = props;
	return (
		<Modal open title="Example" onClose={() => {}} {...rest}>
			<p id="intro">Intro text</p>
			{withField && <input id="field" aria-label="Field" />}
		</Modal>
	);
}

describe("Modal focus", () => {
	it("focuses the primary action by default", async () => {
		const h = mount();
		await h.render(<Fixture primaryAction={{ label: "Copy command", onClick: () => {} }} />);
		expect(document.activeElement).toBe(footerButton("Copy command"));
	});

	it("focuses Cancel when there is no primary action or it is disabled", async () => {
		const h = mount();
		await h.render(<Fixture />);
		expect(document.activeElement).toBe(footerButton("Cancel"));
		await h.render(<Fixture primaryAction={{ label: "Copy command", onClick: () => {}, disabled: true }} />);
		expect(document.activeElement).toBe(footerButton("Cancel"));
	});

	it("focuses initialFocusRef on open instead of the primary action", async () => {
		const h = mount();
		function Host() {
			const ref = useRef<HTMLInputElement>(null);
			return (
				<Modal
					open
					title="Add"
					onClose={() => {}}
					primaryAction={{ label: "Copy command", onClick: () => {} }}
					initialFocusRef={ref}
				>
					<input ref={ref} id="first" aria-label="First" />
				</Modal>
			);
		}
		await h.render(<Host />);
		expect(document.activeElement).toBe(dialog().querySelector("#first"));
	});

	it("does not steal focus back when the primary action changes state after open", async () => {
		const h = mount();
		function Host({ blocked }: { blocked: boolean }) {
			const ref = useRef<HTMLInputElement>(null);
			return (
				<Modal
					open
					title="Add"
					onClose={() => {}}
					primaryAction={{ label: "Copy command", onClick: () => {}, disabled: blocked }}
					initialFocusRef={ref}
				>
					<input ref={ref} id="first" aria-label="First" />
					<input id="second" aria-label="Second" />
				</Modal>
			);
		}
		await h.render(<Host blocked />);
		const second = dialog().querySelector("#second") as HTMLElement;
		second.focus();
		await h.render(<Host blocked={false} />);
		expect(document.activeElement).toBe(second);
		await h.render(<Host blocked />);
		expect(document.activeElement).toBe(second);
	});

	it("returns focus to the opener on close", async () => {
		const h = mount();
		const opener = document.createElement("button");
		h.body.appendChild(opener);
		opener.focus();
		function Host() {
			const [open, setOpen] = useState(true);
			return (
				<Modal open={open} title="Example" onClose={() => setOpen(false)}>
					<p>Body</p>
				</Modal>
			);
		}
		await h.render(<Host />);
		expect(document.activeElement).toBe(footerButton("Cancel"));
		await click(footerButton("Cancel"));
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(document.activeElement).toBe(opener);
	});
});

describe("Modal keyboard", () => {
	it("closes on Escape", async () => {
		const h = mount();
		const onClose = vi.fn();
		await h.render(<Fixture onClose={onClose} />);
		await keydown(window as unknown as Window, "Escape");
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("wraps Tab from the last control to the first and Shift+Tab back", async () => {
		const h = mount();
		await h.render(<Fixture withField primaryAction={{ label: "Copy command", onClick: () => {} }} />);
		const first = closeIcon();
		const last = footerButton("Copy command");
		last.focus();
		const forward = await tab(false);
		expect(forward.defaultPrevented).toBe(true);
		expect(document.activeElement).toBe(first);
		const backward = await tab(true);
		expect(backward.defaultPrevented).toBe(true);
		expect(document.activeElement).toBe(last);
	});

	it("leaves Tab alone between the first and last control", async () => {
		const h = mount();
		await h.render(<Fixture withField primaryAction={{ label: "Copy command", onClick: () => {} }} />);
		(dialog().querySelector("#field") as HTMLElement).focus();
		const event = await tab(false);
		expect(event.defaultPrevented).toBe(false);
	});

	it("skips disabled buttons when finding the last control", async () => {
		const h = mount();
		await h.render(<Fixture primaryAction={{ label: "Copy command", onClick: () => {}, disabled: true }} />);
		footerButton("Cancel").focus();
		await tab(false);
		expect(document.activeElement).toBe(closeIcon());
	});

	it("pulls focus back into the dialog when it sits on the dialog itself", async () => {
		const h = mount();
		await h.render(<Fixture primaryAction={{ label: "Copy command", onClick: () => {} }} />);
		(dialog() as HTMLElement).focus();
		const event = await tab(false);
		expect(event.defaultPrevented).toBe(true);
		expect(document.activeElement).toBe(closeIcon());
	});
});

describe("Modal primary action", () => {
	it("ariaDisabled keeps the button focusable, marks it, ignores clicks and points to its reason", async () => {
		const h = mount();
		const onClick = vi.fn();
		await h.render(
			<Fixture primaryAction={{ label: "Copy command", onClick, ariaDisabled: true, ariaDescribedBy: "why" }} />,
		);
		const button = footerButton("Copy command");
		expect(button.getAttribute("aria-disabled")).toBe("true");
		expect(button.hasAttribute("disabled")).toBe(false);
		expect(button.getAttribute("aria-describedby")).toBe("why");
		// Still a tab stop: it is the last control, so Tab from it wraps.
		button.focus();
		await tab(false);
		expect(document.activeElement).toBe(closeIcon());
		await click(button);
		expect(onClick).not.toHaveBeenCalled();
	});

	it("an enabled action calls onClick and carries no aria-disabled", async () => {
		const h = mount();
		const onClick = vi.fn();
		await h.render(<Fixture primaryAction={{ label: "Copy command", onClick }} />);
		const button = footerButton("Copy command");
		expect(button.hasAttribute("aria-disabled")).toBe(false);
		expect(button.hasAttribute("aria-describedby")).toBe(false);
		await click(button);
		expect(onClick).toHaveBeenCalledTimes(1);
	});

	it("disabled still removes the button from interaction", async () => {
		const h = mount();
		await h.render(<Fixture primaryAction={{ label: "Copy command", onClick: () => {}, disabled: true }} />);
		expect(footerButton("Copy command").hasAttribute("disabled")).toBe(true);
	});
});

describe("Modal semantics", () => {
	it("sets aria-describedby on the dialog only when given", async () => {
		const h = mount();
		await h.render(<Fixture />);
		expect(dialog().hasAttribute("aria-describedby")).toBe(false);
		await h.render(<Fixture describedBy="intro" />);
		expect(dialog().getAttribute("aria-describedby")).toBe("intro");
	});

	it("labels the dialog with its own unique title id", async () => {
		const h = mount();
		await h.render(<Fixture title="Add a machine" />);
		const labelledBy = dialog().getAttribute("aria-labelledby") as string;
		expect(labelledBy).not.toBe("");
		expect(labelledBy).not.toBe("modal-title");
		expect(document.getElementById(labelledBy)?.textContent).toBe("Add a machine");
	});
});
