export type Rgb = [number, number, number]

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

/** Hue 0..360, saturation 0..100 -> RGB at full value (brightness is handled by WLED "bri"). */
export function hsToRgb(hue: number, sat: number): Rgb {
  const h = (((hue % 360) + 360) % 360) / 60
  const s = clamp(sat, 0, 100) / 100
  const c = s
  const x = c * (1 - Math.abs((h % 2) - 1))
  const m = 1 - c
  let r = 0
  let g = 0
  let b = 0
  if (h < 1) { r = c; g = x } else if (h < 2) { r = x; g = c } else if (h < 3) { g = c; b = x } else if (h < 4) { g = x; b = c } else if (h < 5) { r = x; b = c } else { r = c; b = x }
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)]
}

/** RGB -> hue 0..360 and saturation 0..100 (value is ignored). */
export function rgbToHs(rgb: Rgb): { hue: number, sat: number } {
  const [r, g, b] = rgb.map(v => clamp(v, 0, 255) / 255)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  let hue = 0
  if (d !== 0) {
    if (max === r) hue = 60 * (((g - b) / d) % 6)
    else if (max === g) hue = 60 * ((b - r) / d + 2)
    else hue = 60 * ((r - g) / d + 4)
  }
  if (hue < 0) hue += 360
  const sat = max === 0 ? 0 : (d / max) * 100
  return { hue: Math.round(hue), sat: Math.round(sat) }
}

export const miredToKelvin = (mired: number): number => Math.round(1_000_000 / mired)

/**
 * Black-body colour temperature -> RGB (Tanner Helland's approximation, valid 1000..40000 K).
 * Apollo M-1 has RGB LEDs only, so white temperatures are mixed from R, G and B.
 */
export function kelvinToRgb(kelvin: number): Rgb {
  const t = clamp(kelvin, 1000, 40000) / 100
  let r: number
  let g: number
  let b: number
  if (t <= 66) {
    r = 255
    g = 99.4708025861 * Math.log(t) - 161.1195681661
    b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307
  } else {
    r = 329.698727446 * Math.pow(t - 60, -0.1332047592)
    g = 288.1221695283 * Math.pow(t - 60, -0.0755148492)
    b = 255
  }
  return [Math.round(clamp(r, 0, 255)), Math.round(clamp(g, 0, 255)), Math.round(clamp(b, 0, 255))]
}

/** Largest per-channel difference; used to tell "our" colour from one set elsewhere. */
export const rgbDistance = (a: Rgb, b: Rgb): number =>
  Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]))

/** HomeKit brightness 0..100 <-> WLED bri 0..255. */
export const hkToBri = (v: number): number => clamp(Math.round((v * 255) / 100), 1, 255)
export const briToHk = (v: number): number => clamp(Math.round((v * 100) / 255), 0, 100)
