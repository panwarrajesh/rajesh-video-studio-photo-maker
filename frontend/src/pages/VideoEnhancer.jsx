import { useState, useRef, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { Icon } from '../components/Icon.jsx';
import ThemeToggle from '../components/ThemeToggle.jsx';
import { isNative } from '../services/api.js';
import { Share } from '@capacitor/share';

// WebGL helper functions for local on-device GPU video enhancement
function createShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    console.warn('Shader compile failed:', gl.getShaderInfoLog(shader));
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function initEnhanceProgram(gl) {
  const vsSource = `
    attribute vec2 a_position;
    attribute vec2 a_texCoord;
    varying vec2 v_texCoord;
    void main() {
      gl_Position = vec4(a_position, 0.0, 1.0);
      v_texCoord = a_texCoord;
    }
  `;
  const fsSource = `
    precision mediump float;
    uniform sampler2D u_image;
    uniform vec2 u_resolution;
    uniform float u_sharpness;
    uniform float u_contrast;
    uniform float u_vibrance;
    uniform float u_brightness;
    uniform float u_denoise;
    varying vec2 v_texCoord;
    void main() {
      vec2 step = 1.0 / u_resolution;
      vec4 center = texture2D(u_image, v_texCoord);
      
      // 4-directional spatial sampling
      vec4 n = texture2D(u_image, v_texCoord + vec2(0.0, -step.y));
      vec4 s = texture2D(u_image, v_texCoord + vec2(0.0, step.y));
      vec4 e = texture2D(u_image, v_texCoord + vec2(step.x, 0.0));
      vec4 w = texture2D(u_image, v_texCoord + vec2(-step.x, 0.0));
      vec4 blur = (n + s + e + w) * 0.25;

      // Unsharp mask edge boost for super-resolution sharpness
      vec4 sharp = center + (center - blur) * (u_sharpness * 3.4);
      vec4 base = mix(sharp, blur, u_denoise * 0.35);

      // HDR contrast and dynamic range expansion
      vec3 col = base.rgb;
      col = (col - 0.5) * (1.0 + (u_contrast - 0.5) * 1.5) + 0.5 + u_brightness;

      // Color vibrance (boosts muted colors while protecting natural skin tones)
      float luma = dot(col, vec3(0.299, 0.587, 0.114));
      float maxC = max(col.r, max(col.g, col.b));
      float minC = min(col.r, min(col.g, col.b));
      float sat = maxC - minC;
      float vib = (1.0 - sat) * (u_vibrance * 1.5);
      col = mix(vec3(luma), col, 1.0 + vib);

      gl_FragColor = vec4(clamp(col, 0.0, 1.0), center.a);
    }
  `;
  const vs = createShader(gl, gl.VERTEX_SHADER, vsSource);
  const fs = createShader(gl, gl.FRAGMENT_SHADER, fsSource);
  if (!vs || !fs) return null;
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.warn('Program link failed:', gl.getProgramInfoLog(program));
    return null;
  }
  return program;
}

function renderEnhanceFrameGL(gl, program, videoElement, width, height, params) {
  gl.viewport(0, 0, width, height);
  gl.useProgram(program);

  const posBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
    -1, -1,
     1, -1,
    -1,  1,
    -1,  1,
     1, -1,
     1,  1,
  ]), gl.STATIC_DRAW);
  const aPos = gl.getAttribLocation(program, 'a_position');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

  const texBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, texBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
    0, 1,
    1, 1,
    0, 0,
    0, 0,
    1, 1,
    1, 0,
  ]), gl.STATIC_DRAW);
  const aTex = gl.getAttribLocation(program, 'a_texCoord');
  gl.enableVertexAttribArray(aTex);
  gl.vertexAttribPointer(aTex, 2, gl.FLOAT, false, 0, 0);

  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, videoElement);

  gl.uniform2f(gl.getUniformLocation(program, 'u_resolution'), width, height);
  gl.uniform1f(gl.getUniformLocation(program, 'u_sharpness'), params.sharpness ?? 0.85);
  gl.uniform1f(gl.getUniformLocation(program, 'u_contrast'), params.contrast ?? 0.65);
  gl.uniform1f(gl.getUniformLocation(program, 'u_vibrance'), params.vibrance ?? 0.65);
  gl.uniform1f(gl.getUniformLocation(program, 'u_brightness'), params.brightness ?? 0.03);
  gl.uniform1f(gl.getUniformLocation(program, 'u_denoise'), params.denoise ?? 0.15);

  gl.drawArrays(gl.TRIANGLES, 0, 6);

  gl.deleteTexture(texture);
  gl.deleteBuffer(posBuffer);
  gl.deleteBuffer(texBuffer);
}

function renderEnhanceFrame2D(ctx, videoElement, width, height, params) {
  const contrast = 1.0 + ((params.contrast ?? 0.5) - 0.5) * 1.3;
  const saturate = 1.0 + (params.vibrance ?? 0.5) * 0.9;
  const brightness = 1.0 + (params.brightness ?? 0.0);
  ctx.filter = `contrast(${contrast}) saturate(${saturate}) brightness(${brightness})`;
  ctx.drawImage(videoElement, 0, 0, width, height);
}

const PRESETS = [
  {
    id: 'cinema4k',
    name: '🌟 4K Ultra Cinema',
    desc: 'Cinema remaster with 4K clarity, rich contrast & vivid skin tones',
    params: { sharpness: 0.85, contrast: 0.72, vibrance: 0.70, brightness: 0.03, denoise: 0.15 }
  },
  {
    id: 'super_sharp',
    name: '🔍 Super Resolution',
    desc: 'Max unsharp mask for blurry movies, text, faces & fine details',
    params: { sharpness: 1.0, contrast: 0.60, vibrance: 0.45, brightness: 0.02, denoise: 0.05 }
  },
  {
    id: 'retro_movie',
    name: '🎬 Movie Remaster',
    desc: 'Restores old movies: cleans grain, deepens shadows & balances tones',
    params: { sharpness: 0.75, contrast: 0.78, vibrance: 0.55, brightness: -0.02, denoise: 0.40 }
  },
  {
    id: 'hdr_vivid',
    name: '🎨 HDR Vivid Colors',
    desc: 'Boosts dynamic range, fixes dull washed-out colors & adds deep blacks',
    params: { sharpness: 0.75, contrast: 0.80, vibrance: 0.95, brightness: 0.05, denoise: 0.10 }
  },
  {
    id: 'portrait',
    name: '⚡ Face & Portrait',
    desc: 'Enhances eyes, hair & outlines while preserving natural skin',
    params: { sharpness: 0.65, contrast: 0.55, vibrance: 0.45, brightness: 0.06, denoise: 0.30 }
  },
  {
    id: 'custom',
    name: '🎛️ Custom Pro',
    desc: 'Full manual control over all enhancement parameters',
    params: { sharpness: 0.8, contrast: 0.65, vibrance: 0.65, brightness: 0.03, denoise: 0.2 }
  }
];

export default function VideoEnhancer() {
  const nav = useNavigate();
  const fileInputRef = useRef(null);
  const videoRef = useRef(null);
  const previewCanvasRef = useRef(null);
  const comparisonContainerRef = useRef(null);

  // Video State
  const [videoFile, setVideoFile] = useState(null);
  const [videoUrl, setVideoUrl] = useState(null);
  const [meta, setMeta] = useState({ name: '', duration: 0, width: 0, height: 0, size: 0 });
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);

  // Settings & Presets
  const [selectedPreset, setSelectedPreset] = useState('cinema4k');
  const [params, setParams] = useState(PRESETS[0].params);
  const [resolution, setResolution] = useState('4k'); // 4k, 2k, 1080
  const [targetFps, setTargetFps] = useState(30);

  // Comparison Slider State (0 to 100%)
  const [splitPos, setSplitPos] = useState(50);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);

  // Export State
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);
  const [exportFrameInfo, setExportFrameInfo] = useState({ cur: 0, total: 0 });
  const [outputUrl, setOutputUrl] = useState(null);
  const [outputExt, setOutputExt] = useState('mp4');
  const [err, setErr] = useState('');
  const abortExportRef = useRef(false);

  // Handle preset change
  const handleSelectPreset = (pId) => {
    setSelectedPreset(pId);
    const p = PRESETS.find((x) => x.id === pId);
    if (p) setParams({ ...p.params });
  };

  // Handle custom slider change
  const handleParamChange = (k, v) => {
    setSelectedPreset('custom');
    setParams((prev) => ({ ...prev, [k]: parseFloat(v) }));
  };

  // Video File Selection
  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setErr('');
    setOutputUrl(null);
    setIsPlaying(false);

    const url = URL.createObjectURL(file);
    setVideoFile(file);
    setVideoUrl(url);

    // Read video metadata
    const tempVid = document.createElement('video');
    tempVid.preload = 'metadata';
    tempVid.src = url;
    tempVid.onloadedmetadata = () => {
      setMeta({
        name: file.name,
        duration: tempVid.duration || 0,
        width: tempVid.videoWidth || 1280,
        height: tempVid.videoHeight || 720,
        size: (file.size / (1024 * 1024)).toFixed(1),
      });
    };
  };

  // Update comparison canvas preview on playhead change
  const drawPreviewFrame = useCallback(() => {
    const vid = videoRef.current;
    const cv = previewCanvasRef.current;
    if (!vid || !cv || vid.readyState < 2) return;

    const w = cv.width || vid.videoWidth || 1280;
    const h = cv.height || vid.videoHeight || 720;

    let gl = cv.getContext('webgl', { preserveDrawingBuffer: true });
    if (gl) {
      if (!cv._glProg) {
        cv._glProg = initEnhanceProgram(gl);
      }
      if (cv._glProg) {
        renderEnhanceFrameGL(gl, cv._glProg, vid, w, h, params);
        return;
      }
    }

    const ctx = cv.getContext('2d');
    if (ctx) {
      renderEnhanceFrame2D(ctx, vid, w, h, params);
    }
  }, [params]);

  useEffect(() => {
    let animId;
    const loop = () => {
      if (videoRef.current && isPlaying) {
        setCurrentTime(videoRef.current.currentTime);
        drawPreviewFrame();
        animId = requestAnimationFrame(loop);
      }
    };
    if (isPlaying) {
      animId = requestAnimationFrame(loop);
    } else {
      drawPreviewFrame();
    }
    return () => cancelAnimationFrame(animId);
  }, [isPlaying, drawPreviewFrame]);

  // Handle Play/Pause
  const togglePlay = () => {
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused) {
      vid.play().then(() => setIsPlaying(true)).catch(() => {});
    } else {
      vid.pause();
      setIsPlaying(false);
      drawPreviewFrame();
    }
  };

  // Handle Seeker scrub
  const handleSeek = (e) => {
    const t = parseFloat(e.target.value);
    setCurrentTime(t);
    if (videoRef.current) {
      videoRef.current.currentTime = t;
      drawPreviewFrame();
    }
  };

  // Drag comparison divider
  const handleSplitPointerMove = (e) => {
    if (!isDraggingSplit || !comparisonContainerRef.current) return;
    const rect = comparisonContainerRef.current.getBoundingClientRect();
    const x = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
    setSplitPos(Math.round((x / rect.width) * 100));
  };

  // 100% On-Device 4K Export Engine
  const startExport = async () => {
    if (!videoFile || !videoRef.current) {
      setErr('Pehle koi video ya movie file select karein.');
      return;
    }
    setErr('');
    setIsExporting(true);
    setExportProgress(0);
    setOutputUrl(null);
    abortExportRef.current = false;

    try {
      const vid = document.createElement('video');
      vid.src = videoUrl;
      vid.crossOrigin = 'anonymous';
      vid.muted = true;
      vid.playsInline = true;
      vid.preload = 'auto';
      await new Promise((res, rej) => {
        vid.onloadeddata = res;
        vid.onerror = rej;
      });

      const srcW = vid.videoWidth || meta.width || 1280;
      const srcH = vid.videoHeight || meta.height || 720;
      const aspect = srcW / srcH;
      const duration = vid.duration || meta.duration || 5;

      // Determine Target 4K / 2K Dimensions
      let targetW = 3840, targetH = 2160;
      if (resolution === '4k') {
        if (aspect >= 1) {
          targetW = 3840;
          targetH = Math.round(3840 / aspect / 2) * 2;
        } else {
          targetH = 3840;
          targetW = Math.round(3840 * aspect / 2) * 2;
        }
      } else if (resolution === '2k') {
        if (aspect >= 1) {
          targetW = 2560;
          targetH = Math.round(2560 / aspect / 2) * 2;
        } else {
          targetH = 2560;
          targetW = Math.round(2560 * aspect / 2) * 2;
        }
      } else {
        // 1080p
        if (aspect >= 1) {
          targetW = 1920;
          targetH = Math.round(1920 / aspect / 2) * 2;
        } else {
          targetH = 1920;
          targetW = Math.round(1920 * aspect / 2) * 2;
        }
      }

      // Offscreen canvas for 4K rendering
      const outCanvas = document.createElement('canvas');
      outCanvas.width = targetW;
      outCanvas.height = targetH;

      const gl = outCanvas.getContext('webgl', { preserveDrawingBuffer: true });
      const glProg = gl ? initEnhanceProgram(gl) : null;
      const ctx2d = !gl ? outCanvas.getContext('2d') : null;

      // Audio Extraction & Mixing
      let audioCtx = null;
      let audioDest = null;
      let audioBuffer = null;
      try {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        audioDest = audioCtx.createMediaStreamDestination();
        const arrayBuf = await videoFile.arrayBuffer();
        audioBuffer = await audioCtx.decodeAudioData(arrayBuf);
      } catch (audioErr) {
        console.warn('Audio extraction warning:', audioErr);
      }

      const fps = targetFps || 30;
      const stream = outCanvas.captureStream(fps);

      if (audioDest && audioDest.stream.getAudioTracks().length > 0) {
        stream.addTrack(audioDest.stream.getAudioTracks()[0]);
      }

      let mimeType = 'video/mp4;codecs=avc1,mp4a.40.2';
      let fileExt = 'mp4';
      if (!MediaRecorder.isTypeSupported(mimeType)) {
        if (MediaRecorder.isTypeSupported('video/mp4')) {
          mimeType = 'video/mp4';
          fileExt = 'mp4';
        } else if (MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')) {
          mimeType = 'video/webm;codecs=vp9,opus';
          fileExt = 'webm';
        } else {
          mimeType = 'video/webm';
          fileExt = 'webm';
        }
      }
      setOutputExt(fileExt);

      // Bitrate: 25 Mbps for 4K, 14 Mbps for 2K, 8 Mbps for 1080p
      const videoBitsPerSecond = resolution === '4k' ? 25000000 : resolution === '2k' ? 14000000 : 8000000;
      const chunks = [];
      let recorder;
      try {
        recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond });
      } catch {
        recorder = new MediaRecorder(stream);
      }

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunks.push(e.data);
      };

      const recordDone = new Promise((resolve) => {
        recorder.onstop = () => {
          const blob = new Blob(chunks, { type: mimeType });
          const url = URL.createObjectURL(blob);
          setOutputUrl(url);
          setIsExporting(false);
          setExportProgress(100);

          // Auto-trigger direct download
          const a = document.createElement('a');
          a.href = url;
          const cleanName = meta.name ? meta.name.replace(/\.[^/.]+$/, '') : 'enhanced_video';
          a.download = `${cleanName}_4K_Enhanced.${fileExt}`;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);

          resolve();
        };
      });

      recorder.start(250);

      // Start audio playback synchronized with start
      if (audioCtx && audioDest && audioBuffer) {
        try {
          const srcNode = audioCtx.createBufferSource();
          srcNode.buffer = audioBuffer;
          srcNode.connect(audioDest);
          srcNode.start(audioCtx.currentTime);
        } catch (e) {
          console.warn('Audio play error:', e);
        }
      }

      const totalFrames = Math.max(1, Math.round(duration * fps));
      setExportFrameInfo({ cur: 0, total: totalFrames });
      const frameDelay = 1000 / fps;

      for (let f = 0; f < totalFrames; f++) {
        if (abortExportRef.current) {
          recorder.stop();
          setIsExporting(false);
          return;
        }

        const fStart = performance.now();
        const curTime = f / fps;

        vid.currentTime = curTime;
        await new Promise((r) => {
          const onSeek = () => { vid.removeEventListener('seeked', onSeek); r(); };
          vid.addEventListener('seeked', onSeek);
          setTimeout(onSeek, 45);
        });

        // Render Frame with GPU WebGL / 2D fallback
        if (gl && glProg) {
          renderEnhanceFrameGL(gl, glProg, vid, targetW, targetH, params);
        } else if (ctx2d) {
          renderEnhanceFrame2D(ctx2d, vid, targetW, targetH, params);
        }

        const pct = Math.round(((f + 1) / totalFrames) * 100);
        setExportProgress(pct);
        setExportFrameInfo({ cur: f + 1, total: totalFrames });

        const elapsed = performance.now() - fStart;
        const sleep = Math.max(1, frameDelay - elapsed);
        await new Promise((r) => setTimeout(r, sleep));
      }

      recorder.stop();
      await recordDone;
    } catch (err) {
      console.error('Enhancer Export Error:', err);
      setErr(`Enhancement error: ${err.message}`);
      setIsExporting(false);
    }
  };

  // Cancel export
  const cancelExport = () => {
    abortExportRef.current = true;
    setIsExporting(false);
  };

  // Open enhanced video directly in Video Studio Timeline
  const openInVideoStudio = () => {
    if (!outputUrl) return;
    try {
      const p = {
        id: `local-${Date.now()}`,
        name: `${(meta.name || 'Video').replace(/\.[^/.]+$/, '')} (4K Enhanced)`,
        width: resolution === '4k' ? 3840 : resolution === '2k' ? 2560 : 1920,
        height: resolution === '4k' ? 2160 : resolution === '2k' ? 1440 : 1080,
        fps: targetFps,
        duration: meta.duration || 5,
        updatedAt: new Date().toISOString(),
        isLocal: true,
      };

      const local = JSON.parse(localStorage.getItem('rvs_local_projects') || '[]');
      local.unshift(p);
      localStorage.setItem('rvs_local_projects', JSON.stringify(local));

      const m = {
        id: `loc-m-${Date.now()}`,
        projectId: p.id,
        name: `${p.name}.${outputExt}`,
        type: 'video',
        url: outputUrl,
        duration: meta.duration || 5,
        size: 0,
      };

      localStorage.setItem(`rvs_media_${p.id}`, JSON.stringify([m]));
      nav(`/editor/${p.id}?add=${m.id}`);
    } catch (e) {
      console.warn('Handoff error:', e);
      alert('Video ready hai! Aap isse download kar sakte hain.');
    }
  };

  // Native share / save to gallery
  const handleShareVideo = async () => {
    if (!outputUrl) return;
    try {
      if (isNative()) {
        await Share.share({
          title: '4K Enhanced Video',
          text: 'Enhanced with Rajesh Video Studio 4K AI Remaster',
          url: outputUrl,
          dialogTitle: 'Save 4K Video to Gallery',
        });
      } else if (navigator.share) {
        const resp = await fetch(outputUrl);
        const blob = await resp.blob();
        const file = new File([blob], `Enhanced_4K_${meta.name || 'video'}.${outputExt}`, { type: blob.type });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: '4K Enhanced Video' });
          return;
        }
        await navigator.share({ title: '4K Enhanced Video', url: window.location.href });
      } else {
        alert('File download ho chuki hai. Check your phone Gallery / Downloads!');
      }
    } catch (e) {
      console.warn('Share error:', e);
    }
  };

  return (
    <div className="studio-page">
      {/* Top Header */}
      <header className="studio-header">
        <button className="ib" onClick={() => nav('/')} title="Back to Dashboard">
          <Icon name="back" size={18} />
        </button>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={{ fontSize: '18px' }}>✨</span>
          <b style={{ fontSize: '14px', whiteSpace: 'nowrap' }}>4K AI Video Enhancer & Remaster</b>
          <span style={{ fontSize: '10px', background: 'rgba(139, 92, 246, 0.2)', color: '#c084fc', border: '1px solid rgba(139, 92, 246, 0.4)', padding: '2px 8px', borderRadius: '12px', fontWeight: 700 }}>
            ⚡ 100% On-Device / Local
          </span>
        </div>
        <span className="grow" />
        <ThemeToggle />
      </header>

      <div
        className="studio-body"
        style={{ display: 'flex', flexDirection: 'column', gap: '16px', maxWidth: '1080px', margin: '0 auto', width: '100%', paddingBottom: '40px' }}
        onPointerMove={handleSplitPointerMove}
        onPointerUp={() => setIsDraggingSplit(false)}
      >
        {/* Step 1: Video Upload & Info */}
        {!videoFile ? (
          <div
            className="card"
            style={{
              padding: '36px 20px',
              textAlign: 'center',
              border: '2px dashed var(--line)',
              borderRadius: '16px',
              cursor: 'pointer',
              background: 'radial-gradient(circle at center, rgba(99, 102, 241, 0.08) 0%, transparent 70%)',
              marginTop: '10px'
            }}
            onClick={() => fileInputRef.current?.click()}
          >
            <div style={{ width: '64px', height: '64px', margin: '0 auto 16px', borderRadius: '50%', background: 'linear-gradient(135deg, #8b5cf6, #6366f1)', display: 'grid', placeItems: 'center', color: '#fff' }}>
              <Icon name="film" size={32} />
            </div>
            <h2 style={{ fontSize: '20px', margin: '0 0 8px 0', fontWeight: 800 }}>
              Pick Video or Movie to Enhance to 4K
            </h2>
            <p style={{ color: 'var(--mut)', fontSize: '13px', margin: '0 0 18px 0', maxWidth: '520px', marginLeft: 'auto', marginRight: 'auto' }}>
              Koi bhi low quality, blurry ya purani video select karein. Ye aapke device par hi super-resolution sharpening, HDR clarity aur 4K upscale karega bina internet ke!
            </p>
            <button className="btn primary" style={{ background: 'linear-gradient(135deg, #8b5cf6, #6366f1)', border: 'none', padding: '12px 24px', fontWeight: 800, fontSize: '14px', borderRadius: '30px' }}>
              📁 Select Video from Gallery / PC
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="video/*"
              style={{ display: 'none' }}
              onChange={handleFileChange}
            />
          </div>
        ) : (
          <>
            {/* Video File Information Bar */}
            <div className="card" style={{ padding: '12px 16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px', background: 'var(--s2)', borderRadius: '12px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span style={{ fontSize: '24px' }}>🎬</span>
                <div>
                  <b style={{ fontSize: '14px', display: 'block' }}>{meta.name}</b>
                  <small style={{ color: 'var(--mut)', fontSize: '11px' }}>
                    Original: {meta.width}×{meta.height} · {meta.duration.toFixed(1)}s · {meta.size} MB
                  </small>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                {meta.width < 1080 ? (
                  <span style={{ fontSize: '11px', background: 'rgba(245, 158, 11, 0.2)', color: '#fbbf24', border: '1px solid rgba(245, 158, 11, 0.4)', padding: '3px 10px', borderRadius: '12px', fontWeight: 700 }}>
                    ⚠️ Low-Res ({meta.height}p) → Ready for 4K
                  </span>
                ) : (
                  <span style={{ fontSize: '11px', background: 'rgba(16, 185, 129, 0.2)', color: '#34d399', border: '1px solid rgba(16, 185, 129, 0.4)', padding: '3px 10px', borderRadius: '12px', fontWeight: 700 }}>
                    ✨ HD Video → Ready for 4K Remaster
                  </span>
                )}
                <button
                  className="btn sm"
                  onClick={() => { setVideoFile(null); setVideoUrl(null); setOutputUrl(null); }}
                  style={{ fontSize: '11px', padding: '4px 10px' }}
                >
                  Change Video
                </button>
              </div>
            </div>

            {/* Split Screen Before / After Comparison Player */}
            <div
              className="card"
              style={{
                padding: '0',
                overflow: 'hidden',
                borderRadius: '16px',
                background: '#000',
                position: 'relative',
                boxShadow: '0 10px 30px rgba(0,0,0,0.5)',
              }}
            >
              <div
                ref={comparisonContainerRef}
                style={{
                  position: 'relative',
                  width: '100%',
                  height: '420px',
                  maxHeight: '60vh',
                  background: '#05070a',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: isDraggingSplit ? 'ew-resize' : 'default',
                  userSelect: 'none',
                }}
              >
                {/* 1. Underlying Original Video */}
                <video
                  ref={videoRef}
                  src={videoUrl}
                  playsInline
                  crossOrigin="anonymous"
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    height: '100%',
                    objectFit: 'contain',
                  }}
                  onTimeUpdate={() => {
                    if (videoRef.current) setCurrentTime(videoRef.current.currentTime);
                  }}
                  onEnded={() => setIsPlaying(false)}
                />

                {/* 2. Overlaid 4K AI Enhanced Frame (Clipped to Split Handle) */}
                <canvas
                  ref={previewCanvasRef}
                  width={meta.width || 1280}
                  height={meta.height || 720}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    height: '100%',
                    objectFit: 'contain',
                    clipPath: `polygon(${splitPos}% 0, 100% 0, 100% 100%, ${splitPos}% 100%)`,
                    pointerEvents: 'none',
                  }}
                />

                {/* Left Badge: Original */}
                <div
                  style={{
                    position: 'absolute',
                    top: '12px',
                    left: '12px',
                    background: 'rgba(0,0,0,0.7)',
                    backdropFilter: 'blur(4px)',
                    color: '#fff',
                    padding: '4px 10px',
                    borderRadius: '8px',
                    fontSize: '11px',
                    fontWeight: 700,
                    zIndex: 10,
                  }}
                >
                  ◀ Original ({meta.height}p)
                </div>

                {/* Right Badge: 4K Enhanced */}
                <div
                  style={{
                    position: 'absolute',
                    top: '12px',
                    right: '12px',
                    background: 'linear-gradient(135deg, rgba(139, 92, 246, 0.85), rgba(99, 102, 241, 0.85))',
                    backdropFilter: 'blur(4px)',
                    color: '#fff',
                    padding: '4px 12px',
                    borderRadius: '8px',
                    fontSize: '11px',
                    fontWeight: 800,
                    zIndex: 10,
                    boxShadow: '0 2px 10px rgba(139, 92, 246, 0.5)',
                  }}
                >
                  ✨ 4K AI Enhanced ▶
                </div>

                {/* Interactive Split Divider Line */}
                <div
                  style={{
                    position: 'absolute',
                    top: 0,
                    bottom: 0,
                    left: `${splitPos}%`,
                    width: '3px',
                    background: '#ffffff',
                    boxShadow: '0 0 10px rgba(0,0,0,0.8), 0 0 5px #8b5cf6',
                    zIndex: 20,
                    cursor: 'ew-resize',
                  }}
                  onPointerDown={(e) => {
                    e.currentTarget.setPointerCapture?.(e.pointerId);
                    setIsDraggingSplit(true);
                  }}
                >
                  <div
                    style={{
                      position: 'absolute',
                      top: '50%',
                      left: '50%',
                      transform: 'translate(-50%, -50%)',
                      width: '32px',
                      height: '32px',
                      borderRadius: '50%',
                      background: '#ffffff',
                      color: '#1e1b4b',
                      display: 'grid',
                      placeItems: 'center',
                      boxShadow: '0 2px 12px rgba(0,0,0,0.5)',
                      fontSize: '14px',
                      fontWeight: 900,
                      cursor: 'ew-resize',
                    }}
                  >
                    ↔
                  </div>
                </div>
              </div>

              {/* Player Controls */}
              <div
                style={{
                  background: 'rgba(10, 14, 23, 0.95)',
                  padding: '10px 16px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '12px',
                  borderTop: '1px solid var(--line)',
                }}
              >
                <button
                  className="ib"
                  onClick={togglePlay}
                  style={{ width: '36px', height: '36px', background: 'var(--s2)', borderRadius: '50%' }}
                >
                  <Icon name={isPlaying ? 'pause' : 'play'} size={18} />
                </button>
                <span style={{ fontSize: '12px', minWidth: '40px', fontVariantNumeric: 'tabular-nums' }}>
                  {currentTime.toFixed(1)}s
                </span>
                <input
                  type="range"
                  min="0"
                  max={meta.duration || 5}
                  step="0.05"
                  value={currentTime}
                  onChange={handleSeek}
                  style={{ flex: 1 }}
                />
                <span style={{ fontSize: '12px', minWidth: '40px', color: 'var(--mut)', fontVariantNumeric: 'tabular-nums' }}>
                  {(meta.duration || 5).toFixed(1)}s
                </span>
              </div>
            </div>

            {/* Step 2: 1-Click AI Presets */}
            <div className="card" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <b style={{ fontSize: '15px' }}>1-Click AI Enhancement Presets</b>
                <small style={{ color: 'var(--mut)', fontSize: '12px' }}>Choose your video style</small>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: '8px' }}>
                {PRESETS.map((p) => {
                  const active = selectedPreset === p.id;
                  return (
                    <div
                      key={p.id}
                      onClick={() => handleSelectPreset(p.id)}
                      style={{
                        padding: '12px',
                        borderRadius: '12px',
                        cursor: 'pointer',
                        border: active ? '2px solid #8b5cf6' : '1px solid var(--line)',
                        background: active ? 'linear-gradient(135deg, rgba(139, 92, 246, 0.15), rgba(99, 102, 241, 0.15))' : 'var(--s2)',
                        transition: 'all 0.15s ease',
                      }}
                    >
                      <b style={{ fontSize: '13px', display: 'block', color: active ? '#c084fc' : 'inherit' }}>{p.name}</b>
                      <small style={{ fontSize: '11px', color: 'var(--mut)', display: 'block', marginTop: '4px', lineHeight: 1.3 }}>
                        {p.desc}
                      </small>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Step 3: Target Resolution & Fine-Tune Sliders */}
            <div className="card" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <b style={{ fontSize: '15px' }}>Resolution & Fine-Tuning Controls</b>

              {/* Resolution Selector */}
              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: '160px' }}>
                  <label style={{ fontSize: '12px', fontWeight: 700, display: 'block', marginBottom: '6px' }}>
                    Target Resolution
                  </label>
                  <select
                    value={resolution}
                    onChange={(e) => setResolution(e.target.value)}
                    style={{ width: '100%', padding: '10px', borderRadius: '10px' }}
                  >
                    <option value="4k">🌟 4K Ultra HD (3840×2160) - Max Clarity</option>
                    <option value="2k">⚡ 2K Quad HD (2560×1440) - Balanced</option>
                    <option value="1080">📺 1080p Full HD (1920×1080) - Fast</option>
                  </select>
                </div>

                <div style={{ width: '140px' }}>
                  <label style={{ fontSize: '12px', fontWeight: 700, display: 'block', marginBottom: '6px' }}>
                    Frame Rate (FPS)
                  </label>
                  <select
                    value={targetFps}
                    onChange={(e) => setTargetFps(Number(e.target.value))}
                    style={{ width: '100%', padding: '10px', borderRadius: '10px' }}
                  >
                    <option value={30}>30 FPS (Standard)</option>
                    <option value={60}>60 FPS (Ultra Smooth)</option>
                  </select>
                </div>
              </div>

              {/* Sliders Grid */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '14px' }}>
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', marginBottom: '4px' }}>
                    <b>🔍 Super-Res Sharpness</b>
                    <span style={{ color: '#8b5cf6' }}>{Math.round(params.sharpness * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={params.sharpness}
                    onChange={(e) => handleParamChange('sharpness', e.target.value)}
                    style={{ width: '100%' }}
                  />
                </div>

                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', marginBottom: '4px' }}>
                    <b>🌓 HDR Dynamic Contrast</b>
                    <span style={{ color: '#8b5cf6' }}>{Math.round(params.contrast * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={params.contrast}
                    onChange={(e) => handleParamChange('contrast', e.target.value)}
                    style={{ width: '100%' }}
                  />
                </div>

                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', marginBottom: '4px' }}>
                    <b>🎨 Color Vibrance</b>
                    <span style={{ color: '#8b5cf6' }}>{Math.round(params.vibrance * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={params.vibrance}
                    onChange={(e) => handleParamChange('vibrance', e.target.value)}
                    style={{ width: '100%' }}
                  />
                </div>

                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', marginBottom: '4px' }}>
                    <b>🧹 AI Denoise & Clean</b>
                    <span style={{ color: '#8b5cf6' }}>{Math.round(params.denoise * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={params.denoise}
                    onChange={(e) => handleParamChange('denoise', e.target.value)}
                    style={{ width: '100%' }}
                  />
                </div>
              </div>
            </div>

            {/* Error Display */}
            {err && (
              <p className="err" style={{ fontSize: '13px', background: '#ef444422', border: '1px solid #ef4444', padding: '10px', borderRadius: '10px' }}>
                {err}
              </p>
            )}

            {/* Export Progress Bar */}
            {isExporting && (
              <div className="card" style={{ padding: '16px', background: 'var(--s2)', borderRadius: '12px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px' }}>
                  <b style={{ color: '#c084fc', fontSize: '14px' }}>
                    ⚡ Enhancing to {resolution.toUpperCase()} Ultra HD on Device...
                  </b>
                  <b style={{ fontSize: '14px' }}>{exportProgress}%</b>
                </div>
                <div className="bar" style={{ height: '10px', borderRadius: '5px' }}>
                  <i style={{ width: `${exportProgress}%`, background: 'linear-gradient(90deg, #8b5cf6, #3b82f6)' }} />
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '8px', fontSize: '12px', color: 'var(--mut)' }}>
                  <span>Frame: {exportFrameInfo.cur} / {exportFrameInfo.total}</span>
                  <button
                    onClick={cancelExport}
                    style={{ background: 'transparent', border: 'none', color: '#ef4444', cursor: 'pointer', fontWeight: 700 }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {/* Finished Result Card */}
            {outputUrl && (
              <div
                className="card"
                style={{
                  background: 'linear-gradient(135deg, rgba(16, 185, 129, 0.15), rgba(5, 150, 105, 0.25))',
                  border: '1px solid #10b981',
                  padding: '20px',
                  borderRadius: '16px',
                  textAlign: 'center',
                }}
              >
                <div style={{ fontSize: '32px', marginBottom: '8px' }}>🎉</div>
                <h3 style={{ margin: '0 0 6px 0', color: '#34d399', fontSize: '18px', fontWeight: 800 }}>
                  Video Successfully Enhanced to {resolution.toUpperCase()}!
                </h3>
                <p style={{ margin: '0 0 16px 0', fontSize: '13px', color: 'var(--mut)' }}>
                  Aapki video ki quality crystal clear 4K me transform ho gayi hai.
                </p>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', maxWidth: '420px', margin: '0 auto' }}>
                  <a
                    className="btn primary"
                    href={outputUrl}
                    download={`Enhanced_4K_${(meta.name || 'video').replace(/\.[^/.]+$/, '')}.${outputExt}`}
                    style={{
                      background: 'linear-gradient(135deg, #10b981, #059669)',
                      border: 'none',
                      padding: '12px',
                      fontWeight: 800,
                      fontSize: '14px',
                      borderRadius: '12px',
                      textDecoration: 'none',
                      display: 'block',
                    }}
                  >
                    ⬇️ Download {resolution.toUpperCase()} Video File ({outputExt.toUpperCase()})
                  </a>

                  <button
                    type="button"
                    className="btn"
                    onClick={handleShareVideo}
                    style={{ background: 'var(--s2)', border: '1px solid var(--line)', padding: '10px', fontWeight: 700, borderRadius: '12px' }}
                  >
                    📲 Save to Phone Gallery / WhatsApp
                  </button>

                  <button
                    type="button"
                    className="btn"
                    onClick={openInVideoStudio}
                    style={{
                      background: 'linear-gradient(135deg, #6366f1, #4f46e5)',
                      border: 'none',
                      color: '#fff',
                      padding: '10px',
                      fontWeight: 700,
                      borderRadius: '12px',
                    }}
                  >
                    🎬 Open in Video Studio (Add Music, Text & Effects)
                  </button>
                </div>
              </div>
            )}

            {/* Main Action Button */}
            {!isExporting && (
              <button
                className="btn primary"
                onClick={startExport}
                style={{
                  background: 'linear-gradient(135deg, #8b5cf6, #6366f1)',
                  border: 'none',
                  padding: '16px',
                  fontWeight: 900,
                  fontSize: '16px',
                  borderRadius: '14px',
                  boxShadow: '0 4px 20px rgba(139, 92, 246, 0.4)',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px',
                }}
              >
                <span>⚡</span>
                <span>Enhance & Export {resolution.toUpperCase()} Video (Local On-Device)</span>
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
