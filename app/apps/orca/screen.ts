/** What every Orca screen shares: its surface, fonts and shades, and the four inputs. */
import type { GrayImage, UiFont } from "../../graphics/image";
import { truncateText } from "../../graphics/textwrap";
import { MENU_HIGHLIGHT_FILL, MENU_HIGHLIGHT_STROKE } from "../../ui/menu-core";
import type { Viewport } from "../../ui/viewport";

export type OrcaInput = "up" | "down" | "select" | "back";
export type Fonts = { body: UiFont; small: UiFont };
export type Surface = { viewport: Viewport; fonts: Fonts };

export interface Screen {
  /** Handle one input. `at` is when the gesture happened. False: this screen has no more levels to back out of. */
  input(input: OrcaInput, at: number, surface: Surface): boolean;
  paint(image: GrayImage, surface: Surface): void;
  refresh?(): void;
  /** Dictated or typed text arrived while this screen was on top. */
  text?(text: string): void;
  /** It became the top screen again, or stopped being on the stack. */
  resumed?(): void;
  closed?(): void;
}

/** Brightness carries emphasis only. Every state is also said in words, a mark or a line. */
export const Shade = { Strong: 255, Text: 215, Dim: 140, Faint: 85, Rule: 45 } as const;
export const HEADER_GAP = 3;
const RIGHT_SHARE = 0.5;

/** The title on the left, whose computer and checkout on the right, a rule beneath. Returns the first free row. */
export function paintHeader(image: GrayImage, { viewport, fonts }: Surface, title: string, context: string): number {
  const { padding, width } = viewport, font = fonts.small;
  const inner = width - padding.left - padding.right;
  const right = truncateText(font, context, Math.floor(inner * RIGHT_SHARE));
  const rightWidth = font.measureText(right);
  image.drawText(font, padding.left, padding.top, truncateText(font, title, inner - rightWidth - font.lineHeight), Shade.Strong);
  image.drawText(font, width - padding.right - rightWidth, padding.top, right, Shade.Dim);
  const y = padding.top + font.lineHeight + HEADER_GAP;
  image.drawLine(padding.left, y, width - padding.right - 1, y, Shade.Rule);
  return headerBottom({ viewport, fonts });
}

const FOCUS_RADIUS = 6;

/** The shared menus' focus box, without importing their NativeScript-bound module. */
export function paintFocus(image: GrayImage, x: number, y: number, width: number, height: number): void {
  image.fillRoundedRect(x, y, width, height, MENU_HIGHLIGHT_FILL, FOCUS_RADIUS);
  image.drawRoundedRect(x, y, width, height, MENU_HIGHLIGHT_STROKE, FOCUS_RADIUS);
}

/** Where content starts beneath paintHeader's title and rule. */
export function headerBottom({ viewport, fonts }: Surface): number {
  return viewport.padding.top + fonts.small.lineHeight + HEADER_GAP * 2 + 1;
}

export function strikeThrough(image: GrayImage, font: UiFont, x: number, y: number, text: string, value: number): void {
  const middle = y + Math.floor(font.lineHeight / 2);
  image.drawLine(x, middle, x + font.measureText(text), middle, value);
}
