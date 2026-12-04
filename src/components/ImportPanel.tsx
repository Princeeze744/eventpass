"use client";

import { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { UploadCloud, Download, Loader2, X, AlertTriangle, Check, Copy } from "lucide-react";

/* ------------------------------------------------------------------
   What the import route now tells us.

   It used to return two numbers and we printed both: "76 added, 4
   skipped". The host then exported the list, opened two spreadsheets
   side by side, and worked out by hand which four. Usually they were
   not failures at all - just guests already on the list from an
   earlier upload.

   Every one of these fields was already being sent back. We were
   throwing them away on the floor.
------------------------------------------------------------------ */
type Problem = { line: number; name: string; reason?: string };

type Report = {
  added: number;
  updated: number;
  already: number;
  rejected: number;
  repaired: number;
  noPhone: number;
  total: number;
  headerDetected: boolean;
  groupDetected: boolean;
  groups: string[];
  problems: Problem[];
  duplicates: string[];
};

export default function ImportPanel({
  slug, adminKey, onDone,
}: {
  slug: string; adminKey: string; onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState("");
  const [autoApprove, setAutoApprove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [report, setReport] = useState<Report | null>(null);
  const [copied, setCopied] = useState(false);

  async function importList() {
    if (!list.trim() || busy) return;
    setBusy(true);
    setMsg("");
    setReport(null);
    setCopied(false);

    let res: Response;
    let data: Partial<Report> & { error?: string } = {};
    try {
      res = await fetch("/api/e/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug, adminKey, list, autoApprove }),
      });
      data = await res.json().catch(() => ({}));
    } catch {
      setBusy(false);
      setMsg("Could not reach the server. Check your connection and try again.");
      return;
    }
    setBusy(false);

    if (!res.ok) {
      setMsg(data.error || "Import failed.");
      return;
    }

    const r: Report = {
      added: data.added ?? 0,
      updated: data.updated ?? 0,
      already: data.already ?? 0,
      rejected: data.rejected ?? 0,
      repaired: data.repaired ?? 0,
      noPhone: data.noPhone ?? 0,
      total: data.total ?? 0,
      headerDetected: Boolean(data.headerDetected),
      groupDetected: Boolean(data.groupDetected),
      groups: data.groups ?? [],
      problems: data.problems ?? [],
      duplicates: data.duplicates ?? [],
    };
    setReport(r);

    /* Clear the box only when every row landed. If something was
       rejected, the host needs those lines in front of them to fix
       and re-import - wiping the textarea would make them go and
       find the spreadsheet again. */
    if (r.problems.length === 0) setList("");

    onDone();
  }

  async function handleFile(f: File) {
    const text = await f.text();
    const lines = text.split(/\r?\n/).filter(Boolean);
    setList(lines.join("\n"));
    setReport(null);
    setMsg("");
    setOpen(true);
  }

  async function exportCsv() {
    const res = await fetch("/api/e/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug, adminKey }),
    });
    if (!res.ok) return;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${slug}-guests.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  /* the report as plain text, so the host can paste it to whoever
     sent them the spreadsheet instead of retyping it */
  function reportText(r: Report): string {
    const out: string[] = [];
    out.push(`Import report - ${r.total} rows`);
    out.push(`${r.added} added, ${r.updated} updated, ${r.already} already on the list, ${r.rejected} not accepted`);
    if (r.repaired) out.push(`${r.repaired} international number(s) repaired`);
    if (r.problems.length) {
      out.push("");
      out.push("Needs fixing:");
      for (const p of r.problems) out.push(`  line ${p.line}  ${p.name}${p.reason ? ` - ${p.reason}` : ""}`);
    }
    return out.join("\n");
  }

  async function copyReport() {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(reportText(report));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard blocked - no harm, the text is on screen anyway */
    }
  }

  const btn = "flex items-center gap-2 sb-ghost px-5 py-2.5 text-[10px] uppercase tracking-[0.15em] text-white/70 font-[family-name:var(--font-sans)]";

  return (
    <>
      <div className="flex flex-wrap gap-2">
        <button onClick={() => { setOpen(true); setReport(null); setMsg(""); }} className={btn}>
          <UploadCloud className="h-3.5 w-3.5 text-[#c9a227]" /> Import guests
        </button>
        <label className={`${btn} cursor-pointer`}>
          <UploadCloud className="h-3.5 w-3.5 text-[#c9a227]" /> Upload CSV
          <input type="file" accept=".csv,.txt" className="hidden" onChange={(e) => e.target.files?.[0] && handleFile(e.target.files[0])} />
        </label>
        <button onClick={exportCsv} className={btn}>
          <Download className="h-3.5 w-3.5 text-[#c9a227]" /> Export list
        </button>
      </div>

      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-5 py-8 backdrop-blur-sm"
          >
            <motion.div
              initial={{ opacity: 0, y: 30, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 20 }}
              className="max-h-full w-full max-w-[560px] overflow-y-auto sb-panel p-6"
            >
              <div className="flex items-start justify-between">
                <div>
                  <h3 className="font-[family-name:var(--font-serif)] text-3xl text-[#c9a227]">Import guests</h3>
                  <p className="mt-2 text-[12px] text-white/45 font-[family-name:var(--font-sans)]">
                    One guest per line: <span className="text-white/70">Name, Phone, Category, Party size, Email</span>
                  </p>
                  {/* the single most common cause of a guest never being
                      messaged, said before they upload rather than after */}
                  <p className="mt-1.5 text-[11px] text-white/35 font-[family-name:var(--font-sans)]">
                    Numbers outside Nigeria need the country code with a plus — <span className="text-white/60">+44 7700 900123</span>
                  </p>
                </div>
                <button onClick={() => setOpen(false)} className="rounded-full border border-white/10 p-2 text-white/50">
                  <X className="h-4 w-4" />
                </button>
              </div>

              <textarea
                value={list}
                onChange={(e) => setList(e.target.value)}
                rows={9}
                placeholder={"Amara Johnson, 08031234567, VIP, 1, amara@email.com\nEmeka Eze, 07069876543, Family, 1, emeka@email.com\nFatima Bello, +44 7700 900123, Guest, 1\nChidi Okonkwo"}
                className="mt-5 w-full resize-y rounded-2xl border border-white/10 bg-black/50 px-4 py-3 font-mono text-[12px] text-[#f5f1ea] outline-none focus:border-[#c9a227]/60"
              />

              <label className="mt-4 flex items-center gap-3 text-[12px] text-white/60 font-[family-name:var(--font-sans)]">
                <input type="checkbox" checked={autoApprove} onChange={(e) => setAutoApprove(e.target.checked)} className="h-4 w-4 accent-[#c9a227]" />
                Approve these guests immediately
              </label>

              {msg && (
                <p className="mt-4 rounded-2xl border border-red-500/30 bg-red-500/[0.07] px-4 py-3 text-[12px] text-red-300 font-[family-name:var(--font-sans)]">
                  {msg}
                </p>
              )}

              {/* ---------------- the report ---------------- */}
              {report && (
                <div className="mt-4 rounded-2xl border border-white/10 bg-black/40 px-4 py-4 font-[family-name:var(--font-sans)]">
                  <div className="flex items-start justify-between gap-3">
                    <p className="text-[12px] text-white/70">
                      <span className="text-[#c9a227]">{report.added} added</span>
                      {report.updated > 0 && <> · {report.updated} updated</>}
                      {report.already > 0 && <> · {report.already} already on the list</>}
                      {report.rejected > 0 && <> · <span className="text-red-300">{report.rejected} not accepted</span></>}
                      <span className="text-white/35"> — of {report.total} rows</span>
                    </p>
                    <button
                      onClick={copyReport}
                      className="flex shrink-0 items-center gap-1.5 rounded-full border border-white/15 px-3 py-1.5 text-[10px] uppercase tracking-[0.12em] text-white/55"
                    >
                      {copied ? <><Check className="h-3 w-3 text-emerald-400" /> Copied</> : <><Copy className="h-3 w-3" /> Copy</>}
                    </button>
                  </div>

                  {report.repaired > 0 && (
                    <p className="mt-2.5 text-[11.5px] text-emerald-400/90">
                      {report.repaired} international number{report.repaired === 1 ? "" : "s"} repaired — these will now reach the right phone.
                    </p>
                  )}

                  {report.noPhone > 0 && (
                    <p className="mt-2 text-[11.5px] text-white/40">
                      {report.noPhone} guest{report.noPhone === 1 ? " has" : "s have"} no phone number, so they cannot be sent a WhatsApp invitation.
                    </p>
                  )}

                  {report.groupDetected && report.groups.length > 0 && (
                    <p className="mt-2 text-[11.5px] text-white/40">
                      Groups picked up: <span className="text-white/60">{report.groups.join(", ")}</span>
                    </p>
                  )}

                  {!report.headerDetected && (
                    <p className="mt-2 text-[11.5px] text-white/35">
                      No header row found, so the columns were read in order: name, phone, category, party size, email.
                    </p>
                  )}

                  {/* every row that did not become a guest, by name */}
                  {report.problems.length > 0 && (
                    <div className="mt-4 border-t border-white/[0.07] pt-3.5">
                      <p className="flex items-center gap-2 text-[11px] uppercase tracking-[0.18em] text-red-300">
                        <AlertTriangle className="h-3.5 w-3.5" /> Needs fixing
                      </p>
                      <ul className="mt-2.5 space-y-2">
                        {report.problems.map((p, i) => (
                          <li key={`${p.line}-${i}`} className="text-[11.5px] leading-relaxed">
                            <span className="text-white/30">line {p.line}</span>{" "}
                            <span className="text-white/80">{p.name}</span>
                            {p.reason && <span className="block text-white/45">{p.reason}</span>}
                          </li>
                        ))}
                      </ul>
                      <p className="mt-3 text-[11px] text-white/35">
                        Fix these lines in the box above and press Import again. The guests that went in already will not be duplicated.
                      </p>
                    </div>
                  )}

                  {report.duplicates.length > 0 && report.problems.length === 0 && (
                    <p className="mt-3 text-[11.5px] text-white/40">
                      Already on the list: <span className="text-white/60">{report.duplicates.slice(0, 12).join(", ")}</span>
                      {report.duplicates.length > 12 && <span className="text-white/30"> and {report.duplicates.length - 12} more</span>}
                    </p>
                  )}
                </div>
              )}

              <div className="mt-6 flex gap-3">
                <button onClick={importList} disabled={busy} className="flex min-h-[48px] flex-1 items-center justify-center gap-2 sb-btn text-[11px] uppercase tracking-[0.2em] font-semibold text-[#080807] font-[family-name:var(--font-sans)] disabled:opacity-60">
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : report ? "Import again" : "Import"}
                </button>
                <button onClick={() => setOpen(false)} className="sb-ghost px-6 text-[11px] uppercase tracking-[0.2em] text-white/60 font-[family-name:var(--font-sans)]">
                  {report ? "Done" : "Close"}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
