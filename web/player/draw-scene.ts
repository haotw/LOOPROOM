import { MAX_SCENE_OBJECTS, sceneObjectYaw, type SceneFrame } from '../../shared/protocol.ts';

type Camera = SceneFrame['camera'];
type Kind = SceneFrame['objects'][number]['kind'];
type Vector = [number, number, number];
type Mesh = { vertices: number[]; indices: number[] };
type GpuMesh = { vertices: WebGLBuffer; indices: WebGLBuffer; count: number };
type LabelTexture = { texture: WebGLTexture; aspect: number };

const LABEL_HEIGHT = 96;
const LABEL_MAX_WIDTH = 512;
const LABEL_PADDING = 6;
const LABEL_FONT_SIZE = 68;
const LABEL_FACE_FILL = 0.88;
const MAX_LABEL_UV_SCALE = 1024;

const VERTEX_SHADER = `
  attribute vec3 a_position;
  attribute vec3 a_normal;
  attribute vec2 a_uv;
  uniform mat4 u_viewProjection;
  uniform vec3 u_center;
  uniform vec3 u_size;
  uniform vec2 u_yaw;
  uniform vec3 u_labelFace;
  varying mediump float v_labelFace;
  varying mediump vec3 v_normal;
  varying mediump vec2 v_uv;

  vec3 rotateY(vec3 v) {
    return vec3(u_yaw.x * v.x - u_yaw.y * v.z, v.y, u_yaw.y * v.x + u_yaw.x * v.z);
  }

  void main() {
    vec3 position = u_center + rotateY(a_position * u_size);
    v_normal = normalize(rotateY(a_normal / max(u_size, vec3(0.000001))));
    v_uv = vec2(a_uv.x, 1.0 - a_uv.y);
    v_labelFace = dot(a_normal, u_labelFace);
    gl_Position = u_viewProjection * vec4(position, 1.0);
  }
`;

const FRAGMENT_SHADER = `
  precision mediump float;
  uniform vec3 u_color;
  uniform sampler2D u_texture;
  uniform sampler2D u_labelTexture;
  uniform vec2 u_labelScale;
  uniform vec3 u_labelColor;
  varying mediump float v_labelFace;
  varying mediump vec3 v_normal;
  varying mediump vec2 v_uv;

  void main() {
    vec3 normal = normalize(v_normal);
    float key = max(dot(normal, vec3(-0.39, 0.83, 0.40)), 0.0);
    float fill = max(dot(normal, vec3(0.59, 0.20, -0.78)), 0.0);
    vec4 texel = texture2D(u_texture, v_uv);
    vec3 material = u_color * mix(vec3(1.0), texel.rgb, texel.a);
    vec3 litMaterial = material * (0.52 + 0.47 * key + 0.16 * fill);
    if (v_labelFace > 0.5) {
      vec2 labelUv = (v_uv - 0.5) * u_labelScale + 0.5;
      if (all(equal(labelUv, clamp(labelUv, 0.0, 1.0)))) {
        float ink = texture2D(u_labelTexture, labelUv).a;
        litMaterial = mix(litMaterial, u_labelColor, ink);
      }
    }
    gl_FragColor = vec4(litMaterial, 1.0);
  }
`;

// WebGL takes column-major clip matrices. The camera looks down -Z at zero yaw.
export function sceneViewProjection(camera: Camera, aspect: number, matrix = new Float32Array(16)): Float32Array {
  const { x, y, z, yaw, pitch, fov } = camera;
  const sy = Math.sin(yaw), cy = Math.cos(yaw);
  const sp = Math.sin(pitch), cp = Math.cos(pitch);
  const rightX = cy, rightZ = sy;
  const upX = -sy * sp, upY = cp, upZ = cy * sp;
  const forwardX = sy * cp, forwardY = sp, forwardZ = -cy * cp;
  const horizontal = -(rightX * x + rightZ * z);
  const vertical = -(upX * x + upY * y + upZ * z);
  const forward = -(forwardX * x + forwardY * y + forwardZ * z);
  const scaleY = 1 / Math.tan(fov * Math.PI / 360);
  const scaleX = scaleY / aspect;
  const near = 0.05, far = 1024;
  const depth = (far + near) / (far - near);
  const depthOffset = -2 * far * near / (far - near);

  matrix[0] = scaleX * rightX;
  matrix[1] = scaleY * upX;
  matrix[2] = depth * forwardX;
  matrix[3] = forwardX;
  matrix[4] = 0;
  matrix[5] = scaleY * upY;
  matrix[6] = depth * forwardY;
  matrix[7] = forwardY;
  matrix[8] = scaleX * rightZ;
  matrix[9] = scaleY * upZ;
  matrix[10] = depth * forwardZ;
  matrix[11] = forwardZ;
  matrix[12] = scaleX * horizontal;
  matrix[13] = scaleY * vertical;
  matrix[14] = depth * forward + depthOffset;
  matrix[15] = forward;
  return matrix;
}

function boxMesh(): Mesh {
  const vertices: number[] = [];
  const indices: number[] = [];
  function face(normal: Vector, horizontal: Vector, vertical: Vector) {
    const start = vertices.length / 8;
    for (const [u, v] of [[0, 0], [1, 0], [1, 1], [0, 1]]) {
      const position = normal.map((side, i) => side / 2 + (u - 0.5) * horizontal[i] + (v - 0.5) * vertical[i]);
      vertices.push(...position, ...normal, u, v);
    }
    indices.push(start, start + 1, start + 2, start, start + 2, start + 3);
  }
  face([0, 0, 1], [1, 0, 0], [0, 1, 0]);
  face([0, 0, -1], [-1, 0, 0], [0, 1, 0]);
  face([1, 0, 0], [0, 0, -1], [0, 1, 0]);
  face([-1, 0, 0], [0, 0, 1], [0, 1, 0]);
  face([0, 1, 0], [1, 0, 0], [0, 0, -1]);
  face([0, -1, 0], [1, 0, 0], [0, 0, 1]);
  return { vertices, indices };
}

function sphereMesh(): Mesh {
  const vertices: number[] = [];
  const indices: number[] = [];
  const rings = 12, segments = 20;
  for (let ring = 0; ring <= rings; ring++) {
    const phi = Math.PI * ring / rings;
    for (let segment = 0; segment <= segments; segment++) {
      const theta = (2 * Math.PI * segment) / segments;
      const x = Math.sin(phi) * Math.cos(theta);
      const y = Math.cos(phi);
      const z = Math.sin(phi) * Math.sin(theta);
      vertices.push(x / 2, y / 2, z / 2, x, y, z, segment / segments, 1 - ring / rings);
      if (ring < rings && segment < segments) {
        const top = ring * (segments + 1) + segment;
        const bottom = top + segments + 1;
        indices.push(top, top + 1, bottom, bottom, top + 1, bottom + 1);
      }
    }
  }
  return { vertices, indices };
}

function cylinderMesh(): Mesh {
  const vertices: number[] = [];
  const indices: number[] = [];
  const segments = 20;
  for (let i = 0; i <= segments; i++) {
    const u = i / segments;
    const angle = 2 * Math.PI * u;
    const x = Math.cos(angle), z = Math.sin(angle);
    vertices.push(x / 2, -0.5, z / 2, x, 0, z, u, 0, x / 2, 0.5, z / 2, x, 0, z, u, 1);
    if (i < segments) {
      const bottom = i * 2;
      indices.push(bottom, bottom + 1, bottom + 2, bottom + 2, bottom + 1, bottom + 3);
    }
  }
  for (const side of [-1, 1]) {
    const center = vertices.length / 8;
    const y = side / 2;
    vertices.push(0, y, 0, 0, side, 0, 0.5, 0.5);
    for (let i = 0; i <= segments; i++) {
      const angle = side * 2 * Math.PI * i / segments;
      const x = Math.cos(angle) / 2, z = Math.sin(angle) / 2;
      vertices.push(x, y, z, 0, side, 0, x + 0.5, z + 0.5);
      if (i < segments) indices.push(center, center + i + 2, center + i + 1);
    }
  }
  return { vertices, indices };
}

function compile(gl: WebGLRenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Cannot create a WebGL shader.');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(log || 'Cannot compile the WebGL shader.');
  }
  return shader;
}

function rgb(color: string): Vector {
  const value = Number.parseInt(color.slice(1), 16);
  return [(value >> 16) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

export function createSceneRenderer(canvas: HTMLCanvasElement, images: ReadonlyMap<string, ImageBitmap>) {
  // The final scene remains visible after the game worker stops drawing.
  const context = canvas.getContext('webgl', { alpha: false, preserveDrawingBuffer: true });
  if (!context) throw new Error('WebGL is unavailable.');
  const gl = context;
  const buffers: WebGLBuffer[] = [];
  const textures = new Map<string, WebGLTexture>();
  const labelTextures = new Map<string, LabelTexture>();
  let labelContext: CanvasRenderingContext2D | null = null;
  const program = gl.createProgram();
  if (!program) throw new Error('Cannot create a WebGL program.');
  let white: WebGLTexture | null = null;
  const matrix = new Float32Array(16);

  function dispose() {
    gl.useProgram(null);
    gl.deleteProgram(program);
    buffers.forEach((buffer) => gl.deleteBuffer(buffer));
    textures.forEach((texture) => gl.deleteTexture(texture));
    labelTextures.forEach(({ texture }) => gl.deleteTexture(texture));
    labelTextures.clear();
    labelContext = null;
    gl.deleteTexture(white);
  }

  function buffer(target: number, values: Float32Array<ArrayBuffer> | Uint16Array<ArrayBuffer>) {
    const handle = gl.createBuffer();
    if (!handle) throw new Error('Cannot create a WebGL mesh buffer.');
    buffers.push(handle);
    gl.bindBuffer(target, handle);
    gl.bufferData(target, values, gl.STATIC_DRAW);
    return handle;
  }

  function uploadMesh(mesh: Mesh): GpuMesh {
    return {
      vertices: buffer(gl.ARRAY_BUFFER, new Float32Array(mesh.vertices)),
      indices: buffer(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(mesh.indices)),
      count: mesh.indices.length,
    };
  }

  function createTexture() {
    const texture = gl.createTexture();
    if (!texture) throw new Error('Cannot create a WebGL texture.');
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  function labelTexture(text: string): LabelTexture {
    const cached = labelTextures.get(text);
    if (cached) {
      labelTextures.delete(text);
      labelTextures.set(text, cached);
      return cached;
    }

    if (!labelContext) {
      const labelCanvas = canvas.ownerDocument.createElement('canvas');
      labelCanvas.height = LABEL_HEIGHT;
      labelContext = labelCanvas.getContext('2d');
      if (!labelContext) throw new Error('Cannot draw a scene surface label.');
    }
    const { canvas: labelCanvas } = labelContext;
    const fontFamily = 'system-ui, sans-serif';
    labelContext.font = `bold ${LABEL_FONT_SIZE}px ${fontFamily}`;
    const measuredWidth = labelContext.measureText(text).width;
    const availableWidth = LABEL_MAX_WIDTH - 2 * LABEL_PADDING;
    const fontSize = LABEL_FONT_SIZE * Math.min(1, availableWidth / measuredWidth);
    labelCanvas.width = Math.ceil(Math.min(measuredWidth, availableWidth)) + 2 * LABEL_PADDING;
    labelContext.font = `bold ${fontSize}px ${fontFamily}`;
    labelContext.textAlign = 'center';
    labelContext.textBaseline = 'middle';
    labelContext.fillStyle = '#FFFFFF';
    labelContext.fillText(text, labelCanvas.width / 2, LABEL_HEIGHT / 2, labelCanvas.width - 2 * LABEL_PADDING);

    const oldest = labelTextures.entries().next().value;
    if (labelTextures.size === MAX_SCENE_OBJECTS && oldest) {
      gl.deleteTexture(oldest[1].texture);
      labelTextures.delete(oldest[0]);
    }
    const texture = createTexture();
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, labelCanvas);
    } catch (error) {
      gl.deleteTexture(texture);
      throw error;
    }
    const label = { texture, aspect: labelCanvas.width / LABEL_HEIGHT };
    labelTextures.set(text, label);
    return label;
  }

  try {
    const shaders: WebGLShader[] = [];
    try {
      shaders.push(compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER));
      shaders.push(compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
      shaders.forEach((shader) => gl.attachShader(program, shader));
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(program) || 'Cannot link the WebGL program.');
      }
    } finally {
      shaders.forEach((shader) => gl.deleteShader(shader));
    }

    gl.useProgram(program);
    gl.enable(gl.DEPTH_TEST);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(gl.getUniformLocation(program, 'u_texture'), 0);
    gl.uniform1i(gl.getUniformLocation(program, 'u_labelTexture'), 1);
    white = createTexture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, white);
    gl.activeTexture(gl.TEXTURE0);
    for (const [assetId, image] of images) {
      const texture = createTexture();
      textures.set(assetId, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    }

    const meshes: Record<Kind, GpuMesh> = { box: uploadMesh(boxMesh()), sphere: uploadMesh(sphereMesh()), cylinder: uploadMesh(cylinderMesh()) };
    const position = gl.getAttribLocation(program, 'a_position');
    const normal = gl.getAttribLocation(program, 'a_normal');
    const uv = gl.getAttribLocation(program, 'a_uv');
    gl.enableVertexAttribArray(position);
    gl.enableVertexAttribArray(normal);
    gl.enableVertexAttribArray(uv);
    const viewProjection = gl.getUniformLocation(program, 'u_viewProjection');
    const center = gl.getUniformLocation(program, 'u_center');
    const size = gl.getUniformLocation(program, 'u_size');
    const yaw = gl.getUniformLocation(program, 'u_yaw');
    const color = gl.getUniformLocation(program, 'u_color');
    const labelFace = gl.getUniformLocation(program, 'u_labelFace');
    const labelScale = gl.getUniformLocation(program, 'u_labelScale');
    const labelColor = gl.getUniformLocation(program, 'u_labelColor');

    function draw(frame: SceneFrame) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(...rgb(frame.sky), 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.uniformMatrix4fv(viewProjection, false, sceneViewProjection(frame.camera, canvas.width / canvas.height, matrix));
      let boundMesh: GpuMesh | undefined;
      let boundTexture: WebGLTexture | null | undefined;
      for (const object of frame.objects) {
        const mesh = meshes[object.kind];
        if (boundMesh !== mesh) {
          gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vertices);
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indices);
          gl.vertexAttribPointer(position, 3, gl.FLOAT, false, 32, 0);
          gl.vertexAttribPointer(normal, 3, gl.FLOAT, false, 32, 12);
          gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, 32, 24);
          boundMesh = mesh;
        }
        const texture = (object.assetId ? textures.get(object.assetId) : undefined) ?? white;
        if (boundTexture !== texture) {
          gl.bindTexture(gl.TEXTURE_2D, texture);
          boundTexture = texture;
        }
        gl.uniform3f(center, object.x, object.y, object.z);
        gl.uniform3f(size, object.w, object.h, object.d);
        const angle = sceneObjectYaw(object);
        gl.uniform2f(yaw, Math.cos(angle), Math.sin(angle));
        gl.uniform3f(color, ...rgb(object.color));
        if (object.label) {
          gl.activeTexture(gl.TEXTURE1);
          const { aspect, texture } = labelTexture(object.label.text);
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.activeTexture(gl.TEXTURE0);
          const top = object.label.face === 'top';
          const faceAspect = object.w / (top ? object.d : object.h);
          // Fit the glyph mask to the face in local coordinates without stretching the text.
          const scale = faceAspect / aspect;
          const scaleX = Math.min(MAX_LABEL_UV_SCALE, Math.max(1, scale) / LABEL_FACE_FILL);
          const scaleY = Math.min(MAX_LABEL_UV_SCALE, Math.max(1, 1 / scale) / LABEL_FACE_FILL);
          gl.uniform2f(labelScale, scaleX, scaleY);
          gl.uniform3f(labelFace, 0, top ? 1 : 0, top ? 0 : 1);
          gl.uniform3f(labelColor, ...rgb(object.label.color ?? '#FFFFFF'));
        } else {
          gl.uniform3f(labelFace, 0, 0, 0);
        }
        gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_SHORT, 0);
      }
    }

    return { draw, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
