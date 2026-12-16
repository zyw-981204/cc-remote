interface Props {
  current: number;
  total?: number;
}

/** 6 段 stage 0..5 进度条；filled 用 emerald 与 cc-remote 现有 chat status 一致。 */
export function StageBar({ current, total = 5 }: Props) {
  const cells = [];
  for (let i = 0; i <= total; i++) {
    const filled = i <= current && current > 0;
    cells.push(
      <div
        key={i}
        className={`flex-1 h-1.5 rounded-sm ${
          filled ? "bg-emerald-500" : "bg-zinc-800"
        }`}
        title={`Stage ${i}`}
      />,
    );
  }
  return (
    <div className="flex items-center gap-2">
      <div className="flex gap-1 flex-1">{cells}</div>
      <div className="text-xs text-zinc-500 tabular-nums">
        {current}/{total}
      </div>
    </div>
  );
}
