/** A PDF whose pages hold the given lines of text; a page without lines has no
 * text layer, like a scan. */
export function textPdf(pages: string[][], box = [612, 792], padding = 0) {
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
    ...(padding ? [`<< /Length ${padding} >>\nstream\n${" ".repeat(padding)}\nendstream`] : []),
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

/** One page of many long curves, like a dense plot, which takes the renderer
 * about twenty seconds for every 100,000. */
export function densePdf(curves: number) {
  let seed = 1
  const next = (limit: number) => (seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) % limit
  const point = () => `${next(612)} ${next(792)}`
  const draw = Array.from({ length: curves }, () => `${point()} m ${point()} ${point()} ${point()} c S`).join("\n")
  return assemble([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>",
    `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`,
  ])
}

/** A one-page PDF that opens only with a password (qpdf --encrypt secret owner 256). */
export const lockedPdf = () =>
  Buffer.from(
    "JVBERi0xLjcKJb/3ov4KMSAwIG9iago8PCAvRXh0ZW5zaW9ucyA8PCAvQURCRSA8PCAvQmFzZVZlcnNpb24gLzEuNyAvRXh0ZW5zaW9uTGV2ZWwgOCA+PiA+PiAvUGFnZXMgMiAwIFIgL1R5cGUgL0NhdGFsb2cgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL0NvdW50IDEgL0tpZHMgWyAzIDAgUiBdIC9UeXBlIC9QYWdlcyA+PgplbmRvYmoKMyAwIG9iago8PCAvQ29udGVudHMgNCAwIFIgL01lZGlhQm94IFsgMCAwIDYxMiA3OTIgXSAvUGFyZW50IDIgMCBSIC9SZXNvdXJjZXMgPDwgL0ZvbnQgPDwgL0YxIDUgMCBSID4+ID4+IC9UeXBlIC9QYWdlID4+CmVuZG9iago0IDAgb2JqCjw8IC9MZW5ndGggODAgL0ZpbHRlciAvRmxhdGVEZWNvZGUgPj4Kc3RyZWFtCoTUjukd5daPyUzKAKN00EIZU0bvr/UhqaMSFbi6hPnVuCjIH1OMcIF5f8DkQW7ZWpDzOi8K3R/Jug3KEnojbEgI+CpAZRqazyPfHr0ylCjrZW5kc3RyZWFtCmVuZG9iago1IDAgb2JqCjw8IC9CYXNlRm9udCAvSGVsdmV0aWNhIC9TdWJ0eXBlIC9UeXBlMSAvVHlwZSAvRm9udCA+PgplbmRvYmoKNiAwIG9iago8PCAvQ0YgPDwgL1N0ZENGIDw8IC9BdXRoRXZlbnQgL0RvY09wZW4gL0NGTSAvQUVTVjMgL0xlbmd0aCAzMiA+PiA+PiAvRmlsdGVyIC9TdGFuZGFyZCAvTGVuZ3RoIDI1NiAvTyA8OThjNjdkZjIyZjY0MmNjYmUxNjM1NGQwZmU3YWJiMWEwZmNkOWRkMjJkZTM0ZWU4ZTAzMDE1NjJiOTE2MzNjNjdiOGFiZGI5ZWIwZDRmYmYzMDRiNmQ4OTNlZTUwYTcwPiAvT0UgPDNhNTUyYTJhOTFmNjc5MWM2MzQxNDJjNTc2NTVmNjEwZTlmMGM2OGNmZWJlMDliZDhkYTFiNzM2NTFhOGU4NWI+IC9QIC00IC9QZXJtcyA8ODNkZjM5ZDEyMDc2ZWJmMjRkYWY2MDExYTYwYjdkMGU+IC9SIDYgL1N0bUYgL1N0ZENGIC9TdHJGIC9TdGRDRiAvVSA8OTI1YTIzYzRkODU0NmQ5YTY0Y2YzNDhjNmZlMjQ1NjZmYmM2NDVmMDAxOWI4NWZmOTc5ZTE0ZTRmNWVmMmViOTc5ZDBmYTZmYTRlNjFkNTE4MzBmMjdlYjhlZTZjNTI5PiAvVUUgPDM5ZTFhMTlkMzk0MzM4ZWZmYTQyZGFlOWJiZmU0NzkyZjBmMDM2NWQ2YmQzMDY0YmEzMzM3YTNkMWQ1NTJkZTE+IC9WIDUgPj4KZW5kb2JqCnhyZWYKMCA3CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAxNSAwMDAwMCBuIAowMDAwMDAwMTMwIDAwMDAwIG4gCjAwMDAwMDAxODkgMDAwMDAgbiAKMDAwMDAwMDMxNyAwMDAwMCBuIAowMDAwMDAwNDY3IDAwMDAwIG4gCjAwMDAwMDA1MzcgMDAwMDAgbiAKdHJhaWxlciA8PCAvUm9vdCAxIDAgUiAvU2l6ZSA3IC9JRCBbPDllYWVhMTBiOGU5NGFkZDAyOTNkMzg0YzM3YTUzNTAwPjw5ZWFlYTEwYjhlOTRhZGQwMjkzZDM4NGMzN2E1MzUwMD5dIC9FbmNyeXB0IDYgMCBSID4+CnN0YXJ0eHJlZgoxMDg0CiUlRU9GCg==",
    "base64",
  ).toString("latin1")

/** A syntactically minimal PDF with `pages` page objects, padded so its data
 * URL is far larger than the tokens a provider bills for it. */
export function pdfDataURL(pages: number, padding = 0) {
  const kids = Array.from({ length: pages }, (_, index) => `${index + 3} 0 R`).join(" ")
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`,
    ...Array.from({ length: pages }, () => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>"),
    ...(padding ? [`<< /Length ${padding} >>\nstream\n${"\u00ff".repeat(padding)}\nendstream`] : []),
  ]
  const body = objects.map((object, index) => `${index + 1} 0 obj\n${object}\nendobj\n`).join("")
  const bytes = Buffer.from(`%PDF-1.4\n${body}trailer\n<< /Root 1 0 R >>\n%%EOF\n`, "latin1")
  return `data:application/pdf;base64,${bytes.toString("base64")}`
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
