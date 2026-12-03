// Inicio diferido de WebGL.
//
// La primera vez que la página usa WebGL, WebView2 inicializa la GPU, lo que a
// veces tarda de 0,7 a 1,5 s; mientras tanto se congela también la comunicación
// con Rust (invoke, la salida de las shells). Medido con startup.log, si ocurre
// durante el arranque retrasa el primer prompt todo ese tiempo.
//
// Por eso las terminales empiezan con el renderer DOM y la GPU se despierta
// cuando ya se ve el primer prompt, en un Worker para que la ventana siga
// respondiendo. Después cada terminal pasa a WebGL sin bloquear.

const WORKER = `
  let ok = false;
  try {
    const gl = new OffscreenCanvas(1, 1).getContext("webgl2");
    ok = !!gl && !gl.isContextLost();
  } catch {}
  postMessage(ok);
`;

let ready = null;

/** Despierta la GPU (solo la primera vez); se resuelve cuando responde o tras 4 s. */
export function warmGpu() {
  ready ??= new Promise((resolve) => {
    let worker;
    const done = (ok) => {
      resolve(ok);
      setTimeout(() => worker?.terminate(), 2000); // su contexto solo servía para despertar la GPU
    };
    try {
      worker = new Worker(URL.createObjectURL(new Blob([WORKER], { type: "text/javascript" })));
      worker.onmessage = (e) => done(e.data);
      worker.onerror = () => done(false);
    } catch {
      done(false);
      return;
    }
    setTimeout(() => done(false), 4000);
  });
  return ready;
}
