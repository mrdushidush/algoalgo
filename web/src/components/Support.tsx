"use client";

// Donations: a Support button in the header and its panel. The panel shows
// a QR code any Algorand wallet scans (an ARC-26 URI, `algorand://ADDRESS?
// amount=…` in microALGO, so Pera and Defly open a send screen with the
// amount filled in), the address to copy, and what came in so far.
// Donations are read from the chain by the server (adx/social.py), so each
// one also runs in the live tape the block it lands in.
//
// No address configured on the server (ADX_DONATION_ADDRESS): no button.
// A production build shows the server's address only if it is the one
// pinned at build time (NEXT_PUBLIC_DONATION_ADDRESS, web/.env.production):
// a tampered feed can't swap in another address. deploy/README.md has the
// steps for setting it.

import qrcode from "qrcode-generator";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { fmtAmount, fmtInt, fmtUsd, loraAccount } from "@/lib/format";
import { useLive } from "@/lib/store";
import { Addr } from "./Addr";
import { AssetIcon, ticker } from "./AssetIcon";

const AMOUNTS = [5, 20, 50, 100];

const PINNED = process.env.NEXT_PUBLIC_DONATION_ADDRESS || "";

/** The address to show: well-formed, and in production the pinned one. */
function shownAddress(addr: string | undefined): string | null {
  if (!addr || !/^[A-Z2-7]{58}$/.test(addr)) return null;
  if (PINNED ? addr !== PINNED : process.env.NODE_ENV === "production") return null;
  return addr;
}

function ago(ts: number): string {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400 * 2) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** The QR code as crisp SVG squares: dark on white whatever the theme,
 * with a quiet zone, which is what phone cameras need. */
function Qr({ text, size = 196 }: { text: string; size?: number }) {
  const { n, path } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = "";
    for (let r = 0; r < n; r++)
      for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 2},${r + 2}h1v1h-1z`;
    return { n, path: d };
  }, [text]);
  return (
    <svg className="qr" width={size} height={size} viewBox={`0 0 ${n + 4} ${n + 4}`} role="img" aria-label="QR code to donate">
      <rect width={n + 4} height={n + 4} fill="#fff" rx="1.5" />
      <path d={path} fill="#111" shapeRendering="crispEdges" />
    </svg>
  );
}

/** The button that opens the panel: the header's on a desktop; phones hide
 *  that one and show `className="chip support-chip"` in the settings fold. */
export function SupportButton({ className = "support-btn" }: { className?: string }) {
  const donate = useLive((s) => s.donate);
  const [open, setOpen] = useState(false);
  if (!donate || !shownAddress(donate.address)) return null;
  return (
    <>
      <button className={className} onClick={() => setOpen(true)} title="This page runs on donations">
        <span className="hrt" aria-hidden>
          ♥
        </span>
        Support
      </button>
      {/* On <body>: the sticky header's backdrop blur would otherwise be
          the panel's containing block, and clip it. */}
      {open && createPortal(<SupportPanel onClose={() => setOpen(false)} />, document.body)}
    </>
  );
}

function SupportPanel({ onClose }: { onClose: () => void }) {
  const donate = useLive((s) => s.donate);
  const meta = useLive((s) => s.meta);
  const algoUsd = useLive((s) => s.algoUsd);
  const [amount, setAmount] = useState(20);
  const [custom, setCustom] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const address = shownAddress(donate?.address);
  if (!donate || !address) return null;
  const algo = custom ? Math.max(0, Number(custom) || 0) : amount;
  const micro = Math.round(algo * 1e6);
  const uri = micro > 0 ? `algorand://${address}?amount=${micro}` : `algorand://${address}`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {}
  };

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal card" role="dialog" aria-modal="true" aria-labelledby="support-title" onClick={(e) => e.stopPropagation()}>
        <button className="modal-x" onClick={onClose} aria-label="Close">
          ✕
        </button>
        <h2 id="support-title">
          <span className="hrt" aria-hidden>
            ♥
          </span>{" "}
          Keep the heartbeat going
        </h2>
        <p className="muted">
          This page is free and open source: no ads, no sign-up, no trackers. Crypto, stock and metal prices load from
          Hyperliquid&apos;s public API, straight into your browser. Vestige closed on December 31, 2026, and we&apos;re
          building what comes next, in the open. Donations pay for the block data and the servers.
        </p>

        <div className="support-grid">
          <div className="qr-wrap">
            <Qr text={uri} />
            <span className="faint">Scan with Pera, Defly or any Algorand wallet</span>
          </div>
          <div className="support-side">
            <div className="label">Amount</div>
            <div className="seg amounts" role="group" aria-label="Amount in ALGO">
              {AMOUNTS.map((a) => (
                <button
                  key={a}
                  aria-pressed={!custom && amount === a}
                  onClick={() => {
                    setCustom("");
                    setAmount(a);
                  }}
                >
                  {a}
                </button>
              ))}
              <input
                className="custom"
                inputMode="decimal"
                placeholder="other"
                value={custom}
                onChange={(e) => setCustom(e.target.value.replace(/[^0-9.]/g, "").slice(0, 10))}
                aria-label="Another amount in ALGO"
              />
            </div>
            <div className="muted small">
              {fmtAmount(algo)} ALGO{algoUsd ? ` ≈ ${fmtUsd(algo * algoUsd)}` : ""}
            </div>

            <div className="label" style={{ marginTop: 12 }}>
              Address
            </div>
            <div className="addr">
              <code title={address}>{address}</code>
              <button className="chip" onClick={copy}>
                {copied ? "Copied ✓" : "Copy"}
              </button>
            </div>
            <a className="chip wallet-link" href={uri}>
              Open in my wallet ↗
            </a>
            <div className="faint small">Opens Pera or Defly on a phone. Please send ALGO.</div>
          </div>
        </div>

        <div className="raised">
          <div>
            <div className="label">Raised so far</div>
            <b className="num">{fmtAmount(donate.raisedAlgo)} ALGO</b>
            {donate.raisedUsd > 0 && <span className="muted"> · {fmtUsd(donate.raisedUsd)} in all</span>}
          </div>
          <div>
            <div className="label">Supporters</div>
            <b className="num">{fmtInt(donate.supporters)}</b>
          </div>
        </div>
        {donate.recent.length > 0 ? (
          <ul className="donors">
            {donate.recent.map((d) => (
              <li key={d.id}>
                <AssetIcon meta={meta[d.asset]} id={d.asset} size={18} />
                <b className="num">
                  {fmtAmount(d.amount)} {ticker(meta, d.asset)}
                </b>
                <a href={loraAccount(d.sender)} target="_blank" rel="noreferrer" className="muted">
                  <Addr a={d.sender} />
                </a>
                <span className="faint">{ago(d.ts)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="faint small">Be the first. Your donation shows up in the live tape the block it lands in.</p>
        )}
      </div>
    </div>
  );
}
