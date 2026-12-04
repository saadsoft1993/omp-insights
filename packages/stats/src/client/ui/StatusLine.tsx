import type { ReactNode } from "react";
import type { CueTone } from "../app/machine-state";
import "./status-line.css";

export interface StatusLineProps {
	/** What to say; nothing (null) leaves the line empty but in place. */
	children?: ReactNode;
	/** The full text for the tooltip (the line itself never wraps or grows). */
	title?: string;
	tone?: CueTone;
}

/**
 * The page's one status line: always rendered, one line, fixed height. Every machine cue (held, unreachable,
 * connecting) and the stream state go here instead of inserting a banner above the content.
 */
export function StatusLine({ children, title, tone = "dim" }: StatusLineProps) {
	return (
		<p
			className="status-line"
			role="status"
			data-tone={tone === "dim" ? undefined : tone}
			title={title ?? (typeof children === "string" ? children : undefined)}
		>
			{children ? <span>{children}</span> : null}
		</p>
	);
}
