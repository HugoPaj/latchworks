// WebGL2 renderer for the layout's mask shapes: one instanced draw per layer (a unit quad, one
// instance per rectangle), with the layer's colour, fill alpha, outline and stipple pattern done
// in the fragment shader. Shapes are uploaded once per layout (static buffers) and drawn with the
// current view; layers outside the view are skipped and rectangles smaller than a pixel are
// culled (level of detail), so 100k+ shapes (dummy fill, a pad ring) pan and zoom at 60 fps.
// LayoutCanvas.tsx draws everything else (grid, labels, selection, rulers, halos, heatmaps) with
// Canvas2D on a canvas above this one, and falls back to Canvas2D for the shapes too when WebGL2
// is not available (software or headless browsers).
// 45° polygon shapes (`points`) are not uploaded here: LayoutCanvas leaves them out and
// layout-draw.ts fills their outlines on the Canvas2D overlay.

import type { Box, LayerName } from "../../../core/layout.ts";
import type { View } from "./layout-view.ts";

/** Stipple patterns, as the fragment shader numbers them. */
export const STIPPLE = { solid: 0, diagonal: 1, backDiagonal: 2, cross: 3, dots: 4, sparseDots: 5, horizontal: 6, vertical: 7 } as const;
export type Stipple = keyof typeof STIPPLE;

export interface GlLayer {
  name: LayerName;
  /** CSS hex colour. */
  color: string;
  fillAlpha: number;
  strokeAlpha: number;
  stipple: Stipple;
  /** World rectangles, x1 y1 x2 y2 per shape (nm). */
  rects: Float32Array;
  /** The box around them, for skipping a layer that is off screen. */
  bbox: Box;
}

const VS = `#version 300 es
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec4 a_rect;
uniform vec2 u_origin;
uniform float u_scale;
uniform vec2 u_offset;
uniform vec2 u_size;
uniform float u_minPx;
out vec2 v_local;
out vec2 v_px;
void main() {
  // World to CSS pixels (y down), as layout-view.ts toScreen does.
  vec2 lo = vec2((a_rect.x - u_origin.x) * u_scale + u_offset.x, u_offset.y - (a_rect.w - u_origin.y) * u_scale);
  vec2 hi = vec2((a_rect.z - u_origin.x) * u_scale + u_offset.x, u_offset.y - (a_rect.y - u_origin.y) * u_scale);
  vec2 px = hi - lo;
  // Level of detail: a rectangle smaller than u_minPx in both directions is culled; a thin one is drawn a pixel wide.
  if (px.x < u_minPx && px.y < u_minPx) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); v_local = vec2(0.0); v_px = vec2(0.0); return; }
  vec2 grow = max(vec2(1.0) - px, vec2(0.0)) * 0.5;
  vec2 p = mix(lo - grow, hi + grow, a_corner);
  v_px = max(px, vec2(1.0));
  v_local = a_corner * v_px;
  vec2 clip = vec2(p.x / u_size.x * 2.0 - 1.0, 1.0 - p.y / u_size.y * 2.0);
  gl_Position = vec4(clip, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision mediump float;
in vec2 v_local;
in vec2 v_px;
uniform vec4 u_color;
uniform float u_fill;
uniform float u_stroke;
uniform int u_stipple;
uniform float u_dpr;
out vec4 o;
float pattern(vec2 f) {
  vec2 q = floor(f / u_dpr);
  if (u_stipple == 1) return mod(q.x + q.y, 8.0) < 2.0 ? 1.0 : 0.35;
  if (u_stipple == 2) return mod(q.x - q.y, 8.0) < 2.0 ? 1.0 : 0.35;
  if (u_stipple == 3) return (mod(q.x + q.y, 8.0) < 1.5 || mod(q.x - q.y, 8.0) < 1.5) ? 1.0 : 0.35;
  if (u_stipple == 4) return (mod(q.x, 4.0) < 1.0 && mod(q.y, 4.0) < 1.0) ? 1.0 : 0.25;
  if (u_stipple == 5) return (mod(q.x, 8.0) < 1.0 && mod(q.y, 8.0) < 1.0) ? 1.0 : 0.15;
  if (u_stipple == 6) return mod(q.y, 6.0) < 1.5 ? 1.0 : 0.35;
  if (u_stipple == 7) return mod(q.x, 6.0) < 1.5 ? 1.0 : 0.35;
  return 1.0;
}
void main() {
  float edge = min(min(v_local.x, v_px.x - v_local.x), min(v_local.y, v_px.y - v_local.y));
  float a = edge < 1.0 ? u_stroke : u_fill * pattern(gl_FragCoord.xy);
  o = vec4(u_color.rgb * a, a);
}`;

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h.slice(0, 6), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) ?? "shader did not compile");
  return sh;
}

/** The instanced-rectangle renderer on one canvas. `create` returns null where WebGL2 is not available. */
export class LayoutGl {
  private gl: WebGL2RenderingContext;
  private prog: WebGLProgram;
  private quad: WebGLBuffer;
  private vao: WebGLVertexArrayObject;
  private buffers = new Map<LayerName, { buf: WebGLBuffer; count: number }>();
  private uploaded: unknown = null;
  private origin = { x: 0, y: 0 };
  private loc: Record<string, WebGLUniformLocation | null> = {};

  static create(canvas: HTMLCanvasElement): LayoutGl | null {
    try {
      const gl = canvas.getContext("webgl2", { premultipliedAlpha: true, antialias: false, preserveDrawingBuffer: false });
      if (!gl) return null;
      return new LayoutGl(gl);
    } catch {
      return null;
    }
  }

  private constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "program did not link");
    this.prog = prog;
    for (const u of ["u_origin", "u_scale", "u_offset", "u_size", "u_minPx", "u_color", "u_fill", "u_stroke", "u_stipple", "u_dpr"]) this.loc[u] = gl.getUniformLocation(prog, u);
    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);
    this.quad = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }

  /** Uploads the layers' rectangles (once per `key`, normally the layout object), relative to an origin for float precision. */
  upload(key: unknown, layers: GlLayer[], origin: { x: number; y: number }) {
    if (this.uploaded === key) return;
    const gl = this.gl;
    for (const b of this.buffers.values()) gl.deleteBuffer(b.buf);
    this.buffers.clear();
    this.origin = origin;
    for (const l of layers) {
      const rel = new Float32Array(l.rects.length);
      for (let i = 0; i < l.rects.length; i += 4) {
        rel[i] = l.rects[i] - origin.x;
        rel[i + 1] = l.rects[i + 1] - origin.y;
        rel[i + 2] = l.rects[i + 2] - origin.x;
        rel[i + 3] = l.rects[i + 3] - origin.y;
      }
      const buf = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, rel, gl.STATIC_DRAW);
      this.buffers.set(l.name, { buf, count: rel.length / 4 });
    }
    this.uploaded = key;
  }

  /** Draws the uploaded layers that are visible, in order, with the current view. Returns how many rectangles were submitted. */
  draw(view: View, size: { w: number; h: number }, dpr: number, background: string, layers: GlLayer[], visible: (l: LayerName) => boolean): number {
    const gl = this.gl;
    const canvas = gl.canvas as HTMLCanvasElement;
    const tw = Math.round(size.w * dpr), th = Math.round(size.h * dpr);
    if (canvas.width !== tw || canvas.height !== th) {
      canvas.width = tw;
      canvas.height = th;
    }
    gl.viewport(0, 0, tw, th);
    const [r, g, b] = hexToRgb(background.startsWith("#") ? background : "#ffffff");
    gl.clearColor(r, g, b, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    // The view is offset by the origin so that small numbers reach the GPU.
    gl.uniform2f(this.loc.u_origin, 0, 0);
    gl.uniform1f(this.loc.u_scale, view.scale);
    gl.uniform2f(this.loc.u_offset, view.ox + this.origin.x * view.scale, view.oy - this.origin.y * view.scale);
    gl.uniform2f(this.loc.u_size, size.w, size.h);
    gl.uniform1f(this.loc.u_minPx, 0.35);
    gl.uniform1f(this.loc.u_dpr, dpr);
    const left = -view.ox / view.scale, right = (size.w - view.ox) / view.scale;
    const top = view.oy / view.scale, bottom = (view.oy - size.h) / view.scale;
    let drawn = 0;
    for (const l of layers) {
      if (!visible(l.name)) continue;
      const b = this.buffers.get(l.name);
      if (!b || !b.count) continue;
      if (l.bbox.x2 < left || l.bbox.x1 > right || l.bbox.y2 < bottom || l.bbox.y1 > top) continue;
      const [cr, cg, cb] = hexToRgb(l.color);
      gl.uniform4f(this.loc.u_color, cr, cg, cb, 1);
      gl.uniform1f(this.loc.u_fill, l.fillAlpha);
      gl.uniform1f(this.loc.u_stroke, l.strokeAlpha);
      gl.uniform1i(this.loc.u_stipple, STIPPLE[l.stipple]);
      gl.bindBuffer(gl.ARRAY_BUFFER, b.buf);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(1, 1);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, b.count);
      drawn += b.count;
    }
    gl.bindVertexArray(null);
    return drawn;
  }

  dispose() {
    const gl = this.gl;
    for (const b of this.buffers.values()) gl.deleteBuffer(b.buf);
    this.buffers.clear();
    gl.deleteBuffer(this.quad);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.prog);
    this.uploaded = null;
  }
}
