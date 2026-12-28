/** Facturatieoverzicht als .xlsx, in de opmaak van de Excel die Isabel gebruikte (blauw = concept, oranje = nog te factureren). */
const FILL = { blauw: 'FF00B0F0', oranje: 'FFFFC000' };
const thin = { style: 'thin', color: { argb: 'FFD9D9D9' } }; const thick = { style: 'medium', color: { argb: 'FF000000' } };
const toDate = (d) => (d ? new Date(`${d}T00:00:00Z`) : null);

async function buildExcel(customers) {
  const ExcelJS = require('exceljs'); // enkel laden als er geëxporteerd wordt
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Facturatie', { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = [['Klant', 30], ['Offerte', 14], ['Besteld', 12], ['Omschrijving', 44], ['Offertebedrag', 14], ['Schijf', 26], ['Excl. btw', 13], ['Btw', 11], ['Incl. btw', 13], ['Factuur', 12], ['Datum', 12]].map(([header, width]) => ({ header, width }));
  ws.getRow(1).font = { bold: true };
  for (const c of customers) {
    const start = ws.rowCount + 1; const notes = String(c.note || '').split('\n').filter(Boolean);
    c.items.forEach((w, n) => {
      const lines = w.lines.length ? w.lines : [{}];
      lines.forEach((l, i) => {
        const r = ws.addRow([n === 0 && i === 0 ? c.customer : null, i === 0 ? w.offer : null, i === 0 ? toDate(w.ok) : null, i === 0 ? w.title : null, i === 0 ? w.amount : null, l.label || null, l.excl, l.vat, l.incl, l.number, toDate(l.date)]);
        if (l.color) r.getCell(7).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL[l.color] } };
        if (l.number) r.getCell(10).font = { bold: true };
      });
      if (w.note) ws.addRow([null, null, null, w.note]).getCell(4).font = { bold: true };
      if (n < c.items.length - 1) ws.addRow([]);
    });
    while (ws.rowCount - start < notes.length) ws.addRow([]);
    notes.forEach((t, i) => { const x = ws.getCell(start + 1 + i, 1); x.value = t; x.font = { color: { argb: 'FFFF0000' } }; });
    for (let y = start; y <= ws.rowCount; y += 1) for (let x = 1; x <= 11; x += 1) ws.getCell(y, x).border = { top: y === start ? thick : thin, bottom: thin, left: x === 1 ? thick : thin, right: x === 11 ? thick : thin };
  }
  for (const x of [5, 7, 8, 9]) ws.getColumn(x).numFmt = '#,##0.00'; for (const x of [3, 11]) ws.getColumn(x).numFmt = 'dd/mm/yyyy';
  return Buffer.from(await wb.xlsx.writeBuffer());
}
module.exports = { buildExcel };
