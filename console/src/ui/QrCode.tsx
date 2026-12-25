import qrcode from 'qrcode-generator';

// Renders a QR code as SVG elements in the page (no image URL, no third-party service), so the
// TOTP secret it encodes never leaves the browser.
export function QrCode({ value, size = 200, label }: { value: string; size?: number; label: string }) {
  const qr = qrcode(0, 'M');
  qr.addData(value);
  qr.make();
  const count = qr.getModuleCount();
  const margin = 4;
  const cells: string[] = [];
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) cells.push(`M${c + margin},${r + margin}h1v1h-1z`);
    }
  }
  const dim = count + margin * 2;
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${dim} ${dim}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
      style={{ borderRadius: 12, background: '#ffffff' }}
    >
      <rect width={dim} height={dim} fill="#ffffff" />
      <path d={cells.join('')} fill="#0b0c0a" />
    </svg>
  );
}
