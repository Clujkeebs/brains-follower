/** SignalDesk mark: a message bubble holding three rising bars. */
export function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <path d="M8 3h16a5 5 0 0 1 5 5v12a5 5 0 0 1-5 5H11l-8 5V8a5 5 0 0 1 5-5z" fill="currentColor" />
      <path d="M10.5 19v-4M16 19v-7M21.5 19V9" stroke="var(--on-accent)" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}
