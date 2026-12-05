import { writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const outDir = path.join(root, "assets", "cats")

const animals = [
  { id: "minimax", kind: "redpanda", fur: ["#ffd6cc", "#f23f5d", "#9f1239"], muzzle: "#ffe9e4", accessory: "headset" },
  { id: "mimo", kind: "fox", fur: ["#ffd9a8", "#ff6900", "#b33c00"], muzzle: "#fff4e0", accessory: "glasses" },
  { id: "aider", kind: "beaver", fur: ["#e7c9a4", "#a16207", "#713f12"], muzzle: "#f5e6cf", accessory: "none" },
  { id: "copilot", kind: "penguin", fur: ["#e2e8f0", "#475569", "#1e293b"], muzzle: "#f8fafc", accessory: "headset" },
  { id: "goose", kind: "goose", fur: ["#ffffff", "#e2e8f0", "#94a3b8"], muzzle: "#fbbf24", accessory: "scarf" },
  { id: "droid", kind: "raccoon", fur: ["#e2e8f0", "#64748b", "#334155"], muzzle: "#e2e8f0", accessory: "visor" },
  { id: "cline", kind: "squirrel", fur: ["#fde68a", "#10b981", "#047857"], muzzle: "#ecfdf5", accessory: "leaf" },
  { id: "doubao", kind: "redpanda", fur: ["#ffd6cc", "#e05252", "#9f1239"], muzzle: "#ffe9e4", accessory: "none" },
  { id: "antigravity", kind: "jaguar", fur: ["#dbeafe", "#4285f4", "#1e3a8a"], muzzle: "#eff6ff", accessory: "visor" },
  { id: "qoder", kind: "owl", fur: ["#d9fbe5", "#27bd51", "#166534"], muzzle: "#f0fdf4", accessory: "glasses" },
]

const stroke = "#241c17"

function ears(kind) {
  if (kind === "penguin" || kind === "goose") return ""
  if (kind === "owl") {
    return `
      <path d="M34 32 L30 14 L46 24 Z" fill="url(#fur)" stroke="${stroke}" stroke-width="2.2"/>
      <path d="M86 32 L90 14 L74 24 Z" fill="url(#fur)" stroke="${stroke}" stroke-width="2.2"/>`
  }
  if (kind === "rabbit" || kind === "deer") {
    const extra = kind === "deer"
      ? `<path d="M36 20 L28 4 M34 12 L22 8 M38 12 L44 4 M84 20 L92 4 M86 12 L98 8 M82 12 L76 4" fill="none" stroke="#8b5e34" stroke-width="2.6" stroke-linecap="round"/>`
      : ""
    return `${extra}
      <ellipse cx="34" cy="26" rx="9" ry="23" transform="rotate(-18 34 26)" fill="url(#fur)" stroke="${stroke}" stroke-width="2.2"/>
      <ellipse cx="86" cy="26" rx="9" ry="23" transform="rotate(18 86 26)" fill="url(#fur)" stroke="${stroke}" stroke-width="2.2"/>
      <ellipse cx="34" cy="26" rx="4" ry="14" transform="rotate(-18 34 26)" fill="#fda4af" opacity=".55"/>
      <ellipse cx="86" cy="26" rx="4" ry="14" transform="rotate(18 86 26)" fill="#fda4af" opacity=".55"/>`
  }
  if (kind === "redpanda" || kind === "beaver" || kind === "otter") {
    return `
      <circle cx="31" cy="33" r="15" fill="url(#fur)" stroke="${stroke}" stroke-width="2.2"/>
      <circle cx="89" cy="33" r="15" fill="url(#fur)" stroke="${stroke}" stroke-width="2.2"/>
      <circle cx="31" cy="33" r="8" fill="#fecdd3" opacity=".65"/>
      <circle cx="89" cy="33" r="8" fill="#fecdd3" opacity=".65"/>`
  }
  return `
    <path d="M30 40 L23 13 L51 27 Z" fill="url(#fur)" stroke="${stroke}" stroke-width="2.2"/>
    <path d="M90 40 L97 13 L69 27 Z" fill="url(#fur)" stroke="${stroke}" stroke-width="2.2"/>
    <path d="M33 34 L29 20 L43 27 Z" fill="#fecdd3" opacity=".6"/>
    <path d="M87 34 L91 20 L77 27 Z" fill="#fecdd3" opacity=".6"/>`
}

function face(kind, muzzle) {
  if (kind === "penguin") {
    return `
      <ellipse cx="60" cy="66" rx="38" ry="36" fill="url(#fur)" stroke="${stroke}" stroke-width="2.4"/>
      <ellipse cx="60" cy="70" rx="28" ry="27" fill="${muzzle}" stroke="${stroke}" stroke-width="1.6"/>
      <ellipse cx="48" cy="62" rx="4.4" ry="5.6" fill="${stroke}"/>
      <ellipse cx="72" cy="62" rx="4.4" ry="5.6" fill="${stroke}"/>
      <circle cx="46.8" cy="60" r="1.5" fill="#fff"/><circle cx="70.8" cy="60" r="1.5" fill="#fff"/>
      <path d="M52 74 L60 84 L68 74 Z" fill="${muzzle}" stroke="${stroke}" stroke-width="1.8" stroke-linejoin="round"/>`
  }
  if (kind === "goose") {
    return `
      <ellipse cx="60" cy="64" rx="36" ry="34" fill="url(#fur)" stroke="${stroke}" stroke-width="2.4"/>
      <ellipse cx="48" cy="58" rx="4" ry="5.2" fill="${stroke}"/>
      <ellipse cx="72" cy="58" rx="4" ry="5.2" fill="${stroke}"/>
      <circle cx="46.8" cy="56" r="1.4" fill="#fff"/><circle cx="70.8" cy="56" r="1.4" fill="#fff"/>
      <path d="M52 68 L68 68 L60 82 Z" fill="${muzzle}" stroke="${stroke}" stroke-width="1.8" stroke-linejoin="round"/>
      <path d="M60 82 Q54 86 50 82 M60 82 Q66 86 70 82" fill="none" stroke="${stroke}" stroke-width="1.4" stroke-linecap="round"/>`
  }
  if (kind === "owl") {
    return `
      <ellipse cx="60" cy="64" rx="38" ry="36" fill="url(#fur)" stroke="${stroke}" stroke-width="2.4"/>
      <circle cx="45" cy="58" r="15" fill="${muzzle}" stroke="${stroke}" stroke-width="1.8"/>
      <circle cx="75" cy="58" r="15" fill="${muzzle}" stroke="${stroke}" stroke-width="1.8"/>
      <circle cx="45" cy="58" r="7" fill="url(#iris)" stroke="${stroke}" stroke-width="1.4"/>
      <circle cx="75" cy="58" r="7" fill="url(#iris)" stroke="${stroke}" stroke-width="1.4"/>
      <circle cx="43" cy="55" r="2.2" fill="#fff"/><circle cx="73" cy="55" r="2.2" fill="#fff"/>
      <path d="M55 72 L60 80 L65 72 Z" fill="${muzzle}" stroke="${stroke}" stroke-width="1.8" stroke-linejoin="round"/>`
  }
  const mask = kind === "raccoon"
    ? `<path d="M28 54 Q42 42 52 54 Q42 66 28 54 Z" fill="#1e293b" opacity=".82"/><path d="M92 54 Q78 42 68 54 Q78 66 92 54 Z" fill="#1e293b" opacity=".82"/>`
    : ""
  const eyePatches = kind === "redpanda"
    ? `<ellipse cx="44" cy="58" rx="12" ry="10" fill="${muzzle}" opacity=".95"/><ellipse cx="76" cy="58" rx="12" ry="10" fill="${muzzle}" opacity=".95"/>`
    : ""
  const spots = kind === "cheetah"
    ? `<g fill="${stroke}" opacity=".55"><circle cx="32" cy="45" r="2.2"/><circle cx="42" cy="38" r="1.8"/><circle cx="82" cy="40" r="2"/><circle cx="90" cy="50" r="2.4"/><circle cx="38" cy="76" r="1.8"/><circle cx="84" cy="78" r="2"/></g>`
    : kind === "jaguar"
      ? `<g fill="none" stroke="${stroke}" stroke-width="1.7" opacity=".55"><circle cx="33" cy="46" r="3"/><circle cx="42" cy="38" r="2.4"/><circle cx="84" cy="42" r="2.8"/><circle cx="91" cy="53" r="2.2"/><circle cx="38" cy="78" r="2.4"/><circle cx="84" cy="79" r="2.6"/></g>`
      : ""
  const teeth = kind === "beaver"
    ? `<path d="M55 84 L55 92 L60 92 L60 84 Z" fill="#fffdf5" stroke="${stroke}" stroke-width="1.2"/><path d="M60 84 L60 92 L65 92 L65 84 Z" fill="#fffdf5" stroke="${stroke}" stroke-width="1.2"/>`
    : ""
  return `
    <ellipse cx="60" cy="64" rx="38" ry="35" fill="url(#fur)" stroke="${stroke}" stroke-width="2.4"/>
    ${eyePatches}
    ${mask}
    ${spots}
    <ellipse cx="45" cy="58" rx="5.4" ry="7" fill="${stroke}"/>
    <ellipse cx="75" cy="58" rx="5.4" ry="7" fill="${stroke}"/>
    <circle cx="43.2" cy="55.5" r="1.8" fill="#fff"/><circle cx="73.2" cy="55.5" r="1.8" fill="#fff"/>
    <ellipse cx="60" cy="78" rx="19" ry="13" fill="${muzzle}" opacity=".96"/>
    <path d="M56 73 L64 73 L60 78 Z" fill="#7a4032"/>
    <path d="M60 78 Q55 84 50 80 M60 78 Q65 84 70 80" fill="none" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round"/>
    ${teeth}
    <g stroke="${stroke}" stroke-width="1" opacity=".3" stroke-linecap="round">
      <path d="M41 76 L26 74 M42 80 L27 84 M79 76 L94 74 M78 80 L93 84"/>
    </g>`
}

function accessory(kind, name) {
  if (name === "headset") {
    return `
      <path d="M24 58 Q24 26 60 24 Q96 26 96 58" fill="none" stroke="#1f2937" stroke-width="4" stroke-linecap="round"/>
      <rect x="19" y="52" width="10" height="18" rx="4" fill="#1f2937"/>
      <rect x="91" y="52" width="10" height="18" rx="4" fill="#1f2937"/>
      <path d="M90 68 Q84 80 74 80" fill="none" stroke="#1f2937" stroke-width="3" stroke-linecap="round"/>`
  }
  if (name === "visor") {
    return `
      <rect x="27" y="50" width="66" height="18" rx="9" fill="#0f172a" opacity=".82"/>
      <rect x="31" y="53" width="58" height="8" rx="4" fill="#38bdf8" opacity=".45"/>
      <path d="M30 59 H90" stroke="#7dd3fc" stroke-width="1.4" opacity=".8"/>`
  }
  if (name === "glasses") {
    return `
      <g fill="none" stroke="#1f2937" stroke-width="2.4">
        <circle cx="44" cy="58" r="13"/><circle cx="76" cy="58" r="13"/>
        <path d="M57 58 H63"/><path d="M31 56 L23 53"/><path d="M89 56 L97 53"/>
      </g>`
  }
  if (name === "scarf") {
    return `
      <path d="M35 91 Q60 103 85 91 L82 102 Q60 112 38 102 Z" fill="#ef4444" stroke="${stroke}" stroke-width="1.6"/>
      <path d="M78 99 L88 112 L80 114 L72 102 Z" fill="#ef4444" stroke="${stroke}" stroke-width="1.6"/>`
  }
  if (name === "leaf") {
    return `
      <path d="M60 20 Q76 8 84 18 Q74 32 60 26 Z" fill="#22c55e" stroke="${stroke}" stroke-width="1.6"/>
      <path d="M62 24 Q70 18 78 18" fill="none" stroke="#166534" stroke-width="1.2"/>`
  }
  return ""
}

function svg(animal) {
  const [light, base, dark] = animal.fur
  return `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120">
  <defs>
    <linearGradient id="fur" x1="0" y1="0" x2=".25" y2="1">
      <stop offset="0" stop-color="${light}"/>
      <stop offset=".58" stop-color="${base}"/>
      <stop offset="1" stop-color="${dark}"/>
    </linearGradient>
    <radialGradient id="iris" cx=".4" cy=".32" r=".8">
      <stop offset="0" stop-color="#fef3c7"/>
      <stop offset=".4" stop-color="${base}"/>
      <stop offset="1" stop-color="${stroke}"/>
    </radialGradient>
    <filter id="shadow" x="-30%" y="-30%" width="160%" height="180%">
      <feDropShadow dx="0" dy="3" stdDeviation="3" flood-color="#241c17" flood-opacity=".2"/>
    </filter>
  </defs>
  <g filter="url(#shadow)">
    ${ears(animal.kind)}
    ${face(animal.kind, animal.muzzle)}
    ${accessory(animal.kind, animal.accessory)}
  </g>
</svg>
`
}

for (const animal of animals) {
  await writeFile(path.join(outDir, `${animal.id}.svg`), svg(animal), "utf8")
  console.log(path.join("assets", "cats", `${animal.id}.svg`))
}
