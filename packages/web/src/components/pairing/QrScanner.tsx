import { useEffect, useRef, useState } from 'react';
import styles from './QrScanner.module.css';

interface Props {
  /** Called with each decoded QR text; return true to stop scanning. */
  onResult(text: string): boolean;
  onCancel(): void;
}

type ScanError = 'insecure' | 'denied' | 'no-camera' | 'failed';

const ERROR_TEXT: Record<ScanError, string> = {
  insecure: 'The camera only works over HTTPS. Open Relay from your https://…ts.net address.',
  denied: 'Camera access was blocked. Allow it in Settings → Safari → Camera (or this app), then try again.',
  'no-camera': 'No camera found on this device.',
  failed: "Couldn't start the camera.",
};

const SCAN_INTERVAL_MS = 120;

/**
 * Full-screen camera view that decodes QR codes in the browser. Works in iOS
 * home-screen apps (camera access needs HTTPS, which Tailscale Serve provides).
 * The decoder is loaded only when scanning starts, to keep the app small.
 */
export function QrScanner({ onResult, onCancel }: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<ScanError>();
  const [hint, setHint] = useState<string>();
  const onResultRef = useRef(onResult);
  onResultRef.current = onResult;

  useEffect(() => {
    let stream: MediaStream | undefined;
    let timer: number | undefined;
    let stopped = false;

    const start = async () => {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        setError(window.isSecureContext ? 'no-camera' : 'insecure');
        return;
      }
      try {
        const [{ default: jsQR }, media] = await Promise.all([
          import('jsqr'),
          navigator.mediaDevices.getUserMedia({
            // Ask for a sharp feed: terminal QR codes are small and low-contrast on camera.
            video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
            audio: false,
          }),
        ]);
        stream = media;
        if (stopped || !video.current) return;
        video.current.srcObject = stream;
        await video.current.play();

        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d', { willReadFrequently: true });
        let pass = 0;
        const tick = () => {
          if (stopped) return;
          const el = video.current;
          if (el && context && el.readyState >= el.HAVE_ENOUGH_DATA && el.videoWidth > 0) {
            // Alternate between the centre square (where the guide box is) at close to full
            // resolution, and the whole frame scaled down. The first catches small codes,
            // the second catches codes held off-centre.
            const { videoWidth: vw, videoHeight: vh } = el;
            const centre = pass++ % 2 === 0;
            const side = Math.min(vw, vh) * 0.8;
            const [sx, sy, sw, sh] = centre ? [(vw - side) / 2, (vh - side) / 2, side, side] : [0, 0, vw, vh];
            const scale = Math.min(1, (centre ? 900 : 720) / Math.max(sw, sh));
            canvas.width = Math.round(sw * scale);
            canvas.height = Math.round(sh * scale);
            context.drawImage(el, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
            const frame = context.getImageData(0, 0, canvas.width, canvas.height);
            // Terminal QR codes are light-on-dark in some themes, so try both polarities.
            const code = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'attemptBoth' });
            if (code?.data) {
              if (onResultRef.current(code.data)) return;
              setHint("That QR code isn't a Relay pairing code.");
            }
          }
          timer = window.setTimeout(tick, SCAN_INTERVAL_MS);
        };
        tick();
      } catch (err) {
        const name = err instanceof DOMException ? err.name : '';
        setError(name === 'NotAllowedError' ? 'denied' : name === 'NotFoundError' ? 'no-camera' : 'failed');
      }
    };

    void start();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  return (
    <div className={styles.overlay} role="dialog" aria-modal="true" aria-label="Scan pairing QR code">
      {error ? (
        <div className={styles.message}>
          <p>{ERROR_TEXT[error]}</p>
        </div>
      ) : (
        <>
          <video ref={video} className={styles.video} playsInline muted autoPlay aria-hidden />
          <div className={styles.frame} aria-hidden />
          <p className={styles.caption} role="status">
            {hint ?? 'Point at the QR code from npm run pair'}
          </p>
        </>
      )}
      <button className={styles.cancel} onClick={onCancel}>
        {error ? 'Back' : 'Cancel'}
      </button>
    </div>
  );
}
