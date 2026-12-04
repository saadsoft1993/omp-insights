import type { ReactNode } from "react";
import { formatMessageCost } from "../data/formatters";
import type { MessageStats } from "../types";
import { type Column, Table } from "./Table";

/** The API-equivalent cost column the request and failure logs share. */
export const REQUEST_COST_COLUMN: Column<MessageStats> = {
	key: "cost",
	header: "Cost",
	title: "API-equivalent estimate",
	align: "right",
	sort: row => row.usage.cost.total,
	render: row => <span className="num">{formatMessageCost(row, 4)}</span>,
};

/** The machine a merged fleet row came from; plain rows have none. */
function machineOf(row: MessageStats): string | undefined {
	return (row as MessageStats & { machine?: string }).machine;
}

/** A dense request log, newest first, where clicking a stored request opens it. */
export function RequestTable({
	rows,
	columns,
	limit,
	empty,
	onRequestClick,
}: {
	rows: readonly MessageStats[];
	columns: readonly Column<MessageStats>[];
	limit: number;
	empty: ReactNode;
	onRequestClick: (id: number, machine?: string) => void;
}) {
	return (
		<Table
			rows={rows}
			rowKey={row => `${machineOf(row) ?? ""}:${row.id ?? `${row.sessionFile}:${row.entryId}`}`}
			onRowClick={row => row.id !== undefined && onRequestClick(row.id, machineOf(row))}
			columns={columns}
			initialSort={{ key: "time", dir: "desc" }}
			limit={limit}
			dense
			empty={empty}
		/>
	);
}
