export function formatMillimeters(value: number): string {
  return `${value.toFixed(1)} mm`
}

export function formatMinutes(value: number): string {
  if (value < 1) {
    return `${Math.round(value * 60)} sec`
  }

  if (value < 60) {
    return `${value.toFixed(1)} min`
  }

  const hours = Math.floor(value / 60)
  const minutes = Math.round(value % 60)

  return `${hours}h ${minutes}m`
}

export function formatNumber(value: number, digits = 1): string {
  return value.toFixed(digits)
}
