// The Latchworks mark, the same as the website's (website/assets/icon.svg): a latch
// outline with its clock input and two outputs.

export function Logo({ size = 20 }: { size?: number }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} aria-hidden className="logo">
      <rect width="32" height="32" fill="#191C18" />
      <rect x="6" y="5.5" width="20" height="21" fill="none" stroke="#DAD5C8" strokeWidth="2.5" />
      <path d="M6 12.5 12 16 6 19.5" fill="none" stroke="#E3A945" strokeWidth="2.5" />
      <path d="M16.5 11h5M16.5 21h5" stroke="#DAD5C8" strokeWidth="2.5" />
    </svg>
  );
}
