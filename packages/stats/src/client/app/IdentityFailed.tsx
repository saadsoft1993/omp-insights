import { ErrorState } from "../ui";

/** The hub did not say who this browser is. Nothing is shown until it does; asking again is the only action. */
export function IdentityFailed({ message, retry }: { message: string; retry: () => void }) {
	return (
		<main className="app-connecting">
			<ErrorState error={message} onRetry={retry} retryLabel="Retry" />
		</main>
	);
}
