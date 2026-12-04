import type { AskOthers, AskValues } from "./session-ask";

/** What was typed into a question's form, kept apart from the form so it survives the form unmounting and mounting again. */
export interface AskDraft {
	values: AskValues;
	others: AskOthers;
}

/** The page-wide store of typed answers, keyed by machine, session and question (see {@link askDraftKey}). */
const drafts = new Map<string, AskDraft>();

export const askDrafts = {
	read: (key: string): AskDraft | undefined => drafts.get(key),
	write: (key: string, draft: AskDraft): void => void drafts.set(key, draft),
	clear: (key: string): void => void drafts.delete(key),
};

export function askDraftKey(machine: string | undefined, sessionId: string, askId: string): string {
	return `${machine ?? ""}/${sessionId}/${askId}`;
}

/** Tests only. */
export function clearAskDraftsForTests(): void {
	drafts.clear();
}
