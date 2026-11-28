// What feeds the pad Remote Play sends, for the engine's `GET /api/ps5/rp/controller` (and MCP
// `rp_controller`): the controllers read, how each is laid out (and how many axes and buttons it
// reports, and any axis read as centered for resting at an end), and which reader gave it (the
// app's own reader names a controller "<name> (app)", lib/nativePad.ts), plus the inputs used
// this session. Sent with a pad only when it changed (lib/remotePlayStream.ts sendPad): nothing
// here runs by itself.

import type { PadKind } from "./padMappings";
import { axesAtRestEnd, IDLE_PAD, type PadState } from "./remotePlayStream";

export type PadInput = "controller" | "keys" | "touch" | "touchpad" | "controls";

export interface PadFrom {
  inputs: PadInput[];
  pads: Array<{
    id: string;
    mapping: string;
    profile: PadKind;
    reader: "native" | "browser";
    /** How many axes and buttons the controller reports. */
    axes: number;
    buttons: number;
    /** Axes of a guessed layout read as centered for resting at an end (stickAxisAtRest), as
     *  "2,3"; absent for none. */
    rest_end?: string;
  }>;
}

/** True when `p` holds anything. */
export function padActive(p: PadState): boolean {
  return (
    p.buttons !== IDLE_PAD.buttons ||
    p.l2 !== 0 ||
    p.r2 !== 0 ||
    p.lx !== 0 ||
    p.ly !== 0 ||
    p.rx !== 0 ||
    p.ry !== 0 ||
    !!p.touch
  );
}

/** The controllers as the engine is told about them. */
export function describePads(pads: ReadonlyArray<Gamepad | null>, kindOf: (g: Gamepad) => PadKind): PadFrom["pads"] {
  return pads
    .filter((g): g is Gamepad => !!g?.connected)
    .slice(0, 4)
    .map((g) => {
      const rest = axesAtRestEnd(g);
      return {
        id: g.id.slice(0, 96),
        mapping: g.mapping || "none",
        profile: kindOf(g),
        reader: g.id.endsWith(" (app)") ? ("native" as const) : ("browser" as const),
        axes: g.axes?.length ?? 0,
        buttons: g.buttons?.length ?? 0,
        ...(rest.length ? { rest_end: rest.slice(0, 8).join(",") } : {}),
      };
    });
}

/** A controller as it reads right now, for someone to copy into a report: the layout the browser
 *  gave it and how it plays, how many buttons, and every axis as the browser reports it (raw, two
 *  decimals; a d-pad on one axis rests outside -1..1). `restEnd`: the axes read as centered for
 *  resting at an end, counted from 1 as a person would. */
export interface PadReport {
  layout: string;
  buttons: number;
  axes: number;
  values: string;
  restEnd: string;
}

export function padReport(g: Gamepad, kind: PadKind): PadReport {
  const axes = [...(g.axes ?? [])];
  const mapping = g.mapping || "none";
  return {
    layout: kind === mapping ? mapping : `${mapping} (${kind})`,
    buttons: g.buttons?.length ?? 0,
    axes: axes.length,
    values: axes
      .slice(0, 16)
      .map((v) => (Number.isFinite(v) ? v.toFixed(2) : "?"))
      .join(" "),
    restEnd: axesAtRestEnd(g)
      .map((a) => a + 1)
      .join(", "),
  };
}

/** `{key, value}` for sendPad: the key changes only when the description does. */
export function padFromMessage(inputs: ReadonlySet<PadInput>, pads: PadFrom["pads"]): { key: string; value: PadFrom } {
  const value: PadFrom = { inputs: [...inputs].sort(), pads };
  return { key: JSON.stringify(value), value };
}
