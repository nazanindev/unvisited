'use strict';

// Inferred detail. Past the photograph's resolution, this draws the same patch of sky with
// finer structure generated from the photograph itself: every pixel's brightness and color
// is split into point sources, a few bright ones and progressively more faint ones, placed
// by a fixed hash of sky position so the same place always looks the same. Catalogued stars
// are kept as single sharp points, and catalogued disk galaxies get spiral structure at the
// tilt and angle the survey measured. None of the fine detail is observed.

const Art = (() => {
  const canvas = document.getElementById('art');
  const gl = canvas.getContext('webgl', { premultipliedAlpha: true, alpha: true, antialias: false, preserveDrawingBuffer: true });
  const OCT = 20, NS = 24, NG = 8;
  let prog = null, tex = null, texSize = 0, loc = {};

  const VS = 'attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }';
  const FS = `
    precision highp float;
    uniform sampler2D uTex;
    uniform vec2 uRes, uTexC;
    uniform float uTexScale, uTexSize, uAlpha, uCell0, uSig;
    uniform vec2 uBase[${OCT}];
    uniform vec2 uFrac[${OCT}];
    uniform vec4 uS[${NS}];
    uniform vec3 uSc[${NS}];
    uniform vec4 uG[${NG}];
    uniform vec4 uG2[${NG}];
    uniform int uNS, uNG;

    // the same contrast, brightness and saturation the photograph gets from CSS
    vec3 tone(vec3 c) {
      c = (c - 0.5) * 1.42 + 0.5;
      c = max(c * 0.94, 0.0);
      float l = dot(c, vec3(0.299, 0.587, 0.114));
      return max(mix(vec3(l), c, 1.3), 0.0);
    }
    vec3 hash3(vec2 p, float k) {
      vec3 q = vec3(dot(p, vec2(127.1, 311.7)) + k * 17.3, dot(p, vec2(269.5, 183.3)) + k * 5.1, dot(p, vec2(419.2, 371.9)) + k * 29.7);
      return fract(sin(q) * 43758.5453);
    }

    void main() {
      vec2 frag = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);

      // the photograph, sampled smoothly
      vec2 tp = (frag - uTexC) / uTexScale + uTexSize * 0.5;
      vec2 e = min(tp, uTexSize - tp);
      float edge = smoothstep(2.0, 40.0, min(e.x, e.y));
      vec2 ip = floor(tp - 0.5), f = fract(tp - 0.5);
      f = f * f * (3.0 - 2.0 * f);
      vec2 uv = (ip + f + 0.5) / uTexSize;
      vec3 base = tone(texture2D(uTex, uv).rgb);
      // a slightly blurred copy drives the generated points, so photographic noise does not turn into speckle
      float o = 1.3 / uTexSize;
      vec3 soft = tone(0.2 * (texture2D(uTex, uv).rgb + texture2D(uTex, uv + vec2(o, 0.0)).rgb + texture2D(uTex, uv - vec2(o, 0.0)).rgb + texture2D(uTex, uv + vec2(0.0, o)).rgb + texture2D(uTex, uv - vec2(0.0, o)).rgb));

      // catalogued stars stay single points: blank their blur, draw a sharp core with spikes
      float mask = 1.0;
      vec3 crisp = vec3(0.0);
      for (int i = 0; i < ${NS}; i++) {
        if (i >= uNS) break;
        vec2 dd = frag - uS[i].xy;
        float r = length(dd), rm = uS[i].z, s = uS[i].w;
        mask *= smoothstep(0.5 * rm, 1.25 * rm, r);
        float core = exp(-r * r / (2.0 * s * s));
        float sp = exp(-abs(dd.x) / (s * 0.4)) * exp(-abs(dd.y) / (s * 10.0)) + exp(-abs(dd.y) / (s * 0.4)) * exp(-abs(dd.x) / (s * 10.0));
        float halo = 0.5 * clamp(90.0 / rm, 0.06, 1.0) * exp(-r / (rm * 0.28));
        crisp += uSc[i] * (1.7 * core + 0.45 * sp + halo);
      }

      // catalogued disk galaxies: spiral structure laid over their light
      float gmod = 1.0;
      vec3 gtint = vec3(1.0);
      for (int i = 0; i < ${NG}; i++) {
        if (i >= uNG) break;
        vec2 dd = (frag - uG[i].xy) / uG[i].z;
        float ca = cos(uG[i].w), sa = sin(uG[i].w);
        vec2 q = vec2(dd.x * ca + dd.y * sa, (-dd.x * sa + dd.y * ca) / uG2[i].x);
        float r = length(q);
        float th = atan(q.y, q.x);
        float n = abs(uG2[i].y), dir = sign(uG2[i].y);
        float arm = 0.5 + 0.5 * cos(n * (th - dir * log(max(r, 0.05) / 0.1) / uG2[i].z));
        float inside = smoothstep(0.14, 0.34, r) * (1.0 - smoothstep(1.3, 1.9, r)) * uG2[i].w;
        gmod *= mix(1.0, 0.3 + 1.9 * arm * arm, inside);
        gtint = mix(gtint, mix(vec3(1.08, 0.97, 0.85), vec3(0.82, 0.93, 1.2), arm), inside * 0.7);
      }

      vec3 I = base * mask * gmod * gtint;
      // light for the generated points: less saturated than the photograph, noise floor removed,
      // plus a faint even floor so dark sky still yields faint points deep in the zoom
      vec3 S = soft * mask * gmod * gtint;
      S = mix(vec3(dot(S, vec3(0.299, 0.587, 0.114))), S, 0.55);
      S = max(S - 0.035, 0.0) + vec3(0.016, 0.016, 0.019);

      // split the light into point sources, octave by octave: each finer octave has four times
      // as many candidate stars carrying half the light of the one before
      float resolved = 0.0;
      vec3 stars = vec3(0.0);
      float cellPx = uCell0, w = 0.5;
      for (int k = 0; k < ${OCT}; k++) {
        if (cellPx < 3.0) break;
        float vis = smoothstep(0.6, 2.0, cellPx * sqrt(w));
        vec2 cf = uFrac[k] + (frag - uRes * 0.5) / cellPx;
        vec2 id = floor(cf), ff = cf - id;
        vec2 key = mod(id + uBase[k], 4096.0);
        vec3 h = hash3(key, float(k));
        if (h.x < 0.25) {
          vec3 h2 = hash3(key + 7.7, float(k) + 3.0);
          vec2 dp = (ff - (0.2 + 0.6 * h.yz)) * cellPx;
          float sg = uSig * (0.7 + 1.0 * h2.z * h2.z);
          float g = exp(-dot(dp, dp) / (2.0 * sg * sg));
          float amp = w * cellPx * cellPx / (6.283 * sg * sg) * (0.12 + 3.5 * h2.x * h2.x * h2.x) / 0.25;
          vec3 tint = mix(vec3(1.0, 0.80, 0.60), vec3(0.72, 0.84, 1.0), h2.y);
          stars += S * tint * min(amp, 60.0) * g * vis;
        }
        resolved += w * vis;
        cellPx *= 0.5; w *= 0.5;
      }

      vec3 col = I * (1.0 - 0.6 * resolved) + stars + crisp;
      float a = uAlpha * edge;
      gl_FragColor = vec4(min(col, 1.0) * a, a);
    }`;

  function init() {
    if (!gl) return false;
    if (prog) return true;
    const sh = (type, src) => { const o = gl.createShader(type); gl.shaderSource(o, src); gl.compileShader(o); return o; };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { console.warn('detail shader failed', gl.getProgramInfoLog(p)); return false; }
    prog = p;
    for (const n of ['uTex', 'uRes', 'uTexC', 'uTexScale', 'uTexSize', 'uAlpha', 'uCell0', 'uSig', 'uBase', 'uFrac', 'uS', 'uSc', 'uG', 'uG2', 'uNS', 'uNG']) loc[n] = gl.getUniformLocation(prog, n);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const a = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(a);
    gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
    return true;
  }

  // img must have been loaded with crossOrigin set, from a server that allows it
  function setTexture(img) {
    if (!init()) return false;
    if (!tex) tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, img); } catch (e) { return false; }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    texSize = img.naturalWidth;
    return true;
  }

  // u: { alpha, dpr, texC:[x,y], texScale, cell0, viewX, viewY (world), stars:[[x,y,rad,sig,r,g,b]], gals:[[x,y,R,pa,cosInc,arms,pitch,strength]] }
  // Positions are css px; scales are css px per unit.
  function draw(u) {
    if (!prog || !tex) return false;
    const dpr = u.dpr;
    const w = Math.round(window.innerWidth * dpr), h = Math.round(window.innerHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    canvas.style.opacity = '1';
    gl.viewport(0, 0, w, h);
    gl.disable(gl.BLEND);
    gl.useProgram(prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(loc.uTex, 0);
    gl.uniform2f(loc.uRes, w, h);
    gl.uniform2f(loc.uTexC, u.texC[0] * dpr, u.texC[1] * dpr);
    gl.uniform1f(loc.uTexScale, u.texScale * dpr);
    gl.uniform1f(loc.uTexSize, texSize);
    gl.uniform1f(loc.uAlpha, u.alpha);
    gl.uniform1f(loc.uCell0, u.cell0 * dpr);
    gl.uniform1f(loc.uSig, 0.95 * dpr);

    // Where the screen centre falls in each octave's grid. Done here in double precision,
    // because the shader's floats cannot hold a sky position this finely.
    const base = new Float32Array(OCT * 2), frac = new Float32Array(OCT * 2);
    for (let k = 0; k < OCT; k++) {
      const n = Math.pow(2, 22 + k);
      const cx = u.viewX * n, cy = u.viewY * n;
      base[2 * k] = Math.floor(cx) % 4096; base[2 * k + 1] = Math.floor(cy) % 4096;
      frac[2 * k] = cx - Math.floor(cx); frac[2 * k + 1] = cy - Math.floor(cy);
    }
    gl.uniform2fv(loc.uBase, base);
    gl.uniform2fv(loc.uFrac, frac);

    const s = new Float32Array(NS * 4), sc = new Float32Array(NS * 3);
    const ns = Math.min(NS, u.stars.length);
    for (let i = 0; i < ns; i++) {
      const v = u.stars[i];
      s[4 * i] = v[0] * dpr; s[4 * i + 1] = v[1] * dpr; s[4 * i + 2] = v[2] * dpr; s[4 * i + 3] = v[3] * dpr;
      sc[3 * i] = v[4]; sc[3 * i + 1] = v[5]; sc[3 * i + 2] = v[6];
    }
    gl.uniform4fv(loc.uS, s); gl.uniform3fv(loc.uSc, sc); gl.uniform1i(loc.uNS, ns);

    const g = new Float32Array(NG * 4), g2 = new Float32Array(NG * 4);
    const ng = Math.min(NG, u.gals.length);
    for (let i = 0; i < ng; i++) {
      const v = u.gals[i];
      g[4 * i] = v[0] * dpr; g[4 * i + 1] = v[1] * dpr; g[4 * i + 2] = v[2] * dpr; g[4 * i + 3] = v[3];
      g2[4 * i] = v[4]; g2[4 * i + 1] = v[5]; g2[4 * i + 2] = v[6]; g2[4 * i + 3] = v[7];
    }
    gl.uniform4fv(loc.uG, g); gl.uniform4fv(loc.uG2, g2); gl.uniform1i(loc.uNG, ng);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return true;
  }

  function hide() { canvas.style.opacity = '0'; }

  return { setTexture, draw, hide, canvas, ok: () => !!gl && init() };
})();
