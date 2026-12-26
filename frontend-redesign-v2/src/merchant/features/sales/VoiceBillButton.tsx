import { useEffect, useRef, useState } from "react";
import { IconMic } from "../../components/icons/Icons";

/**
 * Listens once through the browser's own speech recognition (Chrome on Android
 * and desktop) and hands back the words. The browser may send the sound to its
 * maker's speech service; CPSE never receives it. Not shown where it is missing.
 */
interface SpeechRecogniser {
  lang: string;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecogniserClass = new () => SpeechRecogniser;

const Recognition = (): RecogniserClass | null => {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: RecogniserClass;
    webkitSpeechRecognition?: RecogniserClass;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

export function VoiceBillButton({
  onHeard,
  onProblem,
}: {
  onHeard: (text: string) => void;
  onProblem: (message: string) => void;
}) {
  const [listening, setListening] = useState(false);
  const active = useRef<SpeechRecogniser | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const Ctor = Recognition();
  if (!Ctor) return null;

  const start = () => {
    if (listening) {
      active.current?.stop();
      return;
    }
    const recognition = new Ctor();
    recognition.lang = "en-IN";
    recognition.interimResults = false;
    recognition.onresult = (event) =>
      onHeard(Array.from(event.results, (r) => r[0].transcript).join(", "));
    recognition.onerror = (event) => {
      if (event.error === "aborted") return;
      onProblem(
        event.error === "not-allowed"
          ? "Allow the microphone to add items by voice."
          : "Nothing was heard. Try again, closer to the phone.",
      );
    };
    recognition.onend = () => setListening(false);
    active.current = recognition;
    setListening(true);
    recognition.start();
  };
  return (
    <button
      type="button"
      className="btn btn-secondary btn-sm"
      onClick={start}
      aria-pressed={listening}
    >
      <IconMic size={16} /> {listening ? "Listening… tap to stop" : "Voice bill"}
    </button>
  );
}
