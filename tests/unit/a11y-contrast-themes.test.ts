/**
 * Verifies the WCAG AA contrast overrides added for #905:
 * - Every corrected token rule in `monaco-a11y-theme.ts` clears 4.5:1 (with 5:1 headroom)
 *   against its editor background, and `lineHighlightRail` clears 3:1 non-text contrast.
 * - `registerAccessibleMonacoThemes` defines both themes idempotently per Monaco instance.
 * - `AccessibleLight` and `AccessibleDark` SurveyJS themes clear 4.5:1 for primary buttons
 *   and validation error text (composited over the theme surface).
 * - Chakra semantic tokens in `theme.ts` map `fg.warning` to `orange.700` / `orange.300`.
 */
import type { Monaco } from "@monaco-editor/react";
import {
  ACCESSIBLE_MONACO_DARK,
  ACCESSIBLE_MONACO_LIGHT,
  accessibleMonacoTheme,
  DARK_RULES,
  LIGHT_RULES,
  lineHighlightRail,
  registerAccessibleMonacoThemes
} from "@/components/ui/monaco-a11y-theme";
import { AccessibleDark, AccessibleLight } from "@/components/survey/surveyThemes";
import { system } from "@/components/ui/theme";

type RGB = [number, number, number];

function parseHex(hex: string): RGB {
  const clean = hex.replace(/^#/, "");
  return [parseInt(clean.slice(0, 2), 16), parseInt(clean.slice(2, 4), 16), parseInt(clean.slice(4, 6), 16)];
}

function parseRgba(value: string): [number, number, number, number] {
  const match = value.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
  if (!match) throw new Error(`Cannot parse rgba color: ${value}`);
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] !== undefined ? Number(match[4]) : 1];
}

function composite(fg: [number, number, number, number], bg: RGB): RGB {
  const [r, g, b, a] = fg;
  return [
    Math.round(r * a + bg[0] * (1 - a)),
    Math.round(g * a + bg[1] * (1 - a)),
    Math.round(b * a + bg[2] * (1 - a))
  ];
}

function relativeLuminance([r, g, b]: RGB): number {
  const channel = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a: RGB, b: RGB): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("Monaco AA themes (#905)", () => {
  it("maps Chakra color modes to the accessible Monaco theme names", () => {
    expect(accessibleMonacoTheme("dark")).toBe(ACCESSIBLE_MONACO_DARK);
    expect(accessibleMonacoTheme("light")).toBe(ACCESSIBLE_MONACO_LIGHT);
    expect(accessibleMonacoTheme(undefined)).toBe(ACCESSIBLE_MONACO_LIGHT);
  });

  it("ensures all corrected dark tokens meet WCAG AA (>= 4.5:1) against #1E1E1E", () => {
    const bg = parseHex("#1E1E1E");
    for (const rule of DARK_RULES) {
      expect(rule.foreground).toBeTruthy();
      const ratio = contrastRatio(parseHex(rule.foreground!), bg);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("ensures all corrected light tokens meet WCAG AA (>= 4.5:1) against #FFFFFE", () => {
    const bg = parseHex("#FFFFFE");
    for (const rule of LIGHT_RULES) {
      expect(rule.foreground).toBeTruthy();
      const ratio = contrastRatio(parseHex(rule.foreground!), bg);
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("ensures lineHighlightRail meets WCAG 1.4.11 non-text contrast (>= 3:1) in both color modes", () => {
    expect(contrastRatio(parseHex(lineHighlightRail("dark")), parseHex("#1E1E1E"))).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(parseHex(lineHighlightRail("light")), parseHex("#FFFFFE"))).toBeGreaterThanOrEqual(3.0);
  });

  it("registers both themes once per Monaco singleton instance", () => {
    const defineTheme = jest.fn();
    const mockMonaco = { editor: { defineTheme } } as unknown as Monaco;

    registerAccessibleMonacoThemes(mockMonaco);
    registerAccessibleMonacoThemes(mockMonaco);

    expect(defineTheme).toHaveBeenCalledTimes(2);
    expect(defineTheme).toHaveBeenCalledWith(
      ACCESSIBLE_MONACO_LIGHT,
      expect.objectContaining({ base: "vs", inherit: true })
    );
    expect(defineTheme).toHaveBeenCalledWith(
      ACCESSIBLE_MONACO_DARK,
      expect.objectContaining({ base: "vs-dark", inherit: true })
    );
  });
});

describe("SurveyJS AA themes (#905)", () => {
  it("darkens AccessibleLight primary button fill and hover to >= 4.5:1 against white", () => {
    const white: RGB = [255, 255, 255];
    const primary = composite(parseRgba(AccessibleLight.cssVariables["--sjs-primary-backcolor"]), white);
    const primaryHover = composite(parseRgba(AccessibleLight.cssVariables["--sjs-primary-backcolor-dark"]), white);

    expect(contrastRatio(primary, white)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(primaryHover, white)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps validation error text >= 4.5:1 on its tinted background in both light and dark modes", () => {
    const lightSurface: RGB = [255, 255, 255];
    const lightErrorBg = composite(parseRgba(AccessibleLight.cssVariables["--sjs-special-red-light"]), lightSurface);
    const lightErrorFg = composite(parseRgba(AccessibleLight.cssVariables["--sjs-special-red"]), lightErrorBg);
    expect(contrastRatio(lightErrorFg, lightErrorBg)).toBeGreaterThanOrEqual(4.5);

    const darkSurface = parseHex("#303030");
    const darkErrorBg = composite(parseRgba(AccessibleDark.cssVariables["--sjs-special-red-light"]), darkSurface);
    const darkErrorFg = composite(parseRgba(AccessibleDark.cssVariables["--sjs-special-red"]), darkErrorBg);
    expect(contrastRatio(darkErrorFg, darkErrorBg)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps secondary text >= 4.5:1 on every general background in both modes", () => {
    for (const { cssVariables } of [AccessibleLight, AccessibleDark]) {
      const vars = cssVariables as Record<string, string>;
      const backgrounds = Object.keys(vars).filter((k) => /^--sjs-general-backcolor/.test(k));
      expect(backgrounds.length).toBeGreaterThan(3);
      for (const name of backgrounds) {
        const bg = composite(parseRgba(vars[name]), [255, 255, 255]);
        for (const token of ["--sjs-general-forecolor-light", "--sjs-general-dim-forecolor-light"]) {
          expect(contrastRatio(composite(parseRgba(vars[token]), bg), bg)).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});

describe("Chakra theme semantic tokens (#905)", () => {
  it("remaps fg.warning and fg.error for both _light and _dark conditions", () => {
    const fgWarning = system.token("colors.fg.warning");
    expect(fgWarning).toBeTruthy();
    const semanticTokens = system._config.theme?.semanticTokens?.colors?.fg as Record<
      string,
      { value: { _light?: string; _dark?: string } }
    >;
    expect(semanticTokens.warning.value).toEqual({
      _light: "{colors.orange.700}",
      _dark: "{colors.orange.300}"
    });
    expect(semanticTokens.error.value).toEqual({
      _light: "{colors.red.700}",
      _dark: "{colors.red.300}"
    });
    // Confirm the generated CSS variable map actually uses orange-700 and red-700 under _light
    // (not defaultConfig's orange-600 / red-500).
    const lightVars = system.tokens.cssVarMap.get("_light");
    expect(lightVars?.get("--chakra-colors-fg-warning")).toBe("var(--chakra-colors-orange-700)");
    expect(lightVars?.get("--chakra-colors-fg-error")).toBe("var(--chakra-colors-red-700)");
  });
});
