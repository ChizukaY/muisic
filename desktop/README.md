# Mewzic pour Windows

Petite app Windows écrite en Rust avec [Tauri](https://tauri.app). Elle ouvre Mewzic dans sa propre fenêtre, avec son icône dans la barre des tâches.

La compilation se fait automatiquement sur GitHub (workflow « App Windows ») à chaque modification de ce dossier. Le `.exe` et l'installateur sont publiés dans la release **windows-latest**.

Publier une nouvelle version : augmenter `version` dans `src-tauri/Cargo.toml` et `src-tauri/tauri.conf.json`, lancer `./publish.sh`, puis pousser sur `main`. Le site sert alors `/desktop/version.json` et les apps installées se mettent à jour au lancement.

Compiler soi-même (Rust + outils de compilation Visual Studio nécessaires) :

```bash
cd desktop
npm install
npx tauri build
```
