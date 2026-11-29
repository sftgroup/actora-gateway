export const MAX_NAME_LEN = 200
export const MAX_DESC_LEN = 5000
export const MAX_CATEGORY_LEN = 50
export const MAX_ARRAY_LEN = 20
export const MAX_ITEM_LEN = 64

export function readArray(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return null
  const items = value
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter((v) => v !== '')
  if (items.length > MAX_ARRAY_LEN || items.some((v) => v.length > MAX_ITEM_LEN)) return null
  return items
}
