import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

interface Props {
  src: string;
  alt: string;
  onClose: () => void;
}

/**
 * Увеличенный просмотр снимка камеры.
 * Открывается кликом по картинке, крестик (или Esc / клик по фону) возвращает страницу в исходное состояние.
 */
export function CameraImageLightbox({ src, alt, onClose }: Props) {
  const [zoomed, setZoomed] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      onClick={onClose}
    >
      <div className="relative flex h-full w-full items-center justify-center">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          className="absolute right-2 top-2 z-10 flex h-10 w-10 items-center justify-center rounded-full bg-white/90 text-slate-800 shadow-lg transition hover:bg-white"
          title="Закрыть (Esc)"
          aria-label="Закрыть"
        >
          <X size={20} />
        </button>
        <img
          src={src}
          alt={alt}
          onClick={(e) => {
            e.stopPropagation();
            setZoomed((z) => !z);
          }}
          className={`max-h-full max-w-full rounded-lg object-contain shadow-2xl ${
            zoomed ? 'cursor-zoom-out' : 'cursor-zoom-in'
          }`}
          style={zoomed ? { maxHeight: 'none', maxWidth: 'none', transform: 'scale(1.8)' } : undefined}
        />
      </div>
    </div>,
    document.body,
  );
}
