import { Field, Input, TextArea } from '../../core/ui';

export interface NextTimeValue { text: string; material: string }
export const emptyNext: NextTimeValue = { text: '', material: '' };

/** "Volgende keer niet vergeten": komt bij de open punten van de klant. */
export function NextTimeFields({ value, onChange }: { value: NextTimeValue; onChange: (v: NextTimeValue) => void }) {
  return (
    <div className="nexttime">
      <div className="section-title">📌 Volgende keer niet vergeten</div>
      <Field label="Wat moet er nog gebeuren?"><TextArea rows={2} value={value.text} onChange={(e) => onChange({ ...value, text: e.target.value })} placeholder="bv. Afwerkplaat plaatsen, filter nakijken" /></Field>
      <Field label="Mee te nemen materiaal"><Input value={value.material} onChange={(e) => onChange({ ...value, material: e.target.value })} placeholder="bv. ladder 6 m, afwerkplaat 1 m" /></Field>
      <div className="muted small">Niet verplicht. Komt bij de open punten van deze klant en bij het volgende bezoek. Staat niet op de pdf.</div>
    </div>
  );
}
