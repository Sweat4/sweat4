# SWEAT4 Website – Überarbeitung (Stand 15.12.2026)

Basis: Repository Sweat4/sweat4.github.io (Commit 1d2f5f4). Nichts wurde gepusht.

## Geänderte / neue Dateien
- index.html – komplett neu strukturiert und gestaltet (alle Inhalte übernommen)
- bestform.html, geschenk.html – nur Google-Fonts-Einbindung durch lokale Schrift ersetzt (passt zur Datenschutzerklärung „keine Schriften von Drittanbietern“)
- fonts/montserrat-var.woff + fonts/OFL.txt – Montserrat lokal (Open Font License)
- media/hero-1280.mp4, media/hero-854.mp4, media/hero-poster.jpg – Video 1 (Laufband), H.264, ohne Ton
- media/praxis-1280.mp4, media/praxis-854.mp4, media/praxis-poster.jpg – Video 2 (Training mit Kunden), H.264, ohne Ton
- Unverändert: alle Bilder, Icons, sw.js, README.md

## Aufbau der Startseite
1. Hero: „Personal Training in Frankfurt.“ + „Training mit System. Ergebnisse mit Plan.“ + 30 Jahre / 12.000 Stunden, Preis-Chip 140 € / 60 Minuten, Button „Personal Training anfragen“, Video 1
2. Personal Training + Preise (#preise): Einzeltraining 140 € zuerst, dann Entry / Build / Control, Bedingungen
3. App (#app, #bestform): „Dein Personal Trainer. In deiner Tasche.“, inklusive in PT-Paketen, Bestform 12 / Phase 2, Einrichtungsanleitung für Kunden
4. So arbeite ich (#ablauf)
5. Praxis-Video (#praxis): Video 2, lädt erst beim Scrollen
6. Das Sweat4-System (#system): beide Systeme, Tabelle, App-Beispiel
7. Über mich (#ueber-mich)
8. Weitere Angebote (#weitere): Bestform 12, Geschenkkarte
9. Kontakt (#kontakt): „Bereit, dein Training auf das nächste Level zu bringen?“ + „Jetzt Kontakt aufnehmen“
Impressum und Datenschutz: Text unverändert.

## Technik
- Mobile: Menü-Button, Kontakt-Leiste unten (Preise / Training anfragen)
- Videos stumm, inline, kein Ton; bei „Bewegung reduzieren“ kein Autoplay, Standbild
- Video 2 und Bilder unterhalb des sichtbaren Bereichs laden erst bei Bedarf
- Keine Cookies, kein Tracking, keine externen Schriften/Skripte
- Alte Sprungmarken bleiben gültig (#system, #training, #bestform, #ueber-mich, #kontakt, #impressum, #datenschutz)
