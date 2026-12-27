export default function SummaryCard({ summaries }) {
  if (!Array.isArray(summaries) || summaries.length === 0) return null;

  const latest = summaries[summaries.length - 1];

  return (
    <section
      aria-label="Innings summary"
      className="mb-3 rounded-xl border border-emerald-500/25 bg-emerald-500/5 p-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold text-emerald-300">
          Innings {latest.innings} summary · Cycle {latest.cycle}
        </p>
        {latest.source && (
          <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-slate-400">
            {latest.source}
          </span>
        )}
      </div>
      <p className="mt-1.5 text-sm text-slate-100">{latest.text}</p>
      {Array.isArray(latest.highlights) && latest.highlights.length > 0 && (
        <ul className="mt-2 list-disc space-y-0.5 pl-4 text-xs text-slate-300">
          {latest.highlights.map((h, idx) => (
            <li key={idx}>{h}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
