import { useId } from "react";
import { channelName, stepTitle, type Journey } from "./lib/journey";

// Rank by longest path so merges always appear after both of their inputs.
// Leave cyclic, unfinished drafts available in the JSON inspector.
function layout(graph: { nodes: { id: string }[]; edges: { from: string; to: string }[] }) {
  const positions = new Map<string, { x: number; y: number }>();
  let remaining = graph.nodes;
  let column = 0;
  let height = 0;
  while (remaining.length) {
    const ready = remaining.filter((node) =>
      graph.edges.every((e) => e.to !== node.id || positions.has(e.from)),
    );
    if (!ready.length) return;
    ready.forEach((node, row) => positions.set(node.id, { x: 8 + column * 246, y: 8 + row * 118 }));
    height = Math.max(height, ready.length * 118);
    column++;
    remaining = remaining.filter((n) => !positions.has(n.id));
  }
  return { positions, width: column * 246 - 80, height };
}

export function WorkflowDiagram({
  journey,
  selected,
  onSelect,
}: {
  journey: Journey;
  selected?: string;
  onSelect?: (id: string) => void;
}) {
  const marker = useId();
  const { graph: pinned, branched } = journey;
  const added = journey.nodes.filter((n) => n.runtime);
  const graph = {
    nodes: [...pinned.nodes, ...added.map((n) => n.step)],
    edges: [
      ...pinned.edges,
      ...added.map((n, i) => ({
        id: n.step.id,
        from: added[i - 1]?.step.id ?? n.runtime!.origin_step_id,
        to: n.step.id,
        trigger: "continued",
      })),
    ],
    startNodeId: pinned.startNodeId,
  };
  const diagram = layout(graph);
  if (!diagram || !graph.nodes.length) return <p>Connect the steps without loops to see the workflow.</p>;
  const { positions, width, height } = diagram;
  let lanes = 0;
  const edges = graph.edges.map((edge) => {
    const a = positions.get(edge.from);
    const b = positions.get(edge.to);
    if (!a || !b) return null;
    const backup = edge.trigger === "on_failure";
    const alternate = backup || edge.trigger === "timeout";
    const x = a.x + 146,
      y = a.y + (alternate ? 38 : 18);
    const end = b.y + (alternate ? 38 : 18);
    const long = b.x - a.x > 246;
    const track = long ? height + 22 + 28 * lanes++ : (y + end) / 2;
    const path = long
      ? `M${x} ${y} h18 V${track} H${b.x - 18} V${end} H${b.x - 3}`
      : `M${x} ${y} C${x + 48} ${y} ${b.x - 48} ${end} ${b.x - 3} ${end}`;
    return (
      <g key={edge.id} className={backup ? "text-teal-700" : "text-slate-600"}>
        <title>
          {edge.id} · {edge.from} → {edge.to} · {edge.trigger}
        </title>
        <path
          d={path}
          stroke="currentColor"
          strokeDasharray={alternate ? "4 3" : undefined}
          fill="none"
          markerEnd={`url(#${marker})`}
        />
        <text
          x={(x + b.x) / 2}
          y={track + 4}
          fill="currentColor"
          textAnchor="middle"
          stroke="white"
          strokeWidth="5"
          paintOrder="stroke"
        >
          {edge.trigger}
        </text>
      </g>
    );
  });
  const slot = !branched && !added.length ? positions.get(graph.startNodeId) : undefined;
  const bottom = height + lanes * 28;
  return (
    <div className="overflow-auto py-3">
      <svg
        role="group"
        aria-label="Workflow steps and paths"
        width={Math.max(width, 250)}
        height={bottom + (slot ? 56 : 10)}
        fontSize={12}
      >
        <defs>
          <marker
            id={marker}
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="7"
            markerHeight="7"
            orient="auto"
          >
            <path d="M0 0L8 4L0 8Z" fill="currentColor" />
          </marker>
        </defs>
        {edges}
        {slot && (
          <g className="text-amber-700">
            <path
              d={`M${slot.x + 6} ${slot.y + 54} V${bottom + 28} h22`}
              fill="none"
              stroke="currentColor"
              strokeDasharray="4 4"
            />
            <rect
              x={slot.x + 28}
              y={bottom + 10}
              width="186"
              height="36"
              fill="white"
              stroke="currentColor"
              strokeDasharray="4 4"
              rx="8"
            />
            <text x={slot.x + 40} y={bottom + 33} fill="currentColor">
              No reply branch configured
            </text>
          </g>
        )}
        {graph.nodes.map((step) => {
          const { x, y } = positions.get(step.id)!;
          const node = journey.nodes.find((n) => n.step.id === step.id);
          const title = node?.title ?? stepTitle(pinned.nodes.find((n) => n.id === step.id)!);
          const select = node && onSelect ? () => onSelect(step.id) : undefined;
          return (
            <g
              key={step.id}
              transform={`translate(${x} ${y})`}
              role={select ? "button" : undefined}
              tabIndex={select ? 0 : undefined}
              className={select ? "cursor-pointer" : undefined}
              onClick={select}
              onKeyDown={(e) => {
                if (select && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  select();
                }
              }}
            >
              <title>{step.id}</title>
              <rect
                width="146"
                height="54"
                rx="9"
                stroke={selected === step.id ? "#0d9488" : "var(--line)"}
                strokeDasharray={node?.state === "cancelled" ? "4 3" : undefined}
                fill={node?.runtime && node.state !== "cancelled" ? "#f0fdfa" : "#faf9f7"}
              />
              <text x="12" y="21" fill="var(--ink)" fontWeight="600">
                {title.slice(0, 20)}
              </text>
              <text x="12" y="40" fill="var(--muted)">
                {node?.runtime || node?.state === "cancelled"
                  ? node.label
                  : step.id.length > 17
                    ? step.id.slice(0, 16) + "…"
                    : step.id}
              </text>
              {step.type === "send" && step.fallbackChannel && (
                <g className="text-teal-700">
                  <path d="M24 54v12q0 12 12 12h10" stroke="currentColor" strokeDasharray="4 3" fill="none" />
                  <text x="48" y="82" fill="currentColor">
                    {channelName[step.fallbackChannel]} backup
                  </text>
                </g>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
