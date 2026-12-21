# Muisic pour Windows

Petite app Windows écrite en Rust avec [Tauri](https://tauri.app). Elle ouvre Muisic dans sa propre fenêtre, avec son icône dans la barre des tâches.

La compilation se fait automatiquement sur GitHub (workflow « App Windows ») à chaque modification de ce dossier. Le `.exe` et l'installateur sont publiés dans la release **windows-latest**.

Compiler soi-même (Rust + outils de compilation Visual Studio nécessaires) :

```bash
cd desktop
npm install
npx tauri build
```
