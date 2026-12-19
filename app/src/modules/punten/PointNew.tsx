import { useRef, useState } from 'react';
import { Button, ErrorBox, Field, Input, Notice, Page, TextArea } from '../../core/ui';
import { navigate } from '../../core/router';
import { PhotoPicker } from '../../core/PhotoSection';
import { enqueuePhoto } from '../../core/photos';
import { sendOrQueue } from '../../core/outbox';
import { ProjectStep } from '../werf/LmraNew';
import type { LmraProject } from '../werf/api';
import { customerPath } from './api';

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`);

/** Nieuw punt: project kiezen (of meegegeven via ?project=…&klant=…), tekst, materiaal, foto's. */
export function PointNew() {
  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  const preset = params.get('project');
  const [project, setProject] = useState<{ projectId: string; customer: string; title: string } | null>(preset ? { projectId: preset, customer: params.get('klant') || '', title: params.get('titel') || '' } : null);
  const [text, setText] = useState('');
  const [material, setMaterial] = useState('');
  const [photos, setPhotos] = useState<Blob[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState(false);
  const clientId = useRef(uid());

  const submit = async () => {
    if (!project) return;
    if (!text.trim()) { setError('Beschrijf wat er nog moet gebeuren.'); return; }
    setBusy(true); setError(null);
    try {
      const r = await sendOrQueue<{ id: number; customerKey?: string }>(clientId.current, '/api/werk/punten',
        { clientId: clientId.current, projectId: project.projectId, text, material: material.trim() || null, source: 'app' }, `Punt ${project.customer}`);
      if (!r) { setQueued(true); setBusy(false); return; }
      for (const b of photos) await enqueuePhoto('punt', r.id, `Punt ${project.customer}`, b); // eslint-disable-line no-await-in-loop
      navigate(r.customerKey ? customerPath(r.customerKey) : '/punten', true);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  };

  if (queued) {
    return (
      <Page title="Nieuw punt" backTo="/punten">
        <Notice tone="warn">Geen verbinding: het punt staat op je gsm en wordt verstuurd zodra er bereik is.{photos.length ? ' Voeg de foto\'s nadien opnieuw toe bij het punt.' : ''}</Notice>
        <Button onClick={() => navigate('/punten', true)}>Terug naar de lijst</Button>
      </Page>
    );
  }
  return (
    <Page title="Nieuw punt" sub={project ? project.customer : 'Kies de klant/het project'} backTo="/punten">
      {!project ? <ProjectStep onPick={(p: LmraProject) => setProject({ projectId: p.projectId || "", customer: p.customer, title: p.title })} /> : (
        <>
          <div className="card"><b>{project.customer}</b>{project.title ? <div className="muted small">{project.title}</div> : null}
            {!preset ? <button className="linkbtn" onClick={() => setProject(null)}>ander project</button> : null}</div>
          <Field label="Wat moet er nog gebeuren?" hint="Tekst uit de werkbon mag je hier plakken.">
            <TextArea rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder="bv. Afwerkplaat buitenunit monteren" />
          </Field>
          <Field label="Mee te nemen materiaal (optioneel)">
            <Input value={material} onChange={(e) => setMaterial(e.target.value)} placeholder="bv. afwerkplaat 1 m, 4 schroeven" />
          </Field>
          <PhotoPicker onPick={(b) => setPhotos((x) => [...x, ...b])} />
          {photos.length ? <div className="muted small" style={{ marginTop: 4 }}>{photos.length} foto{photos.length === 1 ? '' : "'s"} klaar om mee te sturen</div> : null}
          <ErrorBox error={error} />
          <div style={{ marginTop: 14 }}><Button onClick={() => void submit()} busy={busy}>Punt bewaren</Button></div>
        </>
      )}
    </Page>
  );
}
