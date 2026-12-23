import Dialog from '/kempo-ui/components/Dialog.js';

/*
  Scan a game's code with the device's camera, in a dialog:

    import { scanCode } from '/game/components/ScanCode.js';

    const text = await scanCode();     // what the QR code (or barcode) said, or null if cancelled

  A QR code from a join page is a link, so `codeFrom(text)` takes the game code out of it, and gives the text back
  unchanged when it is not a link (a code someone read out loud, typed into a box).

  Uses the browser's own BarcodeDetector where it exists (Chrome on Android), which needs nothing of ours. Everywhere
  else (iPhone, Firefox, most desktops) it falls back to ZXing, bundled in /game/vendor/ so nothing is loaded from a CDN.

  Cameras are only available to pages served over HTTPS (or from localhost), so on a plain-http address this says why.
*/

const CONSTRAINTS = { video: { facingMode: { ideal: 'environment' } }, audio: false };
const POLL_MS = 120;

export const cameraProblem = () => {
  if(!window.isSecureContext) return 'The camera only works on secure (https) pages. Open this site over https, or from localhost.';
  if(!navigator.mediaDevices?.getUserMedia) return 'This browser cannot access a camera.';
  return null;
};

export const explainCameraError = (error) => {
  if(error?.name === 'NotAllowedError') return 'Camera access was blocked. Allow the camera for this site in the browser settings, then try again.';
  if(error?.name === 'NotFoundError') return 'No camera was found on this device.';
  if(error?.name === 'NotReadableError') return 'The camera is in use by another app.';
  return error?.message ? `Could not start the camera: ${error.message}` : 'Could not start the camera.';
};

/* The game code inside a join link (`...?code=K7MQ4D`), or the text itself when it is not one. */
export const codeFrom = (text) => {
  const value = String(text || '').trim();
  try {
    const url = new URL(value);
    const code = url.searchParams.get('code');
    if(code) return code;
  } catch { /* not a link: the text is the code */ }
  return value;
};

const nativeDetector = async () => {
  if(!('BarcodeDetector' in window)) return null;
  try {
    const supported = await window.BarcodeDetector.getSupportedFormats();
    return supported.includes('qr_code') ? new window.BarcodeDetector({ formats: ['qr_code'] }) : null;
  } catch {
    return null;
  }
};

/* Starts the camera in `video`, calls onText(text) with the first code it sees, and returns a function that stops it. */
const startCamera = async (video, onText) => {
  const detector = await nativeDetector();
  let stopped = false;
  let stopCamera = () => {};

  if(detector){
    const stream = await navigator.mediaDevices.getUserMedia(CONSTRAINTS);
    stopCamera = () => stream.getTracks().forEach(track => track.stop());
    video.srcObject = stream;
    await video.play();
    const look = async () => {
      if(stopped) return;
      try {
        const [found] = await detector.detect(video);
        if(found?.rawValue) return onText(found.rawValue);
      } catch { /* a frame that cannot be read is just a frame without a code */ }
      setTimeout(look, POLL_MS);
    };
    look();
  } else {
    const { BrowserMultiFormatReader } = await import('/game/vendor/zxing-browser.js');
    const controls = await new BrowserMultiFormatReader().decodeFromConstraints(CONSTRAINTS, video, result => {
      if(result) onText(result.getText());
    });
    stopCamera = () => controls.stop();
  }

  return () => { stopped = true; stopCamera(); };
};

export const scanCode = ({ title = 'Scan a game code' } = {}) => new Promise(resolve => {
  let finished = false;
  let stopCamera = null;

  const $video = document.createElement('video');
  $video.setAttribute('playsinline', '');
  $video.muted = true;
  $video.autoplay = true;
  $video.style.cssText = 'width: 100%; max-height: 55vh; background: #000; border-radius: var(--radius);';

  const $status = document.createElement('p');
  $status.className = 'tc-muted mt';
  $status.textContent = 'Starting the camera…';

  const $content = document.createElement('div');
  $content.className = 'p';
  $content.append($video, $status);

  const finish = (value) => {
    if(finished) return;
    finished = true;
    stopCamera?.();
    if(value) navigator.vibrate?.(60);
    $dialog.close();
    resolve(value);
  };

  // closeExisting: false, because this opens from inside the join box, which may itself be in a dialog
  const $dialog = Dialog.create($content, {
    title,
    cancelText: 'Cancel',
    closeExisting: false,
    closeCallback: () => finish(null),
  });

  const problem = cameraProblem();
  if(problem){
    $status.textContent = problem;
    $video.style.display = 'none';
    return;
  }

  startCamera($video, text => finish(text))
    .then(stop => {
      if(finished){
        stop();   // closed before the camera finished starting
        return;
      }
      stopCamera = stop;
      $status.textContent = 'Point the camera at the QR code';
    })
    .catch(error => {
      if(finished) return;
      $status.textContent = explainCameraError(error);
      $video.style.display = 'none';
    });
});
