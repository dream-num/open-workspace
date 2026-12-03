/** A disposable native PDF with two independently selectable pages and one raster-only page. */
export function knowledgePdf(redacted = false): Uint8Array {
  const objects: string[] = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>"];
  const stream = (body: string, attributes = "") => "<< /Length " + body.length + " " + attributes + " >>\nstream\n" + body + "\nendstream";
  for (const [index, content] of ["BT /F1 16 Tf 38 700 Td (January report) Tj ET", "BT /F1 16 Tf 38 700 Td (February contract) Tj ET", "q 80 0 0 80 25 600 cm /Img Do Q"].entries()) {
    objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 9 0 R >> /XObject << /Img 10 0 R >> >> /Contents "
      + (4 + index * 2) + " 0 R" + (redacted && index === 1 ? " /Annots [11 0 R]" : "") + " >>", stream(content));
  }
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream("DUf", "/Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8"));
  if (redacted) objects.push("<< /Type /Annot /Subtype /Redact /Rect [20 650 250 750] /P 5 0 R >>");
  let file = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const start = file.length;
    file += (i + 1) + " 0 obj\n" + object + "\nendobj\n";
    return String(start).padStart(10, "0") + " 00000 n \n";
  });
  const startxref = file.length;
  file += "xref\n0 " + (objects.length + 1) + "\n0000000000 65535 f \n" + offsets.join("") +
    "trailer\n<< /Size " + (objects.length + 1) + " /Root 1 0 R >>\nstartxref\n" + startxref + "\n%%EOF\n";
  return Buffer.from(file, "ascii");
}
