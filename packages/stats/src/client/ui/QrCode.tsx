import { useMemo } from "react";
import { encode } from "uqr";

/** Text as a QR code: black on white whatever the theme, so a phone camera can read it. */
export function QrCode({ text, label }: { text: string; label: string }) {
	const qr = useMemo(() => {
		const { data } = encode(text, { ecc: "M", border: 0 });
		const n = data.length;
		let d = "";
		for (let y = 0; y < n; y++) {
			for (let x = 0; x < n; x++) {
				if (data[y][x]) d += `M${x} ${y}h1v1h-1z`;
			}
		}
		return { n, d };
	}, [text]);
	return (
		<svg
			className="pair-qr"
			viewBox={`-4 -4 ${qr.n + 8} ${qr.n + 8}`}
			role="img"
			aria-label={label}
			shapeRendering="crispEdges"
		>
			<rect x={-4} y={-4} width={qr.n + 8} height={qr.n + 8} fill="#fff" />
			<path fill="#000" d={qr.d} />
		</svg>
	);
}
