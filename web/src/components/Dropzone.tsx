import { useRef, useState } from 'react';

export default function Dropzone({ accept, onFile, title, hint, disabled, busy }: {
  accept: string;
  onFile: (f: File) => void;
  title: string;
  hint: string;
  disabled?: boolean;
  busy?: boolean;
}) {
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const take = (f: File | undefined) => f && onFile(f);
  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled}
      aria-label={title}
      onClick={() => !disabled && input.current?.click()}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && !disabled && input.current?.click()}
      onDragOver={(e) => {
        e.preventDefault();
        if (!disabled) setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (!disabled) take(e.dataTransfer.files[0]);
      }}
      className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-4 py-6 text-center transition ${
        disabled ? 'cursor-not-allowed border-slate-200 bg-slate-50 opacity-60' : over ? 'border-blue-600 bg-blue-50' : 'border-slate-300 bg-white hover:border-blue-400 hover:bg-slate-50'
      }`}
    >
      <input
        ref={input}
        type="file"
        accept={accept}
        className="hidden"
        onChange={(e) => {
          take(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <div className="text-sm font-semibold">{busy ? 'Reading file…' : title}</div>
      <div className="mt-1 text-xs text-slate-600">{hint}</div>
    </div>
  );
}
