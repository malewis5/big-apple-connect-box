// Keep the mark inline so the wordmark is complete before any image request.
// The favicon and home-screen icons use the same drawing at smaller sizes.
export function BoxMark({ size = 32 }: { size?: number }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" width={size} height={size} viewBox="0 0 64 64" className="shrink-0">
      <rect width="64" height="64" rx="15" fill="#073f35" />
      <path d="M32 8v7M17 12l4 6m26-6-4 6" fill="none" stroke="#ffd583" strokeWidth="4.5" strokeLinecap="round" />
      <path d="M11 34l8-9q2-2 5-2h27q4 0 4 4v15q0 2-2 4l-7 7H14q-5 0-5-5V39q0-3 2-5Z" fill="#72deb1" />
      <path d="M10 35l9-10q2-2 5-2h27q3 0 4 2L44 36Z" fill="#e5f6ed" />
      <path d="M44 36l10-11" stroke="#073f35" strokeWidth="3" />
      <rect x="8" y="34" width="38" height="21" rx="6" fill="#fffdf7" stroke="#073f35" strokeWidth="3.5" />
      <circle cx="19" cy="44.5" r="5" fill="#00875d" />
    </svg>
  );
}
