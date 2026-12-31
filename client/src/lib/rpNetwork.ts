// "Smart" upscaling's networks as data: a small neural network that makes a picture twice as large,
// turned into the shader passes PicturePass draws (rpPicture.ts). Two forms are read, so another
// network is another file and nothing else: plain convolution layers with their numbers
// (`fromLayers`), and the pass text many free networks come in (`fromPassText`).
//
// Every network takes the texture MAIN (the picture in RGB, its top row first) and writes MAIN
// at twice the size.

export interface NetworkPass {
  /** Names of the textures it reads, and of the ones it writes (all in one go). */
  reads: string[];
  writes: string[];
  /** Its size, in sizes of the picture. */
  by: 1 | 2;
  /** The fragment shader. `uv` is the place in the picture (0-1); a name's texture is `<name>_raw`. */
  fs: string;
}

export interface Network {
  /** For the log. */
  name: string;
  passes: NetworkPass[];
}

const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 uv;
`;

/** A network in the text form its passes are published in: `//!BIND` what it reads, `//!SAVE` what
 *  it writes, `//!WIDTH ... 2 *` for the doubled one, and a `hook()` for the colour. */
export function fromPassText(name: string, text: string): Network {
  const passes = text
    .split("//!DESC")
    .slice(1)
    .map((part): NetworkPass => {
      const lines = part.split("\n").slice(1);
      const words = (key: string) => lines.filter((l) => l.startsWith(`//!${key} `)).map((l) => l.slice(key.length + 4).trim());
      const reads = words("BIND");
      return {
        reads,
        writes: [words("SAVE")[0] ?? "MAIN"],
        by: / 2 \*$/.test(words("WIDTH")[0] ?? "") ? 2 : 1,
        fs: `${HEAD}out vec4 o;
${reads
  .map(
    (n) => `uniform sampler2D ${n}_raw;
#define ${n}_size vec2(textureSize(${n}_raw, 0))
#define ${n}_pt (1.0 / ${n}_size)
#define ${n}_pos uv
#define ${n}_tex(at) texture(${n}_raw, at)
#define ${n}_texOff(by) texture(${n}_raw, uv + (by) / ${n}_size)`,
  )
  .join("\n")}
${lines.filter((l) => !l.startsWith("//!")).join("\n")}
void main() { o = hook(); }`,
      };
    });
  return { name, passes };
}

/** One layer: `out` groups of four numbers from every group of the ones before, over `size` x `size`
 *  points. */
export interface Layer {
  size: number;
  /** The groups read (the name a layer writes, or "luma"); `plus`: a second set added to them first. */
  reads: string;
  plus?: string | null;
  groups: number;
  writes: string;
  out: number;
  relu: boolean;
  bias: number[][];
  /** weights[out group][in group][y * size + x]: 16 numbers (a mat4, by columns), or 4 from luma. */
  weights: number[][][][];
}

/** Layers whose last four numbers are the 2 x 2 points of the brightness; `add`: on top of the
 *  brightness made larger the plain way. */
export interface Layers {
  layers: Layer[];
  add: boolean;
}

/** The brightness as the video has it (BT.709, 16-235), which such a network was made with. */
const LUMA = `float lumaOf(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)) * (219.0 / 255.0) + 16.0 / 255.0; }
`;

const number = (n: number) => {
  const s = String(Number(n.toPrecision(7)));
  return /[.e]/.test(s) ? s : `${s}.0`;
};

function layerPass(l: Layer): NetworkPass {
  const luma = l.reads === "luma";
  const from = luma ? ["MAIN"] : Array.from({ length: l.groups }, (_, g) => `${l.reads}_${g}`);
  const plus = l.plus ? Array.from({ length: l.groups }, (_, g) => `${l.plus}_${g}`) : [];
  const half = l.size >> 1;
  const sum: string[] = [];
  for (let y = 0; y < l.size; y++)
    for (let x = 0; x < l.size; x++)
      from.forEach((name, g) => {
        const at = `clamp(q + ivec2(${x - half}, ${y - half}), ivec2(0), top), 0)`;
        sum.push(luma ? `{ float v = lumaOf(texelFetch(MAIN_raw, ${at}.rgb);` : `{ vec4 v = texelFetch(${name}_raw, ${at}${plus[g] ? ` + texelFetch(${plus[g]}_raw, ${at}` : ""};`);
        for (let k = 0; k < l.out; k++) {
          const w = l.weights[k][g][y * l.size + x].map(number).join();
          sum.push(`r${k} += ${luma ? "vec4" : "mat4"}(${w}) * v;`);
        }
        sum.push("}");
      });
  const outs = Array.from({ length: l.out }, (_, k) => k);
  const reads = [...from, ...plus];
  return {
    reads,
    writes: outs.map((k) => `${l.writes}_${k}`),
    by: 1,
    fs: `${HEAD}${reads.map((n) => `uniform sampler2D ${n}_raw;`).join("\n")}
${outs.map((k) => `layout(location = ${k}) out vec4 o${k};`).join("\n")}
${luma ? LUMA : ""}void main() {
  ivec2 q = ivec2(gl_FragCoord.xy), top = textureSize(${reads[0]}_raw, 0) - 1;
  ${outs.map((k) => `vec4 r${k} = vec4(${l.bias[k].map(number).join()});`).join("\n  ")}
  ${sum.join("\n  ")}
  ${outs.map((k) => `o${k} = ${l.relu ? `max(r${k}, 0.0)` : `r${k}`};`).join("\n  ")}
}`,
  };
}

/** A network given as layers. It makes the brightness larger; the colours follow, enlarged the plain
 *  way (a video has them at half the size anyway). */
export function fromLayers(name: string, net: Layers): Network {
  const last = `${net.layers[net.layers.length - 1].writes}_0`;
  return {
    name,
    passes: [
      ...net.layers.map(layerPass),
      {
        reads: ["MAIN", last],
        writes: ["MAIN"],
        by: 2,
        fs: `${HEAD}uniform sampler2D MAIN_raw, ${last}_raw;
out vec4 o;
${LUMA}void main() {
  ivec2 q = ivec2(gl_FragCoord.xy);
  vec3 c = texture(MAIN_raw, uv).rgb;
  float y = texelFetch(${last}_raw, q >> 1, 0)[(q.y & 1) * 2 + (q.x & 1)];
  o = vec4(clamp(c + (y - ${net.add ? "0.0" : "lumaOf(c)"}) * (255.0 / 219.0), 0.0, 1.0), 1.0);
}`,
      },
    ],
  };
}

/** The networks "Smart" draws with, the better one first; the second is for a device that has no time
 *  for it. (They are only fetched when Smart is first used.) Measured on coded game and film pictures,
 *  1080p to 4K, against FSR 1: 1.2 dB and 0.7 dB closer to the 4K original.
 *  ArtCNN C4F16: MIT, LICENSES/ArtCNN-MIT.txt. Anime4K v3.2 Upscale CNN x2 (M): MIT,
 *  LICENSES/Anime4K-MIT.txt. */
export async function smartNetworks(): Promise<[Network, Network]> {
  const [art, anime] = await Promise.all([import("./nets/artcnn-c4f16.json"), import("./shaders/anime4k-m.glsl?raw")]);
  return [fromLayers("ArtCNN C4F16", art.default as Layers), fromPassText("Anime4K v3.2 x2 M", anime.default)];
}
