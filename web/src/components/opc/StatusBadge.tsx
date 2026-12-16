interface Props {
  status: string;
}

export function StatusBadge({ status }: Props) {
  const s = (status || "").toLowerCase();
  let cls = "bg-zinc-800 text-zinc-400";
  if (s === "ok") cls = "bg-emerald-900/60 text-emerald-300";
  else if (s === "error" || s === "fail" || s === "failed")
    cls = "bg-red-900/60 text-red-300";
  else if (s === "warn" || s === "warning") cls = "bg-amber-900/60 text-amber-300";
  else if (s === "closed") cls = "bg-zinc-700 text-zinc-200";
  else if (s === "active") cls = "bg-sky-900/60 text-sky-300";
  return (
    <span
      className={`inline-block px-1.5 py-0.5 rounded text-[10px] uppercase tracking-wide font-medium ${cls}`}
    >
      {status || "—"}
    </span>
  );
}
