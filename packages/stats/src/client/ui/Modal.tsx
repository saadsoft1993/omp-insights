import { X } from "lucide-react";
import type React from "react";
import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import "./modal.css";
import { enterOverlay } from "./overlay-stack";

export interface ModalAction {
	label: string;
	onClick: () => void;
	/** Removes the button from the tab order and the accessibility tree. */
	disabled?: boolean;
	/** Keeps the button focusable and announced as disabled; clicks are ignored. */
	ariaDisabled?: boolean;
	/** Id of an element that explains the action, e.g. why it is unavailable. */
	ariaDescribedBy?: string;
}

const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]';

function focusableIn(container: HTMLElement): HTMLElement[] {
	return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(el => {
		if (el.hasAttribute("disabled") || el.hasAttribute("hidden")) return false;
		if (el.getAttribute("tabindex") === "-1") return false;
		if (el.tagName.toLowerCase() === "input" && el.getAttribute("type") === "hidden") return false;
		return true;
	});
}

export interface ModalProps {
	open: boolean;
	title: React.ReactNode;
	/** Called on Esc, overlay click, the close icon, and the cancel button. */
	onClose: () => void;
	/** Confirming action; receives focus whenever it is present and enabled. */
	primaryAction?: ModalAction;
	cancelLabel?: string;
	/** Id of the element inside the dialog that describes it (`aria-describedby`). */
	describedBy?: string;
	/** Element to focus when the dialog opens, instead of the primary or cancel button. Applied on open only. */
	initialFocusRef?: React.RefObject<HTMLElement | null>;
	children: React.ReactNode;
}

/**
 * Centered dialog over a dimmed overlay, portalled to `document.body` so route
 * containers cannot clip it. Focus lands on the primary action (or the cancel
 * button when there is none) and returns to the opener on close.
 */
export function Modal({
	open,
	title,
	onClose,
	primaryAction,
	cancelLabel = "Cancel",
	describedBy,
	initialFocusRef,
	children,
}: ModalProps) {
	const titleId = useId();
	const dialogRef = useRef<HTMLDivElement>(null);
	const initialFocusDoneRef = useRef(false);
	const initialFocusRefRef = useRef(initialFocusRef);
	initialFocusRefRef.current = initialFocusRef;
	const primaryRef = useRef<HTMLButtonElement>(null);
	const cancelRef = useRef<HTMLButtonElement>(null);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	useEffect(() => {
		if (!open) return;
		const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const overlay = enterOverlay();
		const handleKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape" && overlay.isTop()) {
				e.preventDefault();
				onCloseRef.current();
			}
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => {
			window.removeEventListener("keydown", handleKeyDown);
			overlay.release();
			opener?.focus();
		};
	}, [open]);

	const hasPrimary = primaryAction !== undefined;
	const primaryDisabled = primaryAction?.disabled ?? false;
	useEffect(() => {
		if (!open) {
			initialFocusDoneRef.current = false;
			return;
		}
		const custom = initialFocusRefRef.current?.current;
		if (custom) {
			// Later primary-state changes must not pull focus out of a field the user is typing in.
			if (!initialFocusDoneRef.current) custom.focus();
			initialFocusDoneRef.current = true;
			return;
		}
		const target = hasPrimary && !primaryDisabled ? primaryRef.current : cancelRef.current;
		target?.focus();
	}, [open, hasPrimary, primaryDisabled]);

	if (!open) return null;

	const handleOverlayClick = (e: React.MouseEvent<HTMLDivElement>) => {
		if (e.target === e.currentTarget) onClose();
	};

	const handleDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
		if (e.key !== "Tab") return;
		const dialog = dialogRef.current;
		if (!dialog) return;
		const items = focusableIn(dialog);
		if (items.length === 0) {
			e.preventDefault();
			dialog.focus();
			return;
		}
		const first = items[0]!;
		const last = items[items.length - 1]!;
		const active = document.activeElement;
		const inside = active instanceof HTMLElement && items.includes(active);
		if (e.shiftKey) {
			if (!inside || active === first) {
				e.preventDefault();
				last.focus();
			}
		} else if (!inside || active === last) {
			e.preventDefault();
			first.focus();
		}
	};

	const primaryBlocked = primaryAction?.ariaDisabled === true;

	return createPortal(
		<div className="modal-overlay" onClick={handleOverlayClick} role="presentation">
			<div
				ref={dialogRef}
				className="modal"
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
				aria-describedby={describedBy}
				tabIndex={-1}
				onKeyDown={handleDialogKeyDown}
			>
				<div className="modal-header">
					<h2 id={titleId} className="modal-title">
						{title}
					</h2>
					<button
						type="button"
						className="btn"
						data-variant="ghost"
						data-icon="true"
						data-size="sm"
						onClick={onClose}
						aria-label="Close"
					>
						<X size={15} />
					</button>
				</div>
				<div className="modal-body">{children}</div>
				<div className="modal-footer">
					<button ref={cancelRef} type="button" className="btn" onClick={onClose}>
						{cancelLabel}
					</button>
					{primaryAction && (
						<button
							ref={primaryRef}
							type="button"
							className="btn"
							data-variant="primary"
							onClick={primaryBlocked ? undefined : primaryAction.onClick}
							disabled={primaryAction.disabled}
							aria-disabled={primaryBlocked ? true : undefined}
							aria-describedby={primaryAction.ariaDescribedBy}
						>
							{primaryAction.label}
						</button>
					)}
				</div>
			</div>
		</div>,
		document.body,
	);
}
