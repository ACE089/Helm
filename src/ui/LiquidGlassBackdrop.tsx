import { useEffect, useRef } from "react";

const VERTEX_SHADER = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

// Real-time cool-toned optical light field with warm-white caustic refraction,
// micro-grain dithering, and gentle peripheral framing. Rendered at low internal
// resolution and bilinearly upscaled for silky transitions and minimal GPU load.
const FRAGMENT_SHADER = `
precision mediump float;
varying vec2 v_uv;
uniform float u_time;
uniform float u_dark;
uniform vec2 u_res;

float hash21(vec2 p) {
  p = fract(p * vec2(234.34, 435.345));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float fbm(vec2 p) {
  float value = 0.0;
  float amp = 0.52;
  mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 4; i++) {
    value += amp * noise(p);
    p = rot * p * 1.92 + vec2(1.7, 2.3);
    amp *= 0.5;
  }
  return value;
}

void main() {
  vec2 uv = v_uv;
  float aspect = u_res.x / max(u_res.y, 1.0);
  vec2 p = vec2((uv.x - 0.5) * aspect, uv.y - 0.5);

  float t = u_time * 0.14;
  vec2 warpA = vec2(
    fbm(p * 1.35 + vec2(t * 0.55, -t * 0.35)),
    fbm(p * 1.35 + vec2(-t * 0.42 + 3.1, t * 0.48 + 1.4))
  );
  vec2 warpB = vec2(
    fbm(p * 1.85 + warpA * 1.45 + vec2(t * 0.28, t * 0.22)),
    fbm(p * 1.85 + warpA * 1.35 + vec2(-t * 0.25, t * 0.31))
  );

  // Soft out-of-focus atmospheric bokeh — low contrast, pillowy diffusion,
  // zero harsh metallic bands or high-specular streaks.
  float field = fbm(p * 1.15 + warpB * 0.95);
  float drift = fbm(p * 0.85 - warpA * 0.75 + vec2(t * 0.18, -t * 0.14));
  float softDepth = clamp(field * 0.56 + drift * 0.44, 0.0, 1.0);

  // Broad, ultra-soft ambient light pockets (simulating defocused daylight / room light).
  float pocketA = exp(-dot(uv - vec2(0.14, 0.22), uv - vec2(0.14, 0.22)) * 2.1);
  float pocketB = exp(-dot(uv - vec2(0.76, 0.18), uv - vec2(0.76, 0.18)) * 1.8);
  float pocketC = exp(-dot(uv - vec2(0.22, 0.84), uv - vec2(0.22, 0.84)) * 2.0);
  float pocketD = exp(-dot(uv - vec2(0.84, 0.82), uv - vec2(0.84, 0.82)) * 2.2);
  float ambient = clamp(softDepth * 0.62 + pocketA * 0.24 + pocketB * 0.18 + pocketC * 0.20 + pocketD * 0.16, 0.0, 1.0);
  float warmBreath = smoothstep(0.35, 0.92, drift * 0.65 + pocketC * 0.45 + pocketA * 0.25);

  vec3 col;
  if (u_dark > 0.5) {
    // Deep, calm, neutral matte charcoal dark glass — zero blue cast or chrome sheen.
    vec3 cBase = vec3(15.0, 15.0, 15.0) / 255.0;     // #0F0F0F deep matte obsidian
    vec3 cMid  = vec3(26.0, 26.0, 27.0) / 255.0;     // #1A1A1B neutral smoked graphite
    vec3 cAir  = vec3(40.0, 40.0, 41.0) / 255.0;     // #282829 calm frosted mist
    vec3 cWarm = vec3(52.0, 50.0, 46.0) / 255.0;     // #34322E whisper of warm room light

    col = mix(cBase, cMid, smoothstep(0.15, 0.62, ambient));
    col = mix(col, cAir, smoothstep(0.45, 0.95, ambient) * 0.72);
    col = mix(col, cWarm, warmBreath * 0.42);

    float dist = length((uv - 0.5) * vec2(1.06, 1.02));
    float vig = 1.0 - smoothstep(0.45, 1.15, dist) * 0.18;
    col *= vig;
  } else {
    // Airy, sunlit cloud-glass daylight mist — soft & weightless, zero cool blue/aluminum grey.
    vec3 cBase = vec3(248.0, 248.0, 249.0) / 255.0;  // #F8F8F9 airy daylight mist
    vec3 cMid  = vec3(242.0, 242.0, 244.0) / 255.0;  // #F2F2F4 soft pearl frost
    vec3 cAir  = vec3(236.0, 237.0, 240.0) / 255.0;  // #ECEEF0 gentle cloud diffusion
    vec3 cWarm = vec3(255.0, 254.0, 251.0) / 255.0;  // #FFFEFB gentle daylight glow

    col = mix(cBase, cMid, smoothstep(0.18, 0.66, ambient));
    col = mix(col, cAir, smoothstep(0.50, 0.96, ambient) * 0.48);
    col = mix(col, cWarm, warmBreath * 0.82);
  }

  float grain = (hash21(gl_FragCoord.xy + fract(u_time)) - 0.5) * (u_dark > 0.5 ? 0.008 : 0.004);
  col = clamp(col + grain, 0.0, 1.0);
  gl_FragColor = vec4(col, 1.0);
}
`;

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function drawFallback2d(ctx: CanvasRenderingContext2D, width: number, height: number, dark: boolean, t: number) {
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = dark ? "#121212" : "#f7f7f8";
  ctx.fillRect(0, 0, width, height);

  const dx = Math.sin(t * 0.18) * width * 0.04;
  const dy = Math.cos(t * 0.15) * height * 0.04;

  const orbs = dark
    ? [
        { x: width * 0.16 + dx, y: height * 0.24 + dy, r: width * 0.56, c0: "rgba(42, 42, 43, 0.58)", c1: "rgba(42, 42, 43, 0)" },
        { x: width * 0.76 - dx, y: height * 0.20 + dy * 0.6, r: width * 0.52, c0: "rgba(35, 35, 36, 0.50)", c1: "rgba(35, 35, 36, 0)" },
        { x: width * 0.24 + dx * 0.6, y: height * 0.82 - dy * 0.5, r: width * 0.48, c0: "rgba(52, 50, 46, 0.36)", c1: "rgba(52, 50, 46, 0)" },
      ]
    : [
        { x: width * 0.16 + dx, y: height * 0.24 + dy, r: width * 0.58, c0: "rgba(236, 237, 240, 0.55)", c1: "rgba(236, 237, 240, 0)" },
        { x: width * 0.76 - dx, y: height * 0.20 + dy * 0.6, r: width * 0.54, c0: "rgba(242, 242, 244, 0.50)", c1: "rgba(242, 242, 244, 0)" },
        { x: width * 0.36 + dx * 0.6, y: height * 0.36 - dy * 0.5, r: width * 0.44, c0: "rgba(255, 254, 251, 0.88)", c1: "rgba(255, 254, 251, 0)" },
      ];

  for (const orb of orbs) {
    const grad = ctx.createRadialGradient(orb.x, orb.y, 0, orb.x, orb.y, orb.r);
    grad.addColorStop(0, orb.c0);
    grad.addColorStop(1, orb.c1);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);
  }
}

export function LiquidGlassBackdrop({ enabled }: { enabled: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (!enabled) return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const reducedTransparency = window.matchMedia("(prefers-reduced-transparency: reduce)");
    if (reducedTransparency.matches) return;

    const gl = canvas.getContext("webgl", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "low-power",
      preserveDrawingBuffer: false,
    });

    let program: WebGLProgram | null = null;
    let buffer: WebGLBuffer | null = null;
    let uTime: WebGLUniformLocation | null = null;
    let uDark: WebGLUniformLocation | null = null;
    let uRes: WebGLUniformLocation | null = null;
    let ctx2d: CanvasRenderingContext2D | null = null;

    if (gl) {
      const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
      if (vs && fs) {
        program = gl.createProgram();
        if (program) {
          gl.attachShader(program, vs);
          gl.attachShader(program, fs);
          gl.linkProgram(program);
          if (gl.getProgramParameter(program, gl.LINK_STATUS)) {
            gl.useProgram(program);
            buffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
            gl.bufferData(
              gl.ARRAY_BUFFER,
              new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
              gl.STATIC_DRAW,
            );
            const pos = gl.getAttribLocation(program, "a_pos");
            gl.enableVertexAttribArray(pos);
            gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0);
            uTime = gl.getUniformLocation(program, "u_time");
            uDark = gl.getUniformLocation(program, "u_dark");
            uRes = gl.getUniformLocation(program, "u_res");
          } else {
            gl.deleteProgram(program);
            program = null;
          }
        }
        gl.deleteShader(vs);
        gl.deleteShader(fs);
      }
    }

    if (!program) {
      ctx2d = canvas.getContext("2d");
      if (!ctx2d) return;
    }

    let width = 360;
    let height = 225;
    let raf = 0;
    let lastDraw = 0;
    const startMs = performance.now();
    const frameInterval = 1000 / 28;

    const isDark = () => document.documentElement.dataset.theme === "dark";

    const resize = () => {
      const w = Math.max(240, Math.min(480, Math.round(window.innerWidth * 0.34)));
      const h = Math.max(150, Math.min(300, Math.round(window.innerHeight * 0.34)));
      width = w;
      height = h;
      canvas.width = w;
      canvas.height = h;
      if (gl && program) {
        gl.viewport(0, 0, w, h);
      }
    };

    const draw = (now: number) => {
      const elapsed = reducedMotion.matches ? 2.4 : (now - startMs) / 1000 + 2.4;
      const dark = isDark();
      if (gl && program) {
        gl.uniform1f(uTime, elapsed);
        gl.uniform1f(uDark, dark ? 1.0 : 0.0);
        gl.uniform2f(uRes, width, height);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } else if (ctx2d) {
        drawFallback2d(ctx2d, width, height, dark, elapsed);
      }
    };

    const tick = (now: number) => {
      if (
        document.hidden ||
        reducedMotion.matches ||
        reducedTransparency.matches ||
        document.documentElement.dataset.nativeGlass === "true"
      ) {
        raf = 0;
        return;
      }
      if (now - lastDraw >= frameInterval - 1) {
        lastDraw = now;
        draw(now);
      }
      raf = requestAnimationFrame(tick);
    };

    const restart = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      if (
        document.hidden ||
        reducedTransparency.matches ||
        document.documentElement.dataset.nativeGlass === "true"
      ) {
        return;
      }
      resize();
      lastDraw = performance.now();
      draw(lastDraw);
      if (!reducedMotion.matches) {
        raf = requestAnimationFrame(tick);
      }
    };

    const themeObserver = new MutationObserver(() => {
      restart();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-native-glass"],
    });

    window.addEventListener("resize", restart);
    document.addEventListener("visibilitychange", restart);
    reducedMotion.addEventListener("change", restart);
    reducedTransparency.addEventListener("change", restart);
    restart();

    return () => {
      cancelAnimationFrame(raf);
      themeObserver.disconnect();
      window.removeEventListener("resize", restart);
      document.removeEventListener("visibilitychange", restart);
      reducedMotion.removeEventListener("change", restart);
      reducedTransparency.removeEventListener("change", restart);
      if (gl) {
        if (buffer) gl.deleteBuffer(buffer);
        if (program) gl.deleteProgram(program);
      }
    };
  }, [enabled]);

  if (!enabled) return null;
  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="liquid-glass-backdrop pointer-events-none fixed inset-0 z-0 h-full w-full select-none"
    />
  );
}
