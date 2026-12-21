# Muisic

Ton Spotify perso : une bibliothèque de sons commune, et un compte pour chacun de tes proches.

- Upload de fichiers audio (MP3, M4A, WAV, FLAC…) depuis le PC ou le téléphone
- Une bibliothèque commune : tout le monde écoute les mêmes sons
- Un compte par personne, avec ses propres playlists et ses sons aimés
- Toi (admin) : tu crées les comptes et tu peux changer leurs mots de passe (bouton 👥)
- Chacun peut modifier ou supprimer les sons qu'il a ajoutés ; l'admin peut tout modifier
- Pochettes : lues dans le fichier, choisies à la main ou cherchées en ligne
- Mode slowed / spedup, contrôles sur l'écran de verrouillage du téléphone
- Installable sur l'écran d'accueil (« Ajouter à l'écran d'accueil »)

Hébergement : sur ton PC, avec Docker.

| Élément | Rôle |
|---|---|
| `app` | Le site Muisic (Next.js) |
| `db` | La base PostgreSQL : comptes, titres, playlists, favoris |
| `data/media/` | Les fichiers audio et les pochettes (dossier normal sur ton PC) |
| `caddy` | L'accès au site, avec HTTPS automatique |
| `backup` | Une copie de la base chaque jour dans `backups/` (une semaine gardée) |

Muisic ne marche que quand ton PC est allumé.

## 1. Installation sur ton PC Windows (environ 15 minutes)

1. Installe **Docker Desktop** : https://www.docker.com/products/docker-desktop/ (garde l'option WSL 2), puis redémarre le PC.
   Dans Docker Desktop → Settings → General, coche **Start Docker Desktop when you sign in**.
2. Télécharge le code : sur GitHub, bouton **Code → Download ZIP**, puis décompresse-le, par exemple dans `Documents\muisic-serveur`.
3. Dans ce dossier, copie `.env.example` et renomme la copie en `.env`. Ouvre-le avec le Bloc-notes et change :
   - `ADMIN_USERNAME` et `ADMIN_PASSWORD` : ton identifiant et ton mot de passe
   - `DB_PASSWORD` : une longue suite de caractères au hasard (tu n'en auras jamais besoin)
4. Ouvre un terminal dans ce dossier (clic droit → **Ouvrir dans le Terminal**) et tape :
   ```
   docker compose up -d --build
   ```
5. Ouvre http://localhost dans ton navigateur et connecte-toi.

## 2. Récupérer ta musique depuis Vercel (une seule fois)

1. Sur vercel.com → projet **muisic** → **Storage** → ton Blob store → onglet **.env.local** : copie la valeur de `BLOB_READ_WRITE_TOKEN`.
2. Ajoute-la dans ton `.env` : `BLOB_READ_WRITE_TOKEN=...`
3. Dans le terminal :
   ```
   docker compose --profile import run --rm import
   ```
   Tes sons, pochettes, playlists et favoris arrivent sur ton compte admin. Tu peux relancer la commande sans risque si elle s'arrête.
4. Retire ensuite la ligne `BLOB_READ_WRITE_TOKEN` du `.env`.

## 3. Accès depuis l'extérieur (téléphone en 4G, proches)

1. Crée une adresse gratuite sur https://www.duckdns.org (connexion avec Google ou GitHub), par exemple `muisic-mehdi.duckdns.org`. Note ton **token**.
2. Dans ton `.env` :
   ```
   SITE_ADDRESS=muisic-mehdi.duckdns.org
   COOKIE_SECURE=true
   COMPOSE_PROFILES=duckdns
   DUCKDNS_DOMAIN=muisic-mehdi
   DUCKDNS_TOKEN=ton-token
   ```
3. Sur l'interface de ta box, redirige les ports **80** et **443** (TCP) vers l'adresse IP locale de ton PC (affichée par `ipconfig`, du type `192.168.1.x`). Donne à ton PC une IP fixe dans la box (bail DHCP statique).
4. Relance : `docker compose up -d`. Caddy obtient le certificat HTTPS tout seul en une minute.
5. Ouvre `https://muisic-mehdi.duckdns.org` sur ton téléphone, puis « Ajouter à l'écran d'accueil ».

Pour 10 personnes en même temps, il faut environ 3 Mb/s de débit montant en MP3 (10 Mb/s en FLAC) : la fibre suffit largement.

## Ajouter un proche

Bouton **👥** en haut de l'app → « Ajouter un compte ». Donne-lui l'identifiant et le mot de passe ; il pourra changer son mot de passe avec **👤**.

## Sauvegardes

- La base est copiée chaque jour dans `backups/`.
- Les sons sont dans `data/media/`. Copie de temps en temps ces deux dossiers sur un disque externe ou un cloud.

Restaurer une sauvegarde de la base :
```
docker compose exec -T db sh -c "gunzip | psql -U muisic muisic" < backups/muisic-AAAA-MM-JJ.sql.gz
```

## Mettre à jour Muisic

Télécharge la nouvelle version du code dans le même dossier (garde `.env`, `data/` et `backups/`), puis :
```
docker compose up -d --build
```

## Développement (facultatif)

```bash
npm install
# Il faut un PostgreSQL accessible en local (DATABASE_URL)
# .env.local : DATABASE_URL, ADMIN_USERNAME, ADMIN_PASSWORD, MEDIA_DIR=./media
npm run dev
```
