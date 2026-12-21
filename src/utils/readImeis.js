export function readImeis(text) {
  const found = new Set()
  for (const line of text.split(/\r?\n/)) {
    const cleaned = line.replace(/IMEI\s*[-: #]*(?:[12]\b(?=\s*[:#-]?\s*(?:\d[ .-]*){15}))?/gi, '|')
    for (const group of cleaned.match(/\d(?:[\t .\u00a0/／-]*\d)*/g) || []) {
      // Some phones display a separate two-digit version after the IMEI.
      const raw = group.replace(/\D/g, '')
      const digits = raw.length === 17 && /[/／]\s*\d{2}$/.test(group) ? raw.slice(0, 15) : raw
      if (digits.length !== 15 || /^(\d)\1+$/.test(digits)) continue
      // IMEI uses a Luhn check digit. Never guess a replacement for a misread digit.
      const sum = [...digits].reduce((total, digit, i) => {
        const value = Number(digit) * (i % 2 ? 2 : 1)
        return total + (value > 9 ? value - 9 : value)
      }, 0)
      if (sum % 10 === 0) found.add(digits)
    }
  }
  return [...found]
}
