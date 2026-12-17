/** 本地 Blue Marble 纹理 + Three.js 球体；2D 画布继续负责点位与交互。 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type * as THREE from 'three';
import { GLOBE_BASE_R } from '../lib/globe-map';

interface GlobePose {
  lon: number;
  lat: number;
  gz: number;
}

const DEG = Math.PI / 180;

export function useSatelliteGlobe(canvasRef: React.RefObject<HTMLCanvasElement | null>, enabled: boolean) {
  const renderRef = useRef<((pose: GlobePose, w: number, h: number) => void) | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!enabled || !canvasRef.current) return;
    let alive = true;
    let cleanup = () => {};
    void import('three').then((THREE_NS) => {
      if (!alive || !canvasRef.current) return;
      const canvas = canvasRef.current;
      let renderer: THREE.WebGLRenderer;
      try {
        renderer = new THREE_NS.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'high-performance' });
      } catch {
        return; // 无 WebGL 时 MemoryGlobe 保留 2D 彩色球作为降级
      }
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setClearColor(0x000000, 0);
      const scene = new THREE_NS.Scene();
      const camera = new THREE_NS.OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
      const ambient = new THREE_NS.AmbientLight(0xffffff, 1.15);
      const sun = new THREE_NS.DirectionalLight(0xffffff, 1.35);
      scene.add(ambient, sun);
      const geometry = new THREE_NS.SphereGeometry(1, 96, 64);
      const material = new THREE_NS.MeshPhongMaterial({ color: 0xffffff, shininess: 5, specular: 0x182b36 });
      const earth = new THREE_NS.Mesh(geometry, material);
      scene.add(earth);
      let lastW = 0;
      let lastH = 0;
      renderRef.current = (pose, w, h) => {
        if (!w || !h) return;
        if (w !== lastW || h !== lastH) {
          renderer.setSize(w, h, false);
          lastW = w;
          lastH = h;
        }
        const radiusPx = Math.min(w, h) * GLOBE_BASE_R * pose.gz;
        camera.left = -w / (2 * radiusPx);
        camera.right = w / (2 * radiusPx);
        camera.top = h / (2 * radiusPx);
        camera.bottom = -h / (2 * radiusPx);
        const lon = pose.lon * DEG;
        const lat = pose.lat * DEG;
        camera.position.set(Math.cos(lon) * Math.cos(lat) * 5, Math.sin(lat) * 5, -Math.sin(lon) * Math.cos(lat) * 5);
        camera.up.set(0, 1, 0);
        camera.lookAt(0, 0, 0);
        camera.updateProjectionMatrix();
        sun.position.copy(camera.position);
        renderer.render(scene, camera);
      };
      new THREE_NS.TextureLoader().load(
        '/textures/earth-blue-marble.jpg',
        (texture) => {
          if (!alive) {
            texture.dispose();
            return;
          }
          texture.colorSpace = THREE_NS.SRGBColorSpace;
          texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
          material.map = texture;
          material.needsUpdate = true;
          setReady(true);
        },
        undefined,
        () => setReady(false)
      );
      cleanup = () => {
        renderRef.current = null;
        material.map?.dispose();
        material.dispose();
        geometry.dispose();
        renderer.dispose();
      };
    }).catch(() => setReady(false));
    return () => {
      alive = false;
      cleanup();
    };
  }, [canvasRef, enabled]);

  const render = useCallback((pose: GlobePose, w: number, h: number) => renderRef.current?.(pose, w, h), []);
  return { ready, render };
}
