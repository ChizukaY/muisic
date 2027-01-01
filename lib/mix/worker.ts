import { analyze } from "./analyze.ts";

// Calcul hors de la page pour que le lecteur reste fluide
self.onmessage = (e: MessageEvent<{ id: number; mid: Float32Array; side: Float32Array }>) => {
  const { id, mid, side } = e.data;
  try {
    self.postMessage({ id, info: analyze(mid, side) });
  } catch (error) {
    self.postMessage({ id, error: String(error) });
  }
};
