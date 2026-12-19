import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';

interface DetectorLike { detect: (src: CanvasImageSource) => Promise<{ rawValue: string }[]> }
declare global { interface Window { BarcodeDetector?: new (o: { formats: string[] }) => DetectorLike } }

/** Camera-scanner voor QR-codes (en Code 128-barcodes waar de ingebouwde BarcodeDetector bestaat, Android). Anders jsQR (iPhone, enkel QR). */
export function QrScanner({ onResult }: { onResult: (text: string) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  const done = useRef(false);
  useEffect(() => {
    let stream: MediaStream | null = null; let raf = 0; let stopped = false;
    const canvas = document.createElement('canvas'); const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const detector = window.BarcodeDetector ? new window.BarcodeDetector({ formats: ['qr_code', 'code_128'] }) : null;
    const tick = async () => {
      if (stopped || done.current) return;
      const v = video.current;
      if (v && v.readyState >= 2 && v.videoWidth) {
        try {
          let text: string | null = null;
          if (detector) { const r = await detector.detect(v); text = r[0]?.rawValue || null; }
          else if (ctx) {
            const scale = Math.min(1, 640 / v.videoWidth);
            canvas.width = Math.round(v.videoWidth * scale); canvas.height = Math.round(v.videoHeight * scale);
            ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            text = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data || null;
          }
          if (text && !done.current) { done.current = true; if (navigator.vibrate) navigator.vibrate(80); onResult(text.trim()); return; }
        } catch { /* volgend beeld */ }
      }
      raf = requestAnimationFrame(() => void tick());
    };
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
        if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
        if (video.current) { video.current.srcObject = stream; await video.current.play().catch(() => {}); }
        void tick();
      } catch (e) {
        setError((e as Error).name === 'NotAllowedError' ? 'Geen toegang tot de camera. Sta de camera toe in de instellingen van je browser.' : 'Camera kon niet gestart worden.');
      }
    })();
    return () => { stopped = true; cancelAnimationFrame(raf); stream?.getTracks().forEach((t) => t.stop()); };
  }, [onResult]);
  return (
    <div className="scanner">
      {error ? <div className="errorbox">{error}</div> : <><video ref={video} playsInline muted /><div className="scanner-frame" /></>}
    </div>
  );
}
