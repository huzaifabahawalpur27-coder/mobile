/**
 * Product scope: which kinds of stock a shop deals in.
 * Set once in Settings (Store Profile) and read by POS, Products and the
 * sidebar so a shop sees only the categories it actually sells.
 *
 *   'both'        -> mobile phones AND accessories (default)
 *   'mobiles'     -> mobile phones only
 *   'accessories' -> accessories / general products only
 *
 * Stored inside the existing shop settings blob (shop_settings_${shopId})
 * under the `product_scope` key, so it syncs and persists like every other
 * shop setting. Never throws on bad/missing data; falls back to 'both'.
 */
import { useState, useEffect } from 'react'

export const PRODUCT_SCOPE_BOTH = 'both'
export const PRODUCT_SCOPE_MOBILES = 'mobiles'
export const PRODUCT_SCOPE_ACCESSORIES = 'accessories'

const VALID = new Set([
  PRODUCT_SCOPE_BOTH,
  PRODUCT_SCOPE_MOBILES,
  PRODUCT_SCOPE_ACCESSORIES,
])

/** Reads the saved scope for a shop. Returns 'both' when unset or invalid. */
export function getProductScope(shopId) {
  if (!shopId) return PRODUCT_SCOPE_BOTH
  try {
    const saved = JSON.parse(localStorage.getItem(`shop_settings_${shopId}`) || '{}')
    const scope = saved?.product_scope
    return VALID.has(scope) ? scope : PRODUCT_SCOPE_BOTH
  } catch (_) {
    return PRODUCT_SCOPE_BOTH
  }
}

/** True when mobile phones should be shown for this scope. */
export const showsMobiles = (scope) => scope !== PRODUCT_SCOPE_ACCESSORIES

/** True when accessories / general products should be shown for this scope. */
export const showsAccessories = (scope) => scope !== PRODUCT_SCOPE_MOBILES

/**
 * Live scope for a shop. Re-reads on the `storage` event that Settings fires
 * after a save, so POS / Products / the sidebar update without a reload.
 */
export function useProductScope(shopId) {
  const [scope, setScope] = useState(() => getProductScope(shopId))
  useEffect(() => {
    setScope(getProductScope(shopId))
    const handler = () => setScope(getProductScope(shopId))
    window.addEventListener('storage', handler)
    return () => window.removeEventListener('storage', handler)
  }, [shopId])
  return scope
}
