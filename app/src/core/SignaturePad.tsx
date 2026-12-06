import { useEffect, useRef, useState } from 'react';

/** Handtekening met de vinger. onChange geeft een PNG-data-URL (of null als leeg). */
export function SignaturePad({ value, onChange }: { value: string | null; onChange: (png: string | null) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const [empty, setEmpty] = useState(!value);
  useEffect(() => {
    const c = ref.current; if (!c) return;
    const ratio = window.devicePixelRatio || 1;
    const w = c.clientWidth; const h = c.clientHeight;
    c.width = w * ratio; c.height = h * ratio;
    const ctx = c.getContext('2d'); if (!ctx) return;
    ctx.scale(ratio, ratio); ctx.lineWidth = 2.2; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#1a1a1a';
    if (value) { const img = new Image(); img.onload = () => ctx.drawImage(img, 0, 0, w, h); img.src = value; }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const pos = (e: React.PointerEvent) => { const r = ref.current!.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const down = (e: React.PointerEvent) => { const ctx = ref.current!.getContext('2d')!; const p = pos(e); drawing.current = true; ref.current!.setPointerCapture(e.pointerId); ctx.beginPath(); ctx.moveTo(p.x, p.y); };
  const move = (e: React.PointerEvent) => { if (!drawing.current) return; const ctx = ref.current!.getContext('2d')!; const p = pos(e); ctx.lineTo(p.x, p.y); ctx.stroke(); setEmpty(false); };
  const up = () => {
    if (!drawing.current) return; drawing.current = false;
    onChange(exportSmall(ref.current!));
  };
  const clear = () => { const c = ref.current!; c.getContext('2d')!.clearRect(0, 0, c.width, c.height); setEmpty(true); onChange(null); };
  return (
    <div className="sigpad">
      <canvas ref={ref} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} />
      <div className="sigpad-bar"><span className="muted small">{empty ? 'Teken hier met je vinger' : 'Getekend'}</span><button type="button" className="linkbtn" onClick={clear}>wissen</button></div>
    </div>
  );
}
/** Wit vlak + handtekening, verkleind (kleiner verzenden, leesbaar in de PDF). */
function exportSmall(c: HTMLCanvasElement): string {
  const w = 600; const h = Math.round((c.height / c.width) * w);
  const o = document.createElement('canvas'); o.width = w; o.height = h;
  const ctx = o.getContext('2d')!; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); ctx.drawImage(c, 0, 0, w, h);
  return o.toDataURL('image/png');
}
