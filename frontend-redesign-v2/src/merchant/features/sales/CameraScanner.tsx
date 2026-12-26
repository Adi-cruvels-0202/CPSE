import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from '../../components/common/ui';
import { newCodes } from './scanGate';

/**
 * Reads a barcode with the device camera (roadmap Phase D "Product
 * recognition from scans"), through the browser's own BarcodeDetector — on
 * Chrome for Android and other browsers that have it. Where it is missing the
 * button does not appear and a USB/Bluetooth scanner or typing still works.
 * Rendered at the top of the page, above any dialog it was opened from (a
 * product form, Receive stock).
 */
type Detector = { detect: (source: HTMLVideoElement) => Promise<{ rawValue: string }[]> };
const DetectorCtor = (): (new (options: { formats: string[] }) => Detector) | null =>
  typeof window !== 'undefined' && 'BarcodeDetector' in window ? (window as any).BarcodeDetector : null;

export const canScanWithCamera = () => Boolean(DetectorCtor() && navigator.mediaDevices?.getUserMedia);

/** `continuous`: stays open for item after item (the till); `children` shows what has been added so far. */
export function CameraScanner({ onCode, onClose, continuous = false, children }: {
  onCode: (code: string) => void; onClose: () => void; continuous?: boolean; children?: ReactNode;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // The latest handler, without restarting the camera when the parent re-renders.
  const handler = useRef(onCode);
  handler.current = onCode;

  useEffect(() => {
    let stream: MediaStream | null = null;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const seen = new Map<string, number>();
    const Ctor = DetectorCtor()!;
    const detector = new Ctor({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', ...(continuous ? [] : ['qr_code'])] }); // at the till a pack's QR is an advert, not the item
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        if (stopped || !video.current) return;
        video.current.srcObject = stream;
        await video.current.play();
        const tick = async () => {
          if (stopped || !video.current) return;
          try {
            const found = await detector.detect(video.current);
            for (const code of newCodes(seen, found.map((f) => f.rawValue), Date.now())) {
              navigator.vibrate?.(60);
              handler.current(code);
              if (!continuous) return;
            }
          } catch {
            // A frame that cannot be read is not an error; try the next one.
          }
          timer = setTimeout(tick, 250);
        };
        tick();
      } catch {
        setProblem('The camera could not be opened. Allow camera access, or type the code.');
      }
    })();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, [continuous]);

  return createPortal(
    <div className="camera-scanner-layer" style={{ position: 'relative', zIndex: 1300 }}>
    <Modal title={continuous ? 'Scan the items' : 'Scan a barcode'} onClose={onClose}
      footer={continuous ? <button type="button" className="btn btn-primary" onClick={onClose}>Done scanning</button> : undefined}>
      {problem ? <div className="alert-strip alert-strip-warning">{problem}</div> : (
        <>
          <video ref={video} muted playsInline style={{ width: '100%', borderRadius: 'var(--radius-md)' }} aria-label="Camera" />
          <p style={{ fontSize: 'var(--text-xs)', color: 'var(--color-text-secondary)' }}>Hold the barcode inside the frame.{continuous ? ' Take it away and show the next one; for more of the same item, use + on the bill.' : ''}</p>
          {children}
        </>
      )}
    </Modal>
    </div>,
    document.body,
  );
}
