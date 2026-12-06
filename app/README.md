# Ecofinity-app (PWA)

Mobiele app voor medewerkers, bovenop dezelfde backend als de cockpit.

- **Stack:** Vite + React + TypeScript, geen UI-bibliotheek. QR via ingebouwde `BarcodeDetector`, anders `jsqr`.
- **Login:** `/api/auth/login` → token in `localStorage` (zelfde sleutel als de cockpit).
- **Foto's:** `src/core/photos.ts` — verkleinen (1600 px JPEG), wachtrij in IndexedDB, upload naar `/api/fotos/:soort/:id`.
- **Modules nu:** Werf (risicoanalyse LMRA, met handtekeningen en wachtrij zonder bereik), Herstellingen, Uitleningen, Bestellen (verbruiksmateriaal).
- **Hosting:** GitHub Pages onder `/app/` (workflow `.github/workflows/publish-pages.yml`).

## Een nieuwe functie (module) toevoegen

1. Maak `src/modules/<naam>/` met `api.ts`, de schermen en een `index.ts` die een `AppModule` exporteert
   (`id`, `label`, `icon`, `description`, `home`, `routes`, optioneel `roles` en `badge`).
2. Voeg de module toe aan `MODULES` in `src/modules/index.ts`.

Menu, tegel op het beginscherm en routes volgen vanzelf. Met `roles: ['admin', 'supervisor']`
zien enkel die rollen de module. Foto's bij een nieuw soort item: voeg het soort toe aan
`KINDS` in `backend/src/photos/photoService.js` en gebruik `<PhotoSection kind=… />`.

## Ontwikkelen

```
npm install
npm run dev      # http://localhost:5173
npm run build    # typecheck + productiebuild in dist/
```
