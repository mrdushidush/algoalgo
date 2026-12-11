import { ImageResponse } from "next/og";

// The card a shared link shows on X, Telegram, Discord: the heartbeat mark,
// the name, what it is. Rendered once at build time.

export const dynamic = "force-static";
export const alt = "AlgoAlgo, the Algorand DEX live: every swap as it lands, block by block";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

// An ECG trace across the card: flat, a beat, flat, a bigger beat.
const TRACE =
  "M0 330 H260 l18 -36 26 110 30 -190 26 120 18 -4 H560 l14 -24 20 70 22 -120 20 76 14 -2 H820 l18 -40 26 130 32 -230 28 150 18 -10 H1200";

export default function OpengraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "64px 72px",
          background: "radial-gradient(900px 500px at 10% 0%, #10233d, #0b0b0b 70%)",
          color: "#efefef",
          fontFamily: "sans-serif",
          position: "relative",
        }}
      >
        <svg width="1200" height="630" viewBox="0 0 1200 630" style={{ position: "absolute", left: 0, top: 0 }}>
          <path d={TRACE} fill="none" stroke="#338ced" strokeWidth="6" strokeLinejoin="round" opacity="0.9" />
        </svg>
        <div style={{ display: "flex", alignItems: "center", gap: 22 }}>
          <div
            style={{
              width: 84,
              height: 84,
              borderRadius: 22,
              background: "linear-gradient(135deg, #338ced, #9887ef)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <svg width="60" height="60" viewBox="0 0 30 30">
              <path d="M4 16h5l2.2-4.5 3.4 10 3.2-13 2.4 7.5H26" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>
          <div style={{ display: "flex", fontSize: 54, fontWeight: 700 }}>AlgoAlgo</div>
          <div
            style={{
              display: "flex",
              fontSize: 26,
              fontWeight: 700,
              color: "#0aac23",
              border: "3px solid #0aac23",
              borderRadius: 10,
              padding: "2px 12px",
            }}
          >
            LIVE
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", fontSize: 64, fontWeight: 700, letterSpacing: -1 }}>Every swap as it lands.</div>
          <div style={{ display: "flex", fontSize: 32, color: "#9c9c9c" }}>
            Tinyman and Pact on Algorand, block by block · whales, arbitrage, liquidations · free, no sign-up
          </div>
        </div>
      </div>
    ),
    size,
  );
}
