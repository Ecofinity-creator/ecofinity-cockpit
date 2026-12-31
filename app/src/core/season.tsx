import { useEffect, useState } from 'react';
import { todayIso } from './format';

/* Versiering volgens de tijd van het jaar: zelfde tekeningen en data als bij het logo in de cockpit
   (frontend/ecofinity-cockpit.html). backend/test/season.test.js bewaakt dat beide gelijk blijven. */
/** Paaszondag (Meeus/Jones/Butcher), als [maand, dag]. */
function easterOf(y: number): number[] {
  const a=y%19, b=Math.floor(y/100), c=y%100, d=Math.floor(b/4), e=b%4, f=Math.floor((b+8)/25), g=Math.floor((b-f+1)/3), h=(19*a+b-d-g+15)%30, i=Math.floor(c/4), k=c%4, l=(32+2*e+2*i-h-k)%7, m=Math.floor((a+11*h+22*l)/451), n=h+l-7*m+114;
  return [Math.floor(n/31), n%31+1];
}
const SEASON_SVG: Record<string, [string, string]> = {
  sint: ['Sinterklaas','<path d="M8 38V20Q10 8 20 1Q30 8 32 20V38Z" fill="#c62828"/><path d="M8 33h24v5H8z" fill="#e8b93a"/><path d="M18.4 9h3.2v7H27v3.2h-5.4V31h-3.2V19.2H13V16h5.4z" fill="#e8b93a"/>'],
  kerst: ['Prettige kerst','<g transform="rotate(-10 20 30)"><path d="M6 31Q8 10 24 6Q34 5 38 17Q31 13 29 17Q31 24 32 31Z" fill="#d32f2f"/><path d="M24 6Q18 14 19 31" fill="none" stroke="#b02525" stroke-width="1.2"/><rect x="3" y="29" width="32" height="8" rx="4" fill="#fff" stroke="#d9dcd4"/><circle cx="37.500" cy="19" r="4.500" fill="#fff" stroke="#d9dcd4"/></g>'],
  nieuwjaar: ['Gelukkig nieuwjaar','<g stroke-linecap="round" stroke-width="2.200" fill="none"><path stroke="#e08a3c" d="M14 14V5M14 14l6.500-6.500M14 14h9M14 14l6.500 6.500M14 14v9M14 14l-6.500 6.500M14 14H5M14 14L7.500 7.500"/><path stroke="#5a9a2a" d="M31 27v-6M31 27l4.500-4.500M31 27h6M31 27l4.500 4.500M31 27v6M31 27l-4.500 4.500M31 27h-6M31 27l-4.500-4.500"/></g><g fill="#e8b93a"><circle cx="29" cy="7" r="1.600"/><circle cx="8" cy="31" r="1.600"/><circle cx="19" cy="35" r="1.300"/></g>'],
  valentijn: ['Fijne Valentijn','<path d="M20 35C4 24 4 9 13 8q5 0 7 5q2-5 7-5c9 1 9 16-7 27z" fill="#d8334a"/><path d="M11 13q-2 3 0 7" stroke="#fff" stroke-width="2" stroke-linecap="round" fill="none" opacity=".7"/>'],
  pasen: ['Vrolijk Pasen','<g transform="rotate(-12 14 24)"><ellipse cx="14" cy="24" rx="9" ry="12" fill="#f2b134"/><path d="M5.300 21l3.500 3 3.500-3 3.500 3 3.500-3 3.300 2.600" fill="none" stroke="#fff" stroke-width="2"/></g><g transform="rotate(12 28 27)"><ellipse cx="28" cy="27" rx="8" ry="10.500" fill="#6fb03a"/><g fill="#fff"><circle cx="25" cy="23" r="1.600"/><circle cx="31" cy="25" r="1.600"/><circle cx="26.500" cy="30" r="1.600"/><circle cx="31" cy="32" r="1.400"/></g></g>'],
  zomer: ['Fijne zomer','<g stroke="#f0a020" stroke-width="2.600" stroke-linecap="round"><path d="M20 2v4M20 34v4M2 20h4M34 20h4M7.300 7.300l2.800 2.800M29.900 29.900l2.800 2.800M7.300 32.700l2.800-2.800M29.900 10.100l2.800-2.800"/></g><circle cx="20" cy="20" r="11" fill="#f7c02e"/><path d="M10.500 16.500h19l-1 4.500q-3.500 3-7-1h-3q-3.500 4-7 1z" fill="#2b3524"/><path d="M15 25.500q5 4 10 0" fill="none" stroke="#2b3524" stroke-width="1.600" stroke-linecap="round"/>'],
  halloween: ['Halloween','<path d="M19 11q-1-6 4-8l2 2q-3 2-2 6z" fill="#5a7a2a"/><ellipse cx="12" cy="24" rx="8" ry="11" fill="#e07b1f"/><ellipse cx="28" cy="24" rx="8" ry="11" fill="#e07b1f"/><ellipse cx="20" cy="24" rx="9" ry="12.500" fill="#f08c2b"/><path d="M11 22l3.500-5 3.500 5zM22 22l3.500-5 3.500 5zM10 27l4 2 2.500-2 3.500 2 3.500-2 2.500 2 4-2q-3 8-10 8t-10-8z" fill="#3a2410"/>'],
};
/** Welke versiering hoort bij deze dag (jjjj-mm-dd)? null = geen. */
export function seasonFor(iso: string): string | null {
  const [y,m,d] = iso.split('-').map(Number), md = m*100+d;
  if(md>=1231 || md<=106) return 'nieuwjaar';
  if(md>=1207) return 'kerst';
  if(md>=1125) return 'sint';
  if(md>=212 && md<=214) return 'valentijn';
  if(md>=1025 && md<=1101) return 'halloween';
  if(m===7 || m===8) return 'zomer';
  const [em,ed] = easterOf(y), days = Math.round((Date.UTC(y,m-1,d) - Date.UTC(y,em-1,ed))/864e5);
  return days>=-7 && days<=1 ? 'pasen' : null;
}

/** Tekeningetje van het moment (kerstmuts, vuurwerk, zon …); buiten die periodes niets. */
export function Season({ size = 36, className }: { size?: number; className?: string }) {
  const [k, setK] = useState(() => seasonFor(todayIso()));
  useEffect(() => { // app die dagen openstaat: volgt mee
    const check = () => setK(seasonFor(todayIso()));
    const t = setInterval(check, 3600e3);
    document.addEventListener('visibilitychange', check);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', check); };
  }, []);
  if (!k) return null;
  const [label, svg] = SEASON_SVG[k];
  return <svg className={`season ${className || ''}`} width={size} height={size} viewBox="0 0 40 40" role="img" aria-label={label} dangerouslySetInnerHTML={{ __html: `<title>${label}</title>${svg}` }} />;
}
