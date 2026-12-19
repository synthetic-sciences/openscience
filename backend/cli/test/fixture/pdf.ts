/** A PDF whose pages hold the given lines of text; a page without lines has no
 * text layer, like a scan. */
export function textPdf(pages: string[][], box = [612, 792]) {
  return assemble([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${4 + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...pages.flatMap((lines, index) => {
      const draw = lines.map((line) => `(${line.replace(/[\\()]/g, "\\$&")}) Tj T*`).join("\n")
      const body = lines.length ? `BT /F1 10 Tf 12 TL 40 760 Td\n${draw}\nET` : ""
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${box.join(" ")}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + index * 2} 0 R >>`,
        `<< /Length ${body.length} >>\nstream\n${body}\nendstream`,
      ]
    }),
  ])
}

/** One page filled by an image of noise, which compresses badly, like a
 * colour scan. */
export function noisePdf(width = 900, height = 1_200) {
  let seed = 1
  const pixels = Buffer.alloc(width * height * 3)
  for (let index = 0; index < pixels.length; index++) {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff
    pixels[index] = seed >> 16
  }
  const draw = "q 612 0 0 792 0 0 cm /I Do Q"
  return assemble([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /I 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`,
    `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n${pixels.toString("latin1")}\nendstream`,
  ])
}

function assemble(objects: string[]) {
  const parts = ["%PDF-1.4\n"]
  const offsets = objects.map((object, index) => {
    const at = parts.join("").length
    parts.push(`${index + 1} 0 obj\n${object}\nendobj\n`)
    return at
  })
  const start = parts.join("").length
  const rows = offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")
  return `${parts.join("")}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${rows}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`
}
