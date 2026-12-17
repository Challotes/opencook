import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";

// Link-preview card (1200x630), drawn in code so it needs no binary asset and
// stays in sync with the brand. Fully static: prerendered at `next build`, so
// the font files are only read at build time and the runtime never touches
// them. Do NOT import the DB (or anything that does) here — that would break
// the static prerender. Fonts: Geist (SIL OFL), see ./og/OFL.txt.
export const dynamic = "force-static";
export const alt = "OpenCook — Agentic Fairness. no boomers.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const AMBER = "#fbbf24";
const MUTED = "#a1a1aa";
const MONO = "Geist Mono";

const font = (file: string) => readFile(join(process.cwd(), "src/app/og", file));

export default async function Image() {
  const [extraBold, semiBold, monoMedium, monoRegular] = await Promise.all([
    font("Geist-ExtraBold.ttf"),
    font("Geist-SemiBold.ttf"),
    font("GeistMono-Medium.ttf"),
    font("GeistMono-Regular.ttf"),
  ]);

  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        background: "#09090b",
        position: "relative",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        fontFamily: "Geist",
      }}
    >
      <div
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 6,
          background: AMBER,
        }}
      />
      {/* letter-spacing in px (satori): -0.045em * 184 and 0.32em * 28 */}
      <div
        style={{
          display: "flex",
          fontSize: 184,
          fontWeight: 800,
          letterSpacing: -8.28,
          lineHeight: 1,
          color: "#ffffff",
        }}
      >
        <span style={{ color: AMBER }}>Open</span>
        <span>Cook</span>
      </div>
      <div
        style={{
          marginTop: 14,
          fontSize: 28,
          fontWeight: 600,
          letterSpacing: 8.96,
          color: AMBER,
        }}
      >
        AGENTIC FAIRNESS
      </div>
      <div
        style={{
          marginTop: 30,
          fontFamily: MONO,
          fontSize: 44,
          fontWeight: 500,
          letterSpacing: 0.88,
          color: MUTED,
        }}
      >
        no boomers
      </div>
      <div
        style={{
          position: "absolute",
          bottom: 32,
          left: 56,
          right: 56,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          fontFamily: MONO,
          fontSize: 24,
          color: MUTED,
        }}
      >
        <span>opencook.fun</span>
        <span>peer-to-many</span>
      </div>
    </div>,
    {
      ...size,
      fonts: [
        { name: "Geist", data: extraBold, weight: 800, style: "normal" },
        { name: "Geist", data: semiBold, weight: 600, style: "normal" },
        { name: MONO, data: monoMedium, weight: 500, style: "normal" },
        { name: MONO, data: monoRegular, weight: 400, style: "normal" },
      ],
    }
  );
}
