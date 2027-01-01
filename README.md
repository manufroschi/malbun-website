# Skifreizeit Malbun – Website, App-Backend & Orga

Website und Hintergrunddienste der Wintersport-Freizeit Malbun (Umwelt-Campus Birkenfeld).

| Ordner | Was | Wohin wird es eingespielt |
|---|---|---|
| `website/` | Die komplette Website (eine Datei `index.html` + Service Worker, Manifest, Icons) | Cloudflare → Workers & Pages → **malbun27** (ganzen Ordner hochladen) |
| `push-worker/worker.js` | Push-Nachrichten, Passwort-Reset, Login-Löschung, Backups alle 12 h | Cloudflare → Workers & Pages → **malbun-push** → „Edit code“ |
| `firebase/firestore.rules` | Zugriffsregeln der Datenbank | Firebase → Firestore Database → Regeln |
| `docs/` | Orga-Handbuch | – |

Die Android-App liegt in einem eigenen Repository: [manufroschi/MalbunApp](https://github.com/manufroschi/MalbunApp) (lädt die Website, baut die APK über GitHub Actions).

## Einstellungen, die nicht im Code stehen

- **Cloudflare malbun-push** → Settings:
  - Secret `FIREBASE_SERVICE_ACCOUNT` – Inhalt der Dienstkonto-JSON aus Firebase (niemals ins Repository!)
  - Text `SITE_URL` – Adresse der Website
  - KV-Binding `BACKUPS` → Namespace `malbun-backups`
  - Cron-Trigger `* * * * *`
- **index.html**: `RESET_URL` = Adresse des Workers, `VAPID_KEY` für Web-Push (optional)

## Stand

Letztes Update: 27.11.2026 – Website-Konfig, Aufgaben, Einkaufsliste, Notfallkontakt, eigene Packliste, Bier-Aufteilung in den Finanzen, Backups.
