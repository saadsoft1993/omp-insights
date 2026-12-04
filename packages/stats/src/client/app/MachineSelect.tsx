import { useEffect, useRef, useState } from "react";
import { isLastKnown, machineAtOf, type MachineState, machineStateOf } from "./machine-state";
import {
	ALL_MACHINES,
	type FleetMachine,
	selectMachine,
	useFleet,
	useFleetListProblem,
	useSelectedMachine,
} from "./machine";
import { MachineName } from "./MachineName";

/** A machine that is only quiet (one missed try) counts as healthy: nothing in the selector changes for it. */
function isHealthy(machine: FleetMachine): boolean {
	const state = machineStateOf(machine);
	return state === "fresh" || state === "quiet";
}

function stateWord(state: MachineState): string {
	if (state === "unreachable") return "unreachable";
	if (state === "connecting") return "connecting";
	if (state === "held") return "last known, reconnecting";
	return "reachable";
}

export function MachineSelect() {
	const fleet = useFleet();
	const selected = useSelectedMachine();
	const listProblem = useFleetListProblem();
	const [open, setOpen] = useState(false);
	const root = useRef<HTMLDivElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (!open) return;
		root.current?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]')?.focus();
		const close = (event: PointerEvent) => {
			if (!root.current?.contains(event.target as Node)) setOpen(false);
		};
		document.addEventListener("pointerdown", close);
		return () => document.removeEventListener("pointerdown", close);
	}, [open]);
	if (!fleet || !selected) return null;
	const chosen = fleet.find(machine => machine.id === selected);
	const options = [{ id: ALL_MACHINES, name: "All machines" }, ...fleet];
	return (
		<div className="machine-dropdown" ref={root}>
			<button
				ref={trigger}
				type="button"
				className="machine-dropdown-trigger"
				aria-label="Machine"
				title={`${
					chosen
						? `${chosen.name}: ${stateWord(machineStateOf(chosen))}`
						: `${fleet.filter(machine => machineStateOf(machine) === "unreachable").length} unreachable`
				}${listProblem ? `. Showing the last known machines: ${listProblem}` : ""}`}
				data-list-problem={listProblem ? "true" : undefined}
				aria-haspopup="listbox"
				aria-expanded={open}
				onClick={() => setOpen(value => !value)}
				onKeyDown={event => {
					if (event.key === "ArrowDown" || event.key === "ArrowUp") {
						event.preventDefault();
						setOpen(true);
					}
				}}
			>
				<span className="machine-dropdown-dots" aria-hidden="true">
					{(chosen ? [chosen] : fleet).map(machine => (
						<span key={machine.id} data-ok={isHealthy(machine)} />
					))}
				</span>
				{chosen ? <MachineName name={chosen.name} /> : "All machines"} <span aria-hidden="true">▾</span>
			</button>
			{open && (
				<div
					className="machine-dropdown-menu"
					role="listbox"
					aria-label="Choose machine"
					onKeyDown={event => {
						if (event.key === "Escape") {
							event.preventDefault();
							setOpen(false);
							trigger.current?.focus();
							return;
						}
						if (
							event.key !== "ArrowDown" &&
							event.key !== "ArrowUp" &&
							event.key !== "Home" &&
							event.key !== "End"
						)
							return;
						event.preventDefault();
						const buttons = Array.from(
							root.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [],
						);
						const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
						const next =
							event.key === "Home"
								? 0
								: event.key === "End"
									? buttons.length - 1
									: (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
						buttons[next]?.focus();
					}}
				>
					{options.map(option => {
						const machine = fleet.find(item => item.id === option.id);
						return (
							<button
								key={option.id}
								type="button"
								role="option"
								aria-selected={selected === option.id}
								onClick={() => {
									selectMachine(option.id);
									setOpen(false);
									trigger.current?.focus();
								}}
							>
								<span className="machine-dropdown-dots" aria-hidden="true">
									{(machine ? [machine] : fleet).map(item => (
										<span key={item.id} data-ok={isHealthy(item)} />
									))}
								</span>
								<span className="machine-dropdown-text">
									<strong>{option.name}</strong>
									{machine && (
										<small>
											{machineStateOf(machine) === "unreachable"
												? "Unreachable"
												: machineStateOf(machine) === "connecting"
													? "Connecting"
													: isLastKnown(machineStateOf(machine))
														? `Last known${machineAtOf(machine) ? ` as of ${new Date(machineAtOf(machine) ?? 0).toLocaleTimeString()}` : ""} · reconnecting`
														: "Reachable"}
											{machine.latencyMs != null ? ` · ${machine.latencyMs} ms` : ""}
											{machine.version ? ` · ${machine.version}` : ""}
											{machine.lastOkAt ? ` · last seen ${new Date(machine.lastOkAt).toLocaleString()}` : ""}
										</small>
									)}
								</span>
								<span className="machine-dropdown-check" aria-hidden="true">
									{selected === option.id ? "✓" : ""}
								</span>
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
}
