// The colors, by what they mean. Text is the terminal's own; everything else is a tint chosen to
// sit quietly on a dark or a light background.

import { defaultTheme, type StyleInput, type Styles, type Theme } from "tui"

type Hex = `#${string}`

interface Palette {
  muted: Hex
  faint: Hex
  accent: Hex
  green: Hex
  red: Hex
  yellow: Hex
  orange: Hex
  magenta: Hex
  blue: Hex
  selected: Hex
  added: Hex
  removed: Hex
  code: Hex
  target: Hex
  /** What the terminal's background is taken to be, for what fades into it. */
  base: Hex
  strong: Hex
  mapTop: Hex
  mapSide: Hex
}

const dark: Palette = {
  muted: "#8d95a5",
  faint: "#596070",
  accent: "#6ea8fe",
  green: "#57c28d",
  red: "#f0777b",
  yellow: "#dcb260",
  orange: "#ee9a62",
  magenta: "#c49df0",
  blue: "#6ea8fe",
  selected: "#222834",
  added: "#12261d",
  removed: "#2b171a",
  code: "#191c23",
  target: "#2c2a1c",
  base: "#0e1014",
  strong: "#e8ebf0",
  mapTop: "#465064",
  mapSide: "#2f3644",
}

const light: Palette = {
  muted: "#5d6471",
  faint: "#989ea9",
  accent: "#1f63d6",
  green: "#177a4d",
  red: "#c0323b",
  yellow: "#8f660c",
  orange: "#b0540f",
  magenta: "#7a40c2",
  blue: "#1f63d6",
  selected: "#e4eaf5",
  added: "#e2f5e8",
  removed: "#fce6e6",
  code: "#f0f2f5",
  target: "#fbf3d0",
  base: "#ffffff",
  strong: "#1c1e22",
  mapTop: "#e6eaf1",
  mapSide: "#c9d0dc",
}

/** A light terminal says so in COLORFGBG; REVUI_THEME overrides it. */
function isLight(env: Record<string, string | undefined>) {
  const asked = env["REVUI_THEME"]
  if (asked === "light" || asked === "dark") {
    return asked === "light"
  }
  const background = Number((env["COLORFGBG"] ?? "").split(";").pop())
  return Number.isInteger(background) && (background === 7 || background >= 9) && background <= 15
}

const palette: Palette = isLight(process.env) ? light : dark

type Tone = keyof Palette

/** Every style the screens draw with, each asked for once a frame at most. */
function tones(styles: Styles) {
  const fg = (tone: Tone, more: StyleInput = {}) => styles.style({ fg: palette[tone], ...more })
  return {
    plain: 0,
    bold: styles.style({ bold: true }),
    muted: fg("muted"),
    faint: fg("faint"),
    accent: fg("accent"),
    accentBold: fg("accent", { bold: true }),
    green: fg("green"),
    red: fg("red"),
    yellow: fg("yellow"),
    orange: fg("orange"),
    magenta: fg("magenta"),
    blue: fg("blue"),
    heading: styles.style({ bold: true }),
    code: styles.style({ bg: palette.code }),
    codeAccent: styles.style({ fg: palette.accent }),
    selected: styles.style({ bg: palette.selected }),
    selectedBold: styles.style({ bg: palette.selected, bold: true }),
    selectedMuted: styles.style({ bg: palette.selected, fg: palette.muted }),
    of: (input: StyleInput) => styles.style(input),
    fg,
  }
}

type Tones = ReturnType<typeof tones>

const theme: Theme = {
  ...defaultTheme,
  primary: { fg: palette.accent, bold: true },
  success: { fg: palette.green },
  destructive: { fg: palette.red },
  muted: { fg: palette.faint },
  highlight: { bg: palette.selected, bold: true },
  selected: { fg: palette.accent },
  border: { fg: palette.faint },
  link: { fg: palette.accent },
}

export { type Hex, palette, type Palette, theme, type Tone, tones, type Tones }
