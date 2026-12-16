import { useState } from "react";
import type { JournalEvent } from "../../lib/opc/types";
import { fmtTime } from "../../lib/opc/api";
import { StatusBadge } from "./StatusBadge";

interface Props {
  events: JournalEvent[];
}

export function JournalTimeline({ events }: Props) {
  if (events.length === 0) {
    return <div className="text-sm text-zinc-500">No events yet.</div>;
  }
  return (
    <div className="space-y-2">
      {events.map((e) => (
        <Row key={e.event_id || `${e.seq}-${e.ts}`} e={e} />
      ))}
    </div>
  );
}

function Row({ e }: { e: JournalEvent }) {
  const [open, setOpen] = useState(false);
  const expandable = e.artifact_refs.length > 0 || !!e.error || !!e.ref || !!e.task_id;
  return (
    <div className="border border-zinc-800 rounded bg-zinc-950">
      <button
        type="button"
        onClick={() => expandable && setOpen((o) => !o)}
        className={`w-full text-left flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-3 md:flex-nowrap md:py-2 ${
          expandable ? "hover:bg-zinc-900 cursor-pointer" : "cursor-default"
        }`}
      >
        <span className="font-mono text-xs text-zinc-500 tabular-nums shrink-0">
          {fmtTime(e.ts)}
        </span>
        <span className="text-[10px] uppercase tracking-wide bg-zinc-800 text-zinc-400 px-1.5 py-0.5 rounded shrink-0">
          stage {e.stage ?? "-"}
        </span>
        <span className="text-xs text-zinc-300 shrink-0">
          <span className="font-semibold text-zinc-100">{e.actor}</span>
          <span className="text-zinc-600 mx-1">→</span>
          <span>{e.action}</span>
          {e.target ? (
            <>
              <span className="text-zinc-600 mx-1">·</span>
              <span className="font-mono break-all">{e.target}</span>
            </>
          ) : null}
        </span>
        <span className="basis-full text-sm text-zinc-300 min-w-0 md:basis-auto md:flex-1 md:truncate">
          {e.summary}
        </span>
        <StatusBadge status={e.status} />
      </button>
      {open && expandable ? (
        <div className="px-3 pb-3 pt-1 text-xs text-zinc-300 border-t border-zinc-800 space-y-1">
          {e.task_id ? (
            <div>
              <span className="text-zinc-500">task_id:</span>{" "}
              <span className="font-mono">{e.task_id}</span>
            </div>
          ) : null}
          {e.ref ? (
            <div>
              <span className="text-zinc-500">ref:</span>{" "}
              <span className="font-mono">{e.ref}</span>
            </div>
          ) : null}
          {e.tool ? (
            <div>
              <span className="text-zinc-500">tool:</span>{" "}
              <span className="font-mono">{e.tool}</span>
            </div>
          ) : null}
          {e.artifact_refs.length > 0 ? (
            <div>
              <div className="text-zinc-500">artifact_refs:</div>
              <ul className="list-disc pl-5">
                {e.artifact_refs.map((a) => (
                  <li key={a} className="font-mono break-all">
                    {a}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {e.error ? (
            <div>
              <span className="text-zinc-500">error:</span>{" "}
              <span className="text-red-400 font-mono break-all">{e.error}</span>
            </div>
          ) : null}
          <div className="text-zinc-600">
            seq {e.seq} · {e.ts}
          </div>
        </div>
      ) : null}
    </div>
  );
}
