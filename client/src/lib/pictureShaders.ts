// The picture tools' shaders that the page (lib/rpPicture.ts) and the Android app share: the colour
// pass, debanding and RCAS. The Android build reads this file as it is, with Node alone: it imports
// nothing, and its types can be taken out without a compiler.
//
// RCAS is AMD FidelityFX Super Resolution 1's (ffx_fsr1.h, MIT; LICENSES/FidelityFX-FSR-MIT.txt).

export const VS = `#version 300 es
in vec2 p;
out vec2 uv;
uniform vec4 src; // x, y, w, h of the frame shown, in 0-1
void main() {
  uv = src.xy + (p * 0.5 + 0.5) * src.zw;
  uv.y = src.y + src.w - (uv.y - src.y); // frames are top-down
  gl_Position = vec4(p, 0.0, 1.0);
}`;

/** The colour pass: the frame (RGB, or YUV planes converted here) with brightness, contrast and
 *  saturation. `src` is how the pixel is read. */
export const fsColour = (decl: string, src: string, head = "precision mediump float;") => `#version 300 es
${head}
in vec2 uv;
out vec4 o;
${decl}
uniform float bright; // -0.5-0.5
uniform float contr;  // 0.5-1.5
uniform float satur;  // 0-2
void main() {
  vec3 c = ${src};
  c = (c - 0.5) * contr + 0.5 + bright;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, satur);
  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

/** A full-screen triangle strip in pixel space. The textures between the passes have the picture's
 *  top row first (a network was made with pictures that way up); only what is drawn onto the
 *  canvas, whose rows count from the bottom, turns them. */
export const VS_PX = `#version 300 es
in vec2 p;
out vec2 uv; // for the network's passes
void main() {
  uv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

/** Half a step of still noise where a value lies between two of the screen's 256 shades, so that a
 *  soft slope kept in finer shades does not get steps again on the canvas. What already is one of
 *  the 256 stays exactly that. */
const DITHER = `
vec3 dither(vec3 c) {
  vec3 v = c * 255.0;
  vec3 near = floor(v + 0.5);
  float n = fract(52.9829189 * fract(dot(floor(gl_FragCoord.xy), vec2(0.06711056, 0.00583715))));
  return mix(floor(v + n), near, step(abs(v - near), vec3(0.15))) / 255.0;
}`;

/** Debanding, with the colour tools after it (they would make the steps larger). A video has few
 *  shades for the dark: a soft night sky comes in wide, flat steps. Each step is flat close by, and
 *  one or two shades from the next one farther off. Only there a point becomes the middle of points
 *  around it, up to 24 away. Film grain and text differ close by, edges differ by more: they stay
 *  as they are. */
export const FS_DEBAND = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D t;
uniform ivec2 maxp;
uniform vec3 tone; // brightness, contrast, saturation, as in the colour pass
uniform float onCanvas; // 1: the last pass
${DITHER}
vec3 at(ivec2 q) { return texelFetch(t, clamp(q, ivec2(0), maxp), 0).rgb; }
float most(vec3 c) { return max(c.r, max(c.g, c.b)); }
float chance(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
void main() {
  ivec2 q = ivec2(gl_FragCoord.xy);
  if (onCanvas > 0.5) q.y = maxp.y - q.y;
  vec3 c = at(q);
  // How much differs close by: grain, text, any drawing.
  vec3 lo = c, hi = c;
  for (int i = 0; i < 8; i++) {
    ivec2 d = ivec2(i < 3 ? i - 1 : i < 5 ? (i - 3) * 2 - 1 : i - 6, i < 3 ? -1 : i < 5 ? 0 : 1) * 2;
    vec3 n = at(q + d);
    lo = min(lo, n);
    hi = max(hi, n);
  }
  float flat_ = 1.0 - smoothstep(2.2 / 255.0, 3.6 / 255.0, most(hi - lo));
  // All of it in the dark, less and less toward the light, where the steps do not show.
  flat_ *= 1.0 - smoothstep(0.35, 0.75, most(c));
  if (flat_ > 0.0) {
    vec3 was = c;
    float turn = 6.2831853 * chance(floor(gl_FragCoord.xy));
    for (int n = 1; n <= 3; n++) {
      float far = float(n) * 8.0 * (0.4 + 0.6 * chance(floor(gl_FragCoord.yx) + float(n) * 17.0));
      ivec2 d = ivec2(round(far * vec2(cos(turn), sin(turn))));
      ivec2 e = ivec2(-d.y, d.x);
      vec3 p0 = at(q + d), p1 = at(q - d), p2 = at(q + e), p3 = at(q - e);
      // All four within a step or two of it, or something begins there.
      float off = max(max(most(abs(p0 - was)), most(abs(p1 - was))), max(most(abs(p2 - was)), most(abs(p3 - was))));
      c = mix((p0 + p1 + p2 + p3 + c) * 0.2, c, smoothstep(2.6 / 255.0, 5.0 / 255.0, off));
      turn += 2.4;
    }
    c = mix(was, c, flat_);
  }
  c = (c - 0.5) * tone.y + 0.5 + tone.x;
  c = clamp(mix(vec3(dot(c, vec3(0.2126, 0.7152, 0.0722))), c, tone.z), 0.0, 1.0);
  o = vec4(onCanvas > 0.5 ? dither(c) : c, 1.0);
}`;

/** FSR 1 RCAS (robust contrast-adaptive sharpening), ported from ffx_fsr1.h FsrRcasF with its
 *  noise damping (compressed video): sharpens as far as it can without clipping. */
export const FS_RCAS = `#version 300 es
precision highp float;
out vec4 o;
uniform sampler2D t;
uniform ivec2 maxp;
uniform float sharp; // exp2(-stops)
uniform float fine; // 1: what comes in has more than 256 shades
${DITHER}

vec3 at(ivec2 q) { return texelFetch(t, clamp(q, ivec2(0), maxp), 0).rgb; }
float luma(vec3 c) { return c.b * 0.5 + (c.r * 0.5 + c.g); }

void main() {
  // Onto the canvas: its rows count from the bottom.
  ivec2 q = ivec2(int(gl_FragCoord.x), maxp.y - int(gl_FragCoord.y));
  //   b
  // d e f
  //   h
  vec3 b = at(q + ivec2(0, -1)), d = at(q + ivec2(-1, 0)), e = at(q);
  vec3 f = at(q + ivec2(1, 0)), h = at(q + ivec2(0, 1));
  float bL = luma(b), dL = luma(d), eL = luma(e), fL = luma(f), hL = luma(h);
  float nz = 0.25 * (bL + dL + fL + hL) - eL;
  float range = max(max(max(bL, dL), max(eL, fL)), hL) - min(min(min(bL, dL), min(eL, fL)), hL);
  nz = range > 0.0 ? clamp(abs(nz) / range, 0.0, 1.0) : 0.0;
  nz = -0.5 * nz + 1.0;
  vec3 mn4 = min(min(b, d), min(f, h));
  vec3 mx4 = max(max(b, d), max(f, h));
  vec3 hitMin = mn4 / max(4.0 * mx4, vec3(1.0 / 32768.0));
  vec3 hitMax = (1.0 - mx4) / min(4.0 * mn4 - 4.0, vec3(-1.0 / 32768.0));
  vec3 lobeRGB = max(-hitMin, hitMax);
  float lobe = max(-(0.25 - 1.0 / 16.0), min(max(max(lobeRGB.r, lobeRGB.g), lobeRGB.b), 0.0)) * sharp;
  lobe *= nz;
  float rcpL = 1.0 / (4.0 * lobe + 1.0);
  vec3 c = clamp((lobe * (b + d + f + h) + e) * rcpL, 0.0, 1.0);
  o = vec4(fine > 0.5 ? dither(c) : c, 1.0);
}`;

/** The same passes for a picture the Android device decodes itself (lib/androidVideoTools.ts): its app
 *  has them built in (scripts/release/android-postinit-patch.sh writes them into it) and draws them, with the decoder's picture as an external texture. `st` is where that lies in the
 *  texture, its bottom row first. */
export const DEVICE_SHADERS = {
  vs_video: `#version 300 es
in vec2 p;
out highp vec2 uv;
uniform vec4 src;
uniform mat4 st;
void main() {
  uv = src.xy + (p * 0.5 + 0.5) * src.zw;
  uv.y = src.y + src.w - (uv.y - src.y);
  uv = (st * vec4(uv.x, 1.0 - uv.y, 0.0, 1.0)).xy;
  gl_Position = vec4(p, 0.0, 1.0);
}`,
  vs: VS_PX,
  fs_colour: fsColour(
    "uniform samplerExternalOES t;",
    "texture(t, uv).rgb",
    "#extension GL_OES_EGL_image_external_essl3 : require\nprecision highp float;\nprecision highp samplerExternalOES;",
  ),
  fs_deband: FS_DEBAND,
  fs_rcas: FS_RCAS,
  fs_copy: `#version 300 es
precision highp float;
in vec2 uv;
out vec4 o;
uniform sampler2D t;
void main() { o = vec4(texture(t, uv).rgb, 1.0); }`,
};
