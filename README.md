# Mewzic

Ton site perso pour uploader tes sons et les écouter sur ton téléphone.

- Upload de fichiers audio (MP3, M4A, WAV, FLAC…) depuis le PC ou le téléphone
- Liste avec recherche, lecteur avec aléatoire et répétition
- Playlists (créer, renommer, réordonner, supprimer)
- Pochettes : récupérées automatiquement dans le fichier à l'upload, ou choisies à la main
- Titre et artiste lus dans les tags du fichier, modifiables
- Contrôles sur l'écran de verrouillage du téléphone
- Télécommande : piloter depuis le téléphone la musique qui joue sur le PC (bouton 🖥), via des relais MQTT publics, messages chiffrés de bout en bout
- Mix auto (mode DJ) : la fin d'un son se fond dans le début du suivant, rythmes calés ; chaque son est analysé une fois dans le navigateur (`lib/mix`, tests : `node --test tests/mix.test.ts`)
- Voix croisées (mix auto) : la voix de chaque son passe sur l'instru de l'autre. La séparation se fait dans le navigateur avec SCNet (licence MIT, 13 Mo, téléchargé une fois depuis Hugging Face, ou depuis `NEXT_PUBLIC_STEM_WEIGHTS`) ; sur téléphone, avec Spleeter (licence MIT, 2 × 20 Mo), plus léger mais moins propre ; tests : `node --test tests/mash.test.ts tests/light.test.ts`
- Protégé par un mot de passe
- Installable sur l'écran d'accueil (« Ajouter à l'écran d'accueil »)

Hébergement : Vercel (gratuit) + Vercel Blob pour les fichiers.
Offre gratuite : 1 Go de stockage et 10 Go de lecture par mois. Si tu dépasses, Vercel coupe le stockage pendant 30 jours mais ne te facture rien.

## Mise en ligne (environ 10 minutes)

1. Va sur https://vercel.com/signup et inscris-toi avec ton compte GitHub (offre « Hobby », gratuite).
2. Clique sur **Add New… → Project**, choisis le dépôt **muisic** et clique sur **Import**.
3. Avant de cliquer sur Deploy, ouvre **Environment Variables** et ajoute :
   - `APP_PASSWORD` = le mot de passe que tu veux pour ton site
4. Clique sur **Deploy**.
5. Dans le projet, va dans l'onglet **Storage → Create Database → Blob**, donne-lui un nom, choisis l'accès **Public**, et connecte-le au projet. Vercel ajoute tout seul la variable `BLOB_READ_WRITE_TOKEN`.
6. Onglet **Deployments** → les trois points du dernier déploiement → **Redeploy** (pour que le site prenne le stockage en compte).
7. Ouvre l'adresse du site (du type `muisic-xxx.vercel.app`) sur ton téléphone, entre ton mot de passe, puis « Ajouter à l'écran d'accueil ».

## En local (facultatif)

```bash
npm install
cp .env.example .env.local   # puis remplis les valeurs
npm run dev
```
