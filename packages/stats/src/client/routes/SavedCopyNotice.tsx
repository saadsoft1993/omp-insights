export function SavedCopyNotice({ savedAt, failed }: { savedAt: number | null; failed: boolean }) {
	if (savedAt === null) return null;
	return (
		<p role="status">
			Showing the copy saved {new Date(savedAt).toLocaleString()};{" "}
			{failed ? "couldn't load the latest." : "loading the latest…"}
		</p>
	);
}
