import { Component, type ReactNode } from "react";
import { ErrorState } from "../ui/States";

interface Props {
	children: ReactNode;
}

/**
 * Catches a page whose code could not be loaded. A page's chunk has a content-hashed name, so a tab opened before the
 * dashboard was updated asks for a file that no longer exists; the fix is a reload, not a blank screen. One boundary
 * per page keeps every other page usable.
 */
export class RouteBoundary extends Component<Props, { error: Error | null }> {
	override state: { error: Error | null } = { error: null };

	static getDerivedStateFromError(error: unknown): { error: Error } {
		return { error: error instanceof Error ? error : new Error(String(error)) };
	}

	override render(): ReactNode {
		if (!this.state.error) return this.props.children;
		return (
			<ErrorState
				error="This page could not be loaded. The dashboard may have been updated since this tab opened."
				detail={this.state.error.message}
				retryLabel="Reload"
				onRetry={() => location.reload()}
			/>
		);
	}
}
