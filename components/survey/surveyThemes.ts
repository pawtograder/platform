/**
 * SurveyJS themes used across the app, with contrast-failing palette tokens
 * corrected for WCAG AA (1.4.3).
 *
 * 1. Primary button fill (light mode):
 *    `DefaultLight` pairs `--sjs-primary-backcolor` (SurveyJS brand teal
 *    #19B394) with a white `--sjs-primary-forecolor`, which measures 2.65:1 —
 *    well under the 4.5:1 that 1.4.3 asks of the label on a Complete/Next button.
 *    The fix darkens the teal to #117D68 (5.05:1 against white, keeping half a
 *    point of headroom for SurveyJS hover/focus overlays). `DefaultDark`'s
 *    primary fill (#FF9814 with near-black text) already clears AA.
 *
 * 2. Validation error text (`.sd-error`, both light and dark modes):
 *    SurveyJS renders "Response required." with `--sjs-special-red` on
 *    `--sjs-special-red-light`, which computes to #E50A3E on #FCE7EC (3.98:1)
 *    in `DefaultLight` and #FE4C6C on #453336 (3.63:1) in `DefaultDark` — both
 *    below 4.5:1. Shifting lightness (preserving hue/saturation) to #C50935 in
 *    light (5.06:1) and #FE8EA2 in dark (5.05:1) clears AA with 5:1 headroom
 *    and also improves the required asterisk and danger button pairings.
 *
 * 3. Secondary text (`--sjs-general-forecolor-light`, both modes):
 *    the unselected side of a true/false toggle, descriptions and placeholders use
 *    a 42-45% translucent black or white, which measures 3.3:1 to 3.9:1 on the
 *    backgrounds SurveyJS pairs it with. 60% clears 5.5:1 on all of them.
 */
import { DefaultDark, DefaultLight } from "survey-core/themes";

/** #117D68 — 5.05:1 against white. Base was #19B394 at 2.65:1. */
const PRIMARY = "rgba(17, 125, 104, 1)";
/** #0F6C59 — 6.35:1. Hover shade, same lightness gap below PRIMARY as before. */
const PRIMARY_HOVER = "rgba(15, 108, 89, 1)";
/** 10% tint, used as a background rather than behind text. */
const PRIMARY_TINT = "rgba(17, 125, 104, 0.1)";

/** #C50935 — 5.06:1 on its 10% tint over white. Base was #E50A3E at 3.98:1. */
const RED_LIGHT_MODE = "rgba(197, 9, 53, 1)";
/** #FE8EA2 — 5.05:1 on its 10% tint over #303030. Base was #FE4C6C at 3.63:1. */
const RED_DARK_MODE = "rgba(254, 142, 162, 1)";

/** 60% black / white: at least 5.5:1 on every SurveyJS general background. */
const SECONDARY_TEXT_LIGHT_MODE = "rgba(0, 0, 0, 0.6)";
const SECONDARY_TEXT_DARK_MODE = "rgba(255, 255, 255, 0.6)";

export const AccessibleLight = {
  ...DefaultLight,
  cssVariables: {
    ...DefaultLight.cssVariables,
    "--sjs-primary-backcolor": PRIMARY,
    "--sjs-primary-backcolor-dark": PRIMARY_HOVER,
    "--sjs-primary-backcolor-light": PRIMARY_TINT,
    "--sjs-special-red": RED_LIGHT_MODE,
    "--sjs-special-red-light": "rgba(197, 9, 53, 0.1)",
    "--sjs-general-forecolor-light": SECONDARY_TEXT_LIGHT_MODE,
    "--sjs-general-dim-forecolor-light": SECONDARY_TEXT_LIGHT_MODE
  }
};

export const AccessibleDark = {
  ...DefaultDark,
  cssVariables: {
    ...DefaultDark.cssVariables,
    "--sjs-special-red": RED_DARK_MODE,
    "--sjs-special-red-light": "rgba(254, 142, 162, 0.1)",
    "--sjs-general-forecolor-light": SECONDARY_TEXT_DARK_MODE,
    "--sjs-general-dim-forecolor-light": SECONDARY_TEXT_DARK_MODE
  }
};
