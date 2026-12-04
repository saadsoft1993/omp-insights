import { Clock } from "lucide-react";
import { usePrincipal } from "../data/me";
import { endingLine } from "../data/people";
import "../routes/hub.css";
import "../routes/settings/access.css";

/**
 * A person's access is about to end (AC-6.4): one line per grant inside the hub's warning window. The hub sends the
 * list in `GET /api/hub/me`; the owner never sees this, and nothing shows when no grant is close to its end.
 */
export function ExpiryBanner() {
	const principal = usePrincipal();
	if (principal.kind !== "person" || principal.person.ending.length === 0) return null;
	return (
		<div className="expiry-banner" role="status" aria-label="Your access is ending">
			{principal.person.ending.map(item => (
				<p key={`${item.scope}`} className="hub-notice" data-tone="warn">
					<Clock size={14} aria-hidden="true" /> {endingLine(item.scope, item.endsInMinutes)}
				</p>
			))}
		</div>
	);
}
