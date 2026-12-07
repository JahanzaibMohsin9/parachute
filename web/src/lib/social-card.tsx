// The 1200x630 card shown when a Parachute link is shared (Open Graph and X).
// Rendered once at build time by next/og.
import { ImageResponse } from "next/og";

export const cardSize = { width: 1200, height: 630 };
export const cardAlt = "Parachute: if SOL touches your liquidation price, you get paid automatically. Settled by Pyth on Solana.";

const ACCENT = "#5eead4";

export function socialCard() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "72px 80px",
          background: "linear-gradient(135deg, #0b0d12 0%, #101826 60%, #0d2a27 100%)",
          color: "#e8ebf2",
          fontFamily: "sans-serif",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
          <svg width="72" height="72" viewBox="0 0 64 64">
            <path
              d="M9 30C9 17 19 8 32 8s23 9 23 22c-3.8-3.2-7.6-3.2-11.5 0-3.8-3.2-7.7-3.2-11.5 0-3.8-3.2-7.7-3.2-11.5 0C16.6 26.8 12.8 26.8 9 30z"
              fill={ACCENT}
            />
            <path d="M9.5 30 29 47M20.5 30 30.5 47M43.5 30 33.5 47M54.5 30 35 47" stroke={ACCENT} strokeWidth="2" />
            <rect x="27" y="46" width="10" height="10" rx="2.5" fill="#e8ebf2" />
          </svg>
          <div style={{ fontSize: 44, fontWeight: 700 }}>Parachute</div>
          <div
            style={{
              marginLeft: 12,
              fontSize: 22,
              padding: "6px 16px",
              borderRadius: 999,
              border: `2px solid ${ACCENT}`,
              color: ACCENT,
            }}
          >
            Live on Solana devnet
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
          <div style={{ fontSize: 92, fontWeight: 800, letterSpacing: -2, lineHeight: 1 }}>Don&apos;t get wicked out.</div>
          <div style={{ fontSize: 36, color: "#aab3c5", lineHeight: 1.35, maxWidth: 980 }}>
            Price-touch cover for perp traders. If SOL touches your liquidation price, the vault pays you in the same
            minute. No claims.
          </div>
        </div>
        <div style={{ display: "flex", gap: 40, fontSize: 26, color: "#8b93a7" }}>
          <span style={{ color: ACCENT }}>Settled by Pyth</span>
          <span>Fully backed USDC vault</span>
          <span>Permissionless payouts</span>
        </div>
      </div>
    ),
    cardSize,
  );
}
