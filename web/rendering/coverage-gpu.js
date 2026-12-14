// Rasterize round-capped segments in one instanced draw. The destination tier
// stays on Canvas 2D so a lost GPU context can fall back for the current batch.
const VERTEX = `#version 300 es
in vec4 endpoints;
uniform vec2 viewport;
uniform float radius;
uniform float aa;
out vec2 pixel;
flat out vec4 segment;
void main() {
    vec2 a = endpoints.xy;
    vec2 b = endpoints.zw;
    vec2 direction = b - a;
    float len = length(direction);
    vec2 u = len > 0.00001 ? direction / len : vec2(1, 0);
    vec2 v = vec2(-u.y, u.x);
    float extent = radius + aa;
    float along = (gl_VertexID & 1) == 0 ? -extent : len + extent;
    float across = (gl_VertexID & 2) == 0 ? -extent : extent;
    pixel = a + u * along + v * across;
    segment = endpoints;
    vec2 clip = pixel / viewport * 2.0 - 1.0;
    gl_Position = vec4(clip.x, -clip.y, 0, 1);
}`;
const FRAGMENT = `#version 300 es
precision highp float;
uniform float radius;
uniform float aa;
uniform vec3 color;
in vec2 pixel;
flat in vec4 segment;
out vec4 outputColor;
void main() {
    vec2 delta = segment.zw - segment.xy;
    vec2 fromStart = pixel - segment.xy;
    float t = clamp(dot(fromStart, delta) / max(dot(delta, delta), 0.0000001), 0.0, 1.0);
    float d = length(fromStart - t * delta);
    float alpha = 1.0 - smoothstep(radius - aa, radius + aa, d);
    outputColor = vec4(color * alpha, alpha);
}`;

export function createCoverageGPU() {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', {
        alpha: true,
        antialias: false,
        premultipliedAlpha: true,
        depth: false,
        stencil: false,
    });
    if (!gl) return null;
    function shader(kind, source) {
        const value = gl.createShader(kind);
        gl.shaderSource(value, source);
        gl.compileShader(value);
        if (!gl.getShaderParameter(value, gl.COMPILE_STATUS)) {
            throw new Error(gl.getShaderInfoLog(value));
        }
        return value;
    }
    const program = gl.createProgram();
    try {
        const vertex = shader(gl.VERTEX_SHADER, VERTEX);
        const fragment = shader(gl.FRAGMENT_SHADER, FRAGMENT);
        gl.attachShader(program, vertex);
        gl.attachShader(program, fragment);
        gl.linkProgram(program);
        gl.deleteShader(vertex);
        gl.deleteShader(fragment);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            throw new Error(gl.getProgramInfoLog(program));
        }
    } catch (error) {
        console.warn('[map] coverage WebGL unavailable', error);
        return null;
    }
    const buffer = gl.createBuffer();
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    const attr = gl.getAttribLocation(program, 'endpoints');
    gl.enableVertexAttribArray(attr);
    gl.vertexAttribPointer(attr, 4, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(attr, 1);
    const uniforms = Object.fromEntries(
        ['viewport', 'radius', 'aa', 'color'].map((key) => [
            key,
            gl.getUniformLocation(program, key),
        ]),
    );
    const maxViewport = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    return {
        draw(ctx, segments, count, cssWidth, cssHeight, scale) {
            if (gl.isContextLost()) return false;
            const width = ctx.canvas.width,
                height = ctx.canvas.height;
            if (!width || !height || width > maxViewport[0] || height > maxViewport[1])
                return false;
            if (canvas.width !== width) canvas.width = width;
            if (canvas.height !== height) canvas.height = height;
            gl.viewport(0, 0, width, height);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.useProgram(program);
            gl.bindVertexArray(vao);
            gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
            gl.bufferData(gl.ARRAY_BUFFER, segments.subarray(0, count * 4), gl.STREAM_DRAW);
            gl.uniform2f(uniforms.viewport, cssWidth, cssHeight);
            gl.uniform1f(uniforms.radius, ctx.lineWidth / 2);
            gl.uniform1f(uniforms.aa, 0.5 / scale);
            const color = Number.parseInt(ctx.strokeStyle.slice(1), 16);
            gl.uniform3f(
                uniforms.color,
                (color >>> 16) / 255,
                ((color >>> 8) & 255) / 255,
                (color & 255) / 255,
            );
            gl.enable(gl.BLEND);
            gl.blendEquation(gl.MAX);
            gl.blendFunc(gl.ONE, gl.ONE);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
            if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) return false;
            ctx.drawImage(canvas, 0, 0, cssWidth, cssHeight);
            return true;
        },
    };
}
