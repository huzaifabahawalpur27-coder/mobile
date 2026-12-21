import { useEffect, useState, useRef } from 'react'
import { useSearchParams, Link } from 'react-router-dom'
import { supabase } from '../services/supabase'
import { useAuth } from '../context/AuthContext'
import { db, addToSyncQueue } from '../services/db'
import { recordAuditLog } from '../services/auditService'
import { buildBillHTML } from '../utils/billTemplates'
import { hasFeature } from '../utils/featureGate'
import { generateBillPDF, shareOrDownloadPDF } from '../utils/pdfShare'
import { printHTML } from '../utils/printUtils'
import { getPricingConfig } from '../utils/businessPresets'
import CashSessionModal from '../components/CashSessionModal'
import { buildWhatsAppUrl, cleanPhoneNumber } from '../utils/whatsappTemplates'
import {
  enqueueWhatsAppMessage,
  buildPhoneSaleReceiptText,
  DEFAULT_PROFESSIONAL_INVOICE_TEMPLATE,
  getShopWarrantyTerms,
  isLegacyEnglishInvoiceTemplate,
  generateRandomInvoiceToken,
  persistSaleInvoiceToken,
  persistSaleCustomerDetails,
  normalizeInvoiceToken
} from '../services/whatsappQueueService'
import { playError } from '../utils/soundEffects'
import { deduplicateProducts, deduplicatePhones } from '../utils/productUtils'
import { useProductScope, showsMobiles, showsAccessories } from '../utils/productScope'
import { recordSaleToAccounts, getBankAccounts } from '../services/bankService'
import { reconcileOfflineProducts } from '../services/syncService'
import {
  adjustProductStock, adjustCustomerBalance, markPhoneSold, queuePhoneSold,
  findPhonesNotInStock, applyLocalDelta, processPosSale
} from '../services/atomicOps'
import { buildSaleTenders, applyTenders, isCashName } from '../utils/moneyMath'
import { notify } from '../utils/toast'
import { confirmDialog } from '../utils/dialog'
const PAKISTANI_PAYMENT_PROVIDERS = [
  { id: 'jazzcash', name: 'JazzCash', icon: '📱' },
  { id: 'easypaisa', name: 'Easypaisa', icon: '🟢' },
  { id: 'sadapay', name: 'SadaPay', icon: '💳' },
  { id: 'nayapay', name: 'NayaPay', icon: '🟣' }
]

const getCategoryColor = (catName = '') => {
  const lower = String(catName || '').toLowerCase()
  if (lower.includes('pipe') || lower.includes('fitting') || lower.includes('pvc') || lower.includes('upvc'))
    return { border: 'border-t-emerald-500', pill: 'bg-emerald-100 text-emerald-800 border-emerald-200' }
  if (lower.includes('tile') || lower.includes('ceramic') || lower.includes('marble') || lower.includes('granite'))
    return { border: 'border-t-amber-500', pill: 'bg-amber-100 text-amber-800 border-amber-200' }
  if (lower.includes('paint') || lower.includes('chemical') || lower.includes('color') || lower.includes('distemper'))
    return { border: 'border-t-purple-500', pill: 'bg-purple-100 text-purple-800 border-purple-200' }
  if (lower.includes('sanitary') || lower.includes('tap') || lower.includes('shower') || lower.includes('faucet') || lower.includes('basin'))
    return { border: 'border-t-cyan-500', pill: 'bg-cyan-100 text-cyan-800 border-cyan-200' }
  if (lower.includes('electric') || lower.includes('wire') || lower.includes('cable') || lower.includes('switch') || lower.includes('light'))
    return { border: 'border-t-yellow-500', pill: 'bg-yellow-100 text-yellow-800 border-yellow-200' }
  if (lower.includes('tool') || lower.includes('hardware') || lower.includes('iron') || lower.includes('valve') || lower.includes('screw'))
    return { border: 'border-t-slate-500', pill: 'bg-slate-100 text-slate-800 border-slate-200' }
  return { border: 'border-t-blue-500', pill: 'bg-blue-100 text-blue-800 border-blue-200' }
}

function POS() {
  const { user } = useAuth()
  const pricingConfig = getPricingConfig(user?.shop_id)
  const [searchParams] = useSearchParams()

  const [products, setProducts] = useState([])
  const [phones, setPhones] = useState([])
  const [catalogTab, setCatalogTab] = useState('all') // 'all' | 'products' | 'phones'
  // What this shop sells, from Settings: constrains the catalog to one category when set.
  const productScope = useProductScope(user?.shop_id)
  const scopeShowsMobiles = showsMobiles(productScope)
  const scopeShowsAccessories = showsAccessories(productScope)
  const scopeSingle = !(scopeShowsMobiles && scopeShowsAccessories)
  useEffect(() => {
    if (productScope === 'mobiles') setCatalogTab('phones')
    else if (productScope === 'accessories') setCatalogTab('products')
    else setCatalogTab(t => (t === 'phones' || t === 'products' || t === 'all') ? t : 'all')
  }, [productScope])
  const [categories, setCategories] = useState([])
  const [customers, setCustomers] = useState([])
  const [brands, setBrands] = useState([])
  const isPrivileged = ['superadmin', 'owner', 'admin', 'manager'].includes(user?.role?.toLowerCase())

  const [brandCategoryMap, setBrandCategoryMap] = useState({}) // brandId -> [categoryId,...]
  const [cardQtys, setCardQtys] = useState({}) // productId -> qty string

  const [search, setSearch] = useState('')
  const [selectedCategory, setSelectedCategory] = useState('')
  const [selectedBrand, setSelectedBrand] = useState('')

  const [cart, setCart] = useState([])
  const [customerId, setCustomerId] = useState('')
  const [walkInName, setWalkInName] = useState('')
  const [paymentType, setPaymentType] = useState('cash')
  const [onlineProvider, setOnlineProvider] = useState('jazzcash')
  const [transactionRef, setTransactionRef] = useState('')
  const [shopBankAccounts, setShopBankAccounts] = useState([])
  const [selectedBankAccountId, setSelectedBankAccountId] = useState('')
  const [selectedCashVaultId, setSelectedCashVaultId] = useState('')

  const cashVaults = shopBankAccounts.filter(a =>
    isCashName(a.bank_name) ||
    isCashName(a.account_name) ||
    a.account_number === 'CASH'
  )
  const bankOnlyAccounts = shopBankAccounts.filter(a =>
    !isCashName(a.bank_name) &&
    !isCashName(a.account_name) &&
    a.account_number !== 'CASH'
  )
  const searchInputRef = useRef(null)
  const [receivedAmount, setReceivedAmount] = useState('') // New state for partial payments
  const [queuedForMobile, setQueuedForMobile] = useState(false)
  const [queueToast, setQueueToast] = useState('')
  const [payments, setPayments] = useState([]) // [{method, amount}]
  const [showPaymentModal, setShowPaymentModal] = useState(false)
  const [discount, setDiscount] = useState(0)
  const [discountMode, setDiscountMode] = useState('fixed') // 'fixed' | 'percent'
  const [discountPercent, setDiscountPercent] = useState('')
  const [saleType, setSaleType] = useState('sale')

  const subtotal = cart.reduce((sum, i) => sum + (Number(i.custom_price) || 0) * (Number(i.qty) || 0), 0)
  const totalDiscount = discountMode === 'percent'
    ? Math.min(subtotal, Math.max(0, Math.round((subtotal * (parseFloat(discountPercent) || 0)) / 100 * 100) / 100))
    : Math.min(subtotal, Math.max(0, parseFloat(discount) || 0))
  const total = Math.max(0, subtotal - totalDiscount)
  const totalProfit = cart.reduce((sum, i) => {
    const itemTotalCost = (Number(i.cost_price) || 0) + (Number(i.additional_costs) || 0)
    return sum + ((Number(i.custom_price) || 0) - itemTotalCost) * (Number(i.qty) || 1)
  }, 0) - totalDiscount
  const [saving, setSaving] = useState(false)
  const [lastReceipt, setLastReceipt] = useState(null)
  const [showQuotationSearch, setShowQuotationSearch] = useState(false)
  const [quotationIdInput, setQuotationIdInput] = useState('')
  const [showCashSessionModal, setShowCashSessionModal] = useState(false)
  const [activeCashSession, setActiveCashSession] = useState(null)
  const [form, setForm] = useState(() => {
    const sid = user?.shop_id
    const saved = sid ? localStorage.getItem(`shop_settings_${sid}`) : null
    let parsedSaved = null
    if (saved) {
      try {
        parsedSaved = JSON.parse(saved)
      } catch (_e) { /* fallback */ }
    }
    const savedWarranty = sid ? localStorage.getItem(`shop_warranty_${sid}`) : null
    const rawBill = parsedSaved?.wa_bill_template
    const cleanBill = (rawBill && !isLegacyEnglishInvoiceTemplate(rawBill))
      ? rawBill
      : DEFAULT_PROFESSIONAL_INVOICE_TEMPLATE

    return {
      name: (sid ? localStorage.getItem(`shop_name_${sid}`) : null) || parsedSaved?.name || 'EdgeX POS',
      phone: parsedSaved?.phone || '',
      address: parsedSaved?.address || '',
      invoice_footer: parsedSaved?.invoice_footer || 'Thank you! Visit again',
      quotation_footer: parsedSaved?.quotation_footer || 'This is an estimate only',
      print_size: parsedSaved?.print_size || 'thermal',
      print_mode: parsedSaved?.print_mode || 'manual',
      logo_url: (sid ? localStorage.getItem(`shop_logo_${sid}`) : null) || parsedSaved?.logo_url || '',
      wa_reminder_template: parsedSaved?.wa_reminder_template || 'Hello [Name], this is a reminder from [Shop Name] regarding your outstanding balance of Rs. [Amount]. Please clear your dues at your earliest convenience. Thank you!',
      wa_bill_template: cleanBill,
      warranty_terms: savedWarranty || parsedSaved?.warranty_terms || getShopWarrantyTerms(sid)
    }
  })

  // POS Layout configuration (two_stage | bottom_dock | compact_dock)
  const [posLayout, setPosLayout] = useState(() => {
    const sid = user?.shop_id
    const saved = sid ? localStorage.getItem(`shop_settings_${sid}`) : null
    if (saved) {
      try {
        const parsed = JSON.parse(saved)
        if (parsed.pos_layout) return parsed.pos_layout
      } catch (_) {}
    }
    return 'two_stage'
  })
  const [showTenderSheet, setShowTenderSheet] = useState(false)
  const openTenderSheetSafe = () => {
    if (cart.length === 0) return
    const zeroPriceItem = cart.find(i => {
      const p = i.custom_price !== undefined && i.custom_price !== '' ? parseFloat(i.custom_price) : parseFloat(i.sale_price)
      return isNaN(p) || p <= 0
    })
    if (zeroPriceItem) {
      notify(`⚠️ Selling price must be entered for "${zeroPriceItem.name || zeroPriceItem.model || 'Item'}"! Please enter a valid selling price greater than 0 before proceeding to payment.`)
      return
    }
    setShowTenderSheet(true)
  }


  const switchPosLayout = (newLayout) => {
    setPosLayout(newLayout)
    const sid = user?.shop_id
    if (sid) {
      try {
        const saved = localStorage.getItem(`shop_settings_${sid}`)
        const current = saved ? JSON.parse(saved) : {}
        current.pos_layout = newLayout
        localStorage.setItem(`shop_settings_${sid}`, JSON.stringify(current))
        window.dispatchEvent(new Event('storage'))
      } catch (_) {}
    }
  }

  // Sync layout changes across tabs and from Settings page
  useEffect(() => {
    const handleStorageChange = () => {
      const sid = user?.shop_id
      const saved = sid ? localStorage.getItem(`shop_settings_${sid}`) : null
      if (saved) {
        try {
          const parsed = JSON.parse(saved)
          if (parsed.pos_layout && parsed.pos_layout !== posLayout) {
            setPosLayout(parsed.pos_layout)
          }
        } catch (_) {}
      }
    }
    window.addEventListener('storage', handleStorageChange)
    return () => window.removeEventListener('storage', handleStorageChange)
  }, [user?.shop_id, posLayout])

  // Keyboard shortcut: F4 triggers Charge / Tender Sheet, Escape closes it
  useEffect(() => {
    const handlePOSKeyShortcuts = (e) => {
      if (e.key === 'F4') {
        e.preventDefault()
        if (cart.length > 0 && saleType === 'sale') {
          if (showTenderSheet) {
            setShowTenderSheet(false)
          } else {
            openTenderSheetSafe()
          }
        }
      }
      if (e.key === 'Escape' && showTenderSheet) {
        e.preventDefault()
        setShowTenderSheet(false)
      }
    }
    window.addEventListener('keydown', handlePOSKeyShortcuts)
    return () => window.removeEventListener('keydown', handlePOSKeyShortcuts)
  }, [cart.length, saleType, showTenderSheet])

  // Barcode scanner mode
  const [barcodeMode, setBarcodeMode] = useState(false) // Off by default — user must click to enable
  const [barcodeInput, setBarcodeInput] = useState('')
  const barcodeRef = useRef(null)
  const cameraVideoRef = useRef(null)
  const cameraControlsRef = useRef(null)
  const barcodeValueHandlerRef = useRef(null)
  const [showCameraScanner, setShowCameraScanner] = useState(false)
  const [cameraScanStatus, setCameraScanStatus] = useState('')
  const [cameraScanError, setCameraScanError] = useState('')

  useEffect(() => {
    if (barcodeMode && barcodeRef.current) barcodeRef.current.focus()
  }, [barcodeMode])

  // When barcode mode is active, route physical scanner keystrokes to the hidden input.
  // Only active after the user explicitly enables barcode mode via the toggle button.
  useEffect(() => {
    if (!barcodeMode) return; // Do nothing when barcode mode is off

    const handleGlobalKeyDown = (e) => {
      const activeEl = document.activeElement;
      // If any real input/select already has focus, let it handle the keystroke normally
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
         activeEl.tagName === 'TEXTAREA' ||
         activeEl.tagName === 'SELECT' ||
         activeEl.isContentEditable)
      ) {
        if (activeEl === barcodeRef.current) return;
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.length === 1) {
        setBarcodeInput(prev => prev + e.key);
        if (barcodeRef.current && activeEl !== barcodeRef.current) {
          barcodeRef.current.focus()
        }
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [barcodeMode]);

  const handleBarcodeValue = (value, { restoreInputFocus = true } = {}) => {
    const rawSku = String(value || '').trim()
    if (!rawSku) return

    const resetInput = () => {
      setBarcodeInput('')
      if (restoreInputFocus) setTimeout(() => barcodeRef.current?.focus(), 50)
    }

    // 1. Check if scanned barcode matches an in-stock mobile phone IMEI 1 or IMEI 2
    const matchedPhone = phones.find(p => {
      const i1 = String(p.imei_1 || '').trim()
      const i2 = String(p.imei_2 || '').trim()
      return (i1 && i1 === rawSku) || (i2 && i2 === rawSku)
    })

    if (matchedPhone) {
      addPhoneToCart(matchedPhone)
      resetInput()
      return
    }

    const skuLower = rawSku.toLowerCase()
    const cleanSku = rawSku.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()

    const product = products.find(p => {
      const pSku = String(p.sku || '').trim().toLowerCase()
      const pBarcode = String(p.barcode || '').trim().toLowerCase()
      const pId = String(p.id || '').trim()
      const pName = String(p.name || '').trim().toLowerCase()
      const cleanPSku = pSku.replace(/[^a-zA-Z0-9]/g, '')
      const cleanPBarcode = pBarcode.replace(/[^a-zA-Z0-9]/g, '')

      return (
        (pBarcode && (pBarcode === skuLower || cleanPBarcode === cleanSku)) ||
        (pSku && (pSku === skuLower || cleanPSku === cleanSku)) ||
        (pId && pId === rawSku) ||
        (pName && pName === skuLower)
      )
    })

    if (product) {
      addToCart(product)
    } else {
      playError()
      notify(`❌ Barcode / IMEI "${rawSku}" — neither phone nor product found.`)
    }
    resetInput()
  }
  barcodeValueHandlerRef.current = handleBarcodeValue

  const handleBarcodeSubmit = (e) => {
    e.preventDefault()
    handleBarcodeValue(barcodeInput)
  }

  useEffect(() => {
    if (!showCameraScanner) return undefined

    let cancelled = false
    let localControls = null
    const videoElement = cameraVideoRef.current

    const startCameraScanner = async () => {
      setCameraScanError('')
      setCameraScanStatus('Preparing camera…')

      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        setCameraScanError('Camera scanning needs a secure HTTPS connection and browser camera access. Use the external scanner or type the IMEI.')
        return
      }

      try {
        const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] = await Promise.all([
          import('@zxing/browser'),
          import('@zxing/library')
        ])
        if (cancelled || !videoElement) return

        const hints = new Map()
        hints.set(DecodeHintType.POSSIBLE_FORMATS, [
          BarcodeFormat.CODE_128,
          BarcodeFormat.CODE_39,
          BarcodeFormat.ITF,
          BarcodeFormat.EAN_13,
          BarcodeFormat.EAN_8,
          BarcodeFormat.DATA_MATRIX,
          BarcodeFormat.QR_CODE
        ])
        const reader = new BrowserMultiFormatReader(hints)
        setCameraScanStatus('Allow camera access, then point the back camera at the IMEI label.')

        const controls = await reader.decodeFromConstraints(
          {
            audio: false,
            video: {
              facingMode: { ideal: 'environment' },
              width: { ideal: 1280 },
              height: { ideal: 720 }
            }
          },
          videoElement,
          (result, _error, scanControls) => {
            if (!result || cancelled) return
            const scannedValue = result.getText().trim()
            if (!scannedValue) return

            scanControls?.stop()
            cameraControlsRef.current?.stop()
            setShowCameraScanner(false)
            barcodeValueHandlerRef.current?.(scannedValue, { restoreInputFocus: false })
          }
        )

        localControls = controls
        if (cancelled) {
          controls.stop()
          return
        }
        cameraControlsRef.current = controls
        setCameraScanStatus('Scanning… keep the IMEI barcode inside the frame.')
      } catch (error) {
        if (cancelled) return
        const errorName = String(error?.name || '')
        const message = errorName === 'NotAllowedError' || errorName === 'PermissionDeniedError'
          ? 'Camera permission was denied. Allow camera access in your browser settings, or use the external scanner/type the IMEI.'
          : errorName === 'NotFoundError' || errorName === 'DevicesNotFoundError'
            ? 'No camera was found on this device.'
            : 'Could not start the camera. Use the external scanner or type the IMEI.'
        setCameraScanError(message)
      }
    }

    startCameraScanner()

    return () => {
      cancelled = true
      localControls?.stop()
      cameraControlsRef.current?.stop()
      cameraControlsRef.current = null
      const stream = videoElement?.srcObject
      stream?.getTracks?.().forEach(track => track.stop())
      if (videoElement) videoElement.srcObject = null
    }
  }, [showCameraScanner])

  // Save walk-in as customer
  const [showSaveCustomer, setShowSaveCustomer] = useState(false)
  const [saveCustomerForm, setSaveCustomerForm] = useState({ name: '', mobile: '' })
  const [savingCustomer, setSavingCustomer] = useState(false)

  // Brand bulk discount modal
  const [showBrandDiscount, setShowBrandDiscount] = useState(false)
  const [brandDiscountType, setBrandDiscountType] = useState('percent')
  const [brandDiscountValue, setBrandDiscountValue] = useState('')
  const [brandDiscountMode, setBrandDiscountMode] = useState('cart_only') // 'cart_only' or 'add_all'

  // Held Carts
  const [heldCarts, setHeldCarts] = useState([])
  const [showHeldCarts, setShowHeldCarts] = useState(false)
  const [showQuickView, setShowQuickView] = useState(false)
  const [showMobileCart, setShowMobileCart] = useState(false)

  const fetchShopAccounts = async () => {
    if (!user?.shop_id) return
    try {
      const list = await getBankAccounts(user.shop_id)
      setShopBankAccounts(list || [])
      const cashes = (list || []).filter(a =>
        isCashName(a.bank_name) ||
        isCashName(a.account_name) ||
        a.account_number === 'CASH'
      )
      const banks = (list || []).filter(a =>
        !isCashName(a.bank_name) &&
        !isCashName(a.account_name) &&
        a.account_number !== 'CASH'
      )
      if (cashes.length > 0) {
        const defC = cashes.find(c => c.is_default) || cashes[0]
        setSelectedCashVaultId(String(defC.id))
      }
      if (banks.length > 0) {
        const defB = banks.find(b => b.is_default) || banks[0]
        setSelectedBankAccountId(String(defB.id))
      }
    } catch (err) {
      console.warn('POS fetchShopAccounts error:', err)
    }
  }

  useEffect(() => {
    if (user?.shop_id) {
      fetchAll()
      fetchShopAccounts()
    }
  }, [user?.shop_id])

  // Auto-load quotation if ID is in URL
  useEffect(() => {
    const qId = searchParams.get('convertQuote')
    if (qId && products.length > 0) {
      handleAutoConvert(qId)
    }
  }, [searchParams, products])

  useEffect(() => {
    fetchHeldCarts()

    // Listen for cross-tab and in-tab phone/inventory updates
    const handleSync = () => {
      console.log('POS: Syncing settings and data from storage/focus change...')
      fetchAll()
    }

    const handlePhonesSync = async () => {
      console.log('POS: Instant phone update received, syncing phones...')
      if (!user?.shop_id) return
      const sid = String(user.shop_id)
      try {
        if (db.phones) {
          const lPhones = await db.phones.toArray().catch(() => [])
          const myPhones = lPhones.filter(x => String(x.shop_id) === sid && x.status === 'in_stock')
          if (myPhones.length > 0) {
            setPhones(deduplicatePhones(myPhones))
          }
        }
        if (navigator.onLine) {
          const { data: phData } = await supabase.from('phones').select('*').eq('shop_id', user.shop_id).eq('status', 'in_stock').order('created_at', { ascending: false })
          if (phData && db.phones) {
            const allLocalPhones = await db.phones.toArray().catch(() => [])
            const oldPhoneIds = allLocalPhones.filter(x => String(x.shop_id) === sid).map(x => x.id)
            if (oldPhoneIds.length > 0) await db.phones.bulkDelete(oldPhoneIds).catch(() => {})
            await db.phones.bulkPut(JSON.parse(JSON.stringify(phData))).catch(() => {})
            setPhones(deduplicatePhones(phData))
          }
        }
      } catch (err) {
        console.warn('POS: handlePhonesSync error:', err)
      }
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        fetchAll()
      }
    }

    window.addEventListener('storage', handleSync)
    window.addEventListener('focus', handleSync)
    window.addEventListener('visibilitychange', handleVisibility)
    window.addEventListener('phones-updated', handlePhonesSync)
    window.addEventListener('inventory-updated', handleSync)
    window.addEventListener('products-updated', handleSync)

    return () => {
      window.removeEventListener('storage', handleSync)
      window.removeEventListener('focus', handleSync)
      window.removeEventListener('visibilitychange', handleVisibility)
      window.removeEventListener('phones-updated', handlePhonesSync)
      window.removeEventListener('inventory-updated', handleSync)
      window.removeEventListener('products-updated', handleSync)
    }
  }, [])

  const fetchHeldCarts = async () => {
    const carts = await db.held_carts.where('shop_id').equals(user.shop_id).toArray()
    setHeldCarts(carts)
  }

  const handleAutoConvert = async (id) => {
    const { data: sale, error } = await supabase
      .from('sales')
      .select('*, sale_items(*)')
      .eq('id', id)
      .maybeSingle()

    if (sale) {
      const items = sale.sale_items.map(si => {
        if (si.phone_id) {
          const ph = phones.find(p => p.id === si.phone_id)
          return {
            ...(ph || {}),
            id: `phone-${si.phone_id}`,
            phone_id: si.phone_id,
            item_type: 'phone',
            name: si.product_name,
            qty: si.quantity || 1,
            custom_price: si.unit_price,
            cost_price: si.cost_price || 0
          }
        }
        const prod = products.find(p => p.id === si.product_id)
        return {
          ...prod,
          id: si.product_id,
          name: si.product_name,
          qty: si.quantity,
          custom_price: si.unit_price,
          cost_price: si.cost_price
        }
      })
      setCart(items)
      setCustomerId(sale.customer_id || '')
      setWalkInName(sale.customer_name || '')
      setSaleType('sale')
    }
  }

  const fetchAll = async () => {
    if (!user?.shop_id) {
      console.error('POS: Missing user.shop_id!')
      return
    }

    const sid = String(user.shop_id)

    // ── Step 1: Show local IndexedDB data IMMEDIATELY (instant UI) ────────────
    try {
      const [lProds, lCats, lCustomers, lBrands, lBrandCats, lPhones] = await Promise.all([
        db.products.toArray(),
        db.categories.toArray(),
        db.customers.toArray(),
        db.brands.toArray(),
        db.brand_categories.toArray().catch(() => []),
        db.phones ? db.phones.toArray().catch(() => []) : Promise.resolve([])
      ])
      const myProds = lProds.filter(x => String(x.shop_id) === sid)
      const myCats = lCats.filter(x => String(x.shop_id) === sid)
      const myCustomers = lCustomers.filter(x => String(x.shop_id) === sid)
      const myBrands = lBrands.filter(x => String(x.shop_id) === sid)
      const myBrandCats = lBrandCats.filter(x => String(x.shop_id) === sid)
      const myPhones = (lPhones || []).filter(x => String(x.shop_id) === sid && x.status === 'in_stock')
      const bcMap = {}
      myBrandCats.forEach(bc => {
        if (!bcMap[bc.brand_id]) bcMap[bc.brand_id] = []
        bcMap[bc.brand_id].push(bc.category_id)
      })
      setProducts(deduplicateProducts(myProds))
      setPhones(deduplicatePhones(myPhones))
      setCategories(myCats)
      setCustomers(myCustomers)
      setBrands(myBrands)
      setBrandCategoryMap(bcMap)
    } catch (localErr) {
      console.warn('POS: Local DB read failed:', localErr)
    }

    // ── Step 2: Background refresh from Supabase (updates UI silently) ────────
    if (!navigator.onLine) return;
    try {
      await reconcileOfflineProducts(user.shop_id).catch(() => {})
      const [p, c, cu, b, s, ph] = await Promise.all([
        supabase.from('products').select('*, categories(name)').eq('shop_id', user.shop_id).or('status.neq.inactive,status.is.null'),
        supabase.from('categories').select('*').eq('shop_id', user.shop_id),
        supabase.from('customers').select('*').eq('shop_id', user.shop_id).order('name'),
        supabase.from('brands').select('*').eq('shop_id', user.shop_id).order('name'),
        supabase.from('shops').select('*').eq('id', user.shop_id).maybeSingle(),
        supabase.from('phones').select('*').eq('shop_id', user.shop_id).eq('status', 'in_stock').order('created_at', { ascending: false })
      ])

      if (p.data) {
        // Purge old local cached products for this shop to eliminate stale duplicate rows
        const allLocal = await db.products.toArray().catch(() => [])
        const oldShopIds = allLocal.filter(x => String(x.shop_id) === sid && (typeof x.id === 'number' || !String(x.id).includes('-'))).map(x => x.id)
        if (oldShopIds.length > 0) await db.products.bulkDelete(oldShopIds).catch(() => {})
        await db.products.bulkPut(JSON.parse(JSON.stringify(p.data)))
      }
      if (c.data) await db.categories.bulkPut(JSON.parse(JSON.stringify(c.data)))
      if (cu.data) await db.customers.bulkPut(JSON.parse(JSON.stringify(cu.data)))
      if (b.data) await db.brands.bulkPut(JSON.parse(JSON.stringify(b.data)))
      if (ph.data && db.phones) {
        const allLocalPhones = await db.phones.toArray().catch(() => [])
        const oldPhoneIds = allLocalPhones.filter(x => String(x.shop_id) === sid).map(x => x.id)
        if (oldPhoneIds.length > 0) await db.phones.bulkDelete(oldPhoneIds).catch(() => {})
        await db.phones.bulkPut(JSON.parse(JSON.stringify(ph.data))).catch(() => {})
        setPhones(deduplicatePhones(ph.data))
      }

      if (s.data) {
        setForm(prev => {
          const sid = user?.shop_id
          const localLogo = sid ? (localStorage.getItem(`shop_logo_${sid}`) || '') : ''
          const savedWarranty = sid ? localStorage.getItem(`shop_warranty_${sid}`) : null
          const rawBill = s.data.wa_bill_template
          const cleanBill = (rawBill && !isLegacyEnglishInvoiceTemplate(rawBill))
            ? rawBill
            : prev.wa_bill_template || DEFAULT_PROFESSIONAL_INVOICE_TEMPLATE

          return {
            ...prev,
            name: s.data.name || prev.name,
            phone: s.data.phone || prev.phone,
            address: s.data.address || prev.address,
            invoice_footer: s.data.invoice_footer || prev.invoice_footer,
            quotation_footer: s.data.quotation_footer || prev.quotation_footer,
            print_size: s.data.print_size || prev.print_size,
            print_mode: s.data.print_mode || prev.print_mode,
            logo_url: localLogo || s.data.logo_url || prev.logo_url || '',
            wa_reminder_template: s.data.wa_reminder_template || prev.wa_reminder_template,
            wa_bill_template: cleanBill,
            warranty_terms: savedWarranty || s.data.warranty_terms || prev.warranty_terms || getShopWarrantyTerms(sid)
          }
        })
      }

      // Re-render from merged local DB (cloud data + any pending offline records)
      const [lProds, lCats, lCustomers, lBrands, lBrandCats, lPhones] = await Promise.all([
        db.products.toArray(),
        db.categories.toArray(),
        db.customers.toArray(),
        db.brands.toArray(),
        db.brand_categories.toArray().catch(() => []),
        db.phones ? db.phones.toArray().catch(() => []) : Promise.resolve([])
      ])

      const sid = String(user.shop_id);
      const myProds = lProds.filter(x => String(x.shop_id) === sid)
      const myCats = lCats.filter(x => String(x.shop_id) === sid)
      const myCustomers = lCustomers.filter(x => String(x.shop_id) === sid)
      const myBrands = lBrands.filter(x => String(x.shop_id) === sid)
      const myBrandCats = lBrandCats.filter(x => String(x.shop_id) === sid)
      const myPhones = (lPhones || []).filter(x => String(x.shop_id) === sid && x.status === 'in_stock')
      const bcMap = {}
      myBrandCats.forEach(bc => {
        if (!bcMap[bc.brand_id]) bcMap[bc.brand_id] = []
        bcMap[bc.brand_id].push(bc.category_id)
      })

      setProducts(deduplicateProducts(myProds))
      setPhones(deduplicatePhones(myPhones))
      setCategories(myCats)
      setCustomers(myCustomers)
      setBrands(myBrands)
      setBrandCategoryMap(bcMap)
    } catch (e) {
      console.log('POS: Fetching from local DB (Offline Fallback)')
      try {
        const [lProds, lCats, lCustomers, lBrands, lBrandCats, lPhones] = await Promise.all([
          db.products.toArray(),
          db.categories.toArray(),
          db.customers.toArray(),
          db.brands.toArray(),
          db.brand_categories.toArray().catch(() => []),
          db.phones ? db.phones.toArray().catch(() => []) : Promise.resolve([])
        ])

        // Filter locally for shop_id just in case, ensuring type safety
        const sid = String(user.shop_id);
        const myProds = lProds.filter(x => String(x.shop_id) === sid)
        const myCats = lCats.filter(x => String(x.shop_id) === sid)
        const myCustomers = lCustomers.filter(x => String(x.shop_id) === sid)
        const myBrands = lBrands.filter(x => String(x.shop_id) === sid)
        const myBrandCats = lBrandCats.filter(x => String(x.shop_id) === sid)
        const myPhones = (lPhones || []).filter(x => String(x.shop_id) === sid && x.status === 'in_stock')
        const bcMap = {}
        myBrandCats.forEach(bc => {
          if (!bcMap[bc.brand_id]) bcMap[bc.brand_id] = []
          bcMap[bc.brand_id].push(bc.category_id)
        })

        setProducts(deduplicateProducts(myProds))
        setPhones(deduplicatePhones(myPhones))
        setCategories(myCats)
        setCustomers(myCustomers)
        setBrands(myBrands)
        setBrandCategoryMap(bcMap)

        // Load shop settings from local DB too
        const sidNumber = Number(user.shop_id)
        const localShop = await db.shops.get(sidNumber)
        if (localShop) {
          setForm(prev => {
            const sid = user?.shop_id
            const localLogo = sid ? (localStorage.getItem(`shop_logo_${sid}`) || '') : ''
            const savedWarranty = sid ? localStorage.getItem(`shop_warranty_${sid}`) : null
            const rawBill = localShop.wa_bill_template
            const cleanBill = (rawBill && !isLegacyEnglishInvoiceTemplate(rawBill))
              ? rawBill
              : prev.wa_bill_template || DEFAULT_PROFESSIONAL_INVOICE_TEMPLATE

            return {
              ...prev,
              name: localShop.name || prev.name,
              phone: localShop.phone || prev.phone,
              address: localShop.address || prev.address,
              logo_url: localLogo || localShop.logo_url || prev.logo_url || '',
              invoice_footer: localShop.invoice_footer || prev.invoice_footer,
              quotation_footer: localShop.quotation_footer || prev.quotation_footer,
              print_size: localShop.print_size || prev.print_size,
              print_mode: localShop.print_mode || prev.print_mode,
              wa_reminder_template: localShop.wa_reminder_template || prev.wa_reminder_template,
              wa_bill_template: cleanBill,
              warranty_terms: savedWarranty || localShop.warranty_terms || prev.warranty_terms || getShopWarrantyTerms(sid)
            }
          })
        }
      } catch (err) { console.error('Local DB POS Error', err) }
    }
  }

  // Union of brands from brands table AND products to guarantee zero missing brands
  const displayBrands = Array.from(new Set([
    ...brands.map(b => b.name?.trim()),
    ...products.map(p => p.brand?.trim())
  ])).filter(Boolean).sort((a, b) => a.localeCompare(b))

  // Filter categories by selected brand (brand-category link)
  const brandObj = brands.find(b => b.name?.toLowerCase() === selectedBrand?.trim().toLowerCase())
  const posCategories = brandObj && brandCategoryMap[brandObj.id]?.length
    ? categories.filter(c => brandCategoryMap[brandObj.id].includes(c.id))
    : categories

  // Reset selectedCategory if it's not in the filtered list
  useEffect(() => {
    if (selectedCategory && brandObj && brandCategoryMap[brandObj.id]?.length) {
      const allowed = brandCategoryMap[brandObj.id].map(String)
      if (!allowed.includes(String(selectedCategory))) setSelectedCategory('')
    }
  }, [selectedBrand])

  // Counter Keyboard Shortcuts (F2: search, F4: tender, F9 / Ctrl+Enter: complete sale, Esc: clear/dismiss)
  useEffect(() => {
    const handleKeyDown = (e) => {
      // Don't intercept when typing in active text inputs except for function keys & Ctrl+Enter
      const activeEl = document.activeElement
      const isInputFocused = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT')

      if (e.key === 'F2') {
        e.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      } else if (e.key === 'F4') {
        e.preventDefault()
        if (cart.length > 0) {
          if (showTenderSheet) {
            setShowTenderSheet(false)
          } else {
            openTenderSheetSafe()
            setPaymentType('cash')
            if (!receivedAmount) setReceivedAmount(total.toString())
          }
        }
      } else if (e.key === 'F9' || (e.ctrlKey && e.key === 'Enter')) {
        e.preventDefault()
        if (cart.length > 0 && !saving) {
          handleCompleteSale()
        }
      } else if (e.key === 'Escape') {
        if (showTenderSheet) setShowTenderSheet(false)
        else if (showPaymentModal) setShowPaymentModal(false)
        else if (showQuickView) setShowQuickView(false)
        else if (showBrandDiscount) setShowBrandDiscount(false)
        else if (showSaveCustomer) setShowSaveCustomer(false)
        else if (showQuotationSearch) setShowQuotationSearch(false)
        else if (showHeldCarts) setShowHeldCarts(false)
        else if (lastReceipt) setLastReceipt(null)
        else if (search) setSearch('')
      } else if (e.key === 'Enter' && lastReceipt && !isInputFocused) {
        e.preventDefault()
        printReceipt()
        setLastReceipt(null)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [total, cart, saving, showTenderSheet, showPaymentModal, showQuickView, showBrandDiscount, showSaveCustomer, showQuotationSearch, showHeldCarts, lastReceipt, search, receivedAmount])

  const categoryNameMap = categories.reduce((acc, c) => {
    acc[String(c.id)] = c.name
    return acc
  }, {})

  const filtered = products.filter(p => {
    const q = search.trim().toLowerCase()
    let matchSearch = true
    if (q) {
      const tokens = q.split(/\s+/).filter(Boolean)
      const pName = String(p.name || '').toLowerCase()
      const pBrand = String(p.brand || '').toLowerCase()
      const pSku = String(p.sku || '').toLowerCase()
      const pBarcode = String(p.barcode || '').toLowerCase()
      const pId = String(p.id || '').toLowerCase()
      const pCat = String(categoryNameMap[String(p.category_id)] || p.categories?.name || '').toLowerCase()
      const searchTarget = `${pName} ${pBrand} ${pSku} ${pBarcode} ${pId} ${pCat}`

      matchSearch = tokens.every(token => searchTarget.includes(token))
    }
    const matchCat = selectedCategory ? String(p.category_id) === String(selectedCategory) : true
    const matchBrand = selectedBrand ? String(p.brand) === String(selectedBrand) : true
    return matchSearch && matchCat && matchBrand
  })

  const filteredPhones = phones.filter(p => {
    const q = search.trim().toLowerCase()
    let matchSearch = true
    if (q) {
      const tokens = q.split(/\s+/).filter(Boolean)
      const target = `${p.brand} ${p.model} ${p.storage || ''} ${p.color || ''} ${p.imei_1} ${p.imei_2 || ''} ${p.condition || ''} ${p.pta_status || ''}`.toLowerCase()
      matchSearch = tokens.every(token => target.includes(token))
    }
    const matchBrand = selectedBrand ? String(p.brand).toLowerCase() === String(selectedBrand).toLowerCase() : true
    return matchSearch && matchBrand
  })

  const addPhoneToCart = (phone) => {
    if (cart.some(i => i.phone_id === phone.id)) {
      notify(`This phone (IMEI ${phone.imei_1}) is already in the cart.`, 'warning')
      return
    }
    const phoneItem = {
      id: `phone-${phone.id}`,
      phone_id: phone.id,
      item_type: 'phone',
      name: `${phone.brand} ${phone.model} ${phone.storage || ''} ${phone.color || ''}${phone.imei_1 ? ` [IMEI: ${phone.imei_1}]` : ''}`.trim(),
      brand: phone.brand,
      model: phone.model,
      imei_1: phone.imei_1,
      imei_2: phone.imei_2,
      imei_snapshot: `${phone.imei_1}${phone.imei_2 ? ' / ' + phone.imei_2 : ''}`,
      condition: phone.condition,
      pta_status: phone.pta_status,
      qty: 1,
      stock_quantity: 1,
      custom_price: parseFloat(phone.sale_price) || 0,
      sale_price: parseFloat(phone.sale_price) || 0,
      cost_price: parseFloat(phone.cost_price) || 0,
      additional_costs: parseFloat(phone.additional_costs) || 0
    }
    setCart(prev => [phoneItem, ...prev])
  }

  const addToCart = (product, qty = 1) => {
    const parsedQty = parseFloat(qty)
    const addQty = isNaN(parsedQty) || parsedQty <= 0 ? 1 : parsedQty
    setCart(prev => {
      const existing = prev.find(i => i.id === product.id)
      if (existing) {
        const newQty = Math.round((existing.qty + addQty) * 1000) / 1000
        if (newQty > product.stock_quantity) { notify('Not enough stock!'); return prev }
        return prev.map(i => i.id === product.id ? { ...i, qty: newQty } : i)
      }
      const clampedQty = Math.min(addQty, product.stock_quantity)
      return [{ ...product, qty: clampedQty, custom_price: product.sale_price }, ...prev]
    })
  }

  const updateQty = (id, qty) => {
    const cartItem = cart.find(i => i.id === id)
    if (cartItem?.item_type === 'phone') {
      notify('⚠️ Serialized mobile phones are strictly 1 item per IMEI.')
      return
    }
    const num = parseFloat(qty)
    if (isNaN(num) || num <= 0) return
    const product = products.find(p => p.id === id)
    if (product && num > product.stock_quantity) { notify('Not enough stock!'); return }
    setCart(prev => prev.map(i => i.id === id ? { ...i, qty: num } : i))
  }

  const updatePrice = (id, price) => {
    if (price === '') {
      setCart(prev => prev.map(i => i.id === id ? { ...i, custom_price: '' } : i))
      return
    }
    const num = parseFloat(price)
    if (isNaN(num) || num < 0) return
    setCart(prev => prev.map(i => i.id === id ? { ...i, custom_price: num } : i))
  }

  const handleFixedDiscountChange = (val) => {
    setDiscount(val)
    const num = parseFloat(val)
    if (!isNaN(num) && subtotal > 0) {
      setDiscountPercent(((num / subtotal) * 100).toFixed(1))
    } else {
      setDiscountPercent('')
    }
  }

  const handlePercentDiscountChange = (val) => {
    setDiscountPercent(val)
    const num = parseFloat(val)
    if (!isNaN(num) && subtotal > 0) {
      const rs = Math.round((subtotal * num) / 100)
      setDiscount(rs.toString())
    } else {
      setDiscount('0')
    }
  }

  const removeFromCart = (id) => setCart(prev => prev.filter(i => i.id !== id))

  const clearCart = () => {
    setCart([]); setCustomerId(''); setWalkInName(''); setPaymentType('cash'); setReceivedAmount(''); setPayments([]); setDiscount(0); setDiscountPercent(''); setDiscountMode('fixed')
  }

  const handleSaveCustomer = async () => {
    const name = saveCustomerForm.name.trim()
    if (!name) return notify('Customer name is required')
    setSavingCustomer(true)
    const newCustomer = {
      name,
      phone: saveCustomerForm.mobile.trim(),
      shop_id: user.shop_id,
      outstanding_balance: 0,
      balance: 0,
      created_at: new Date().toISOString()
    }
    try {
      let { data, error } = await supabase.from('customers').insert([newCustomer]).select()
      if (error && (error.message?.includes('outstanding_balance') || error.code === 'PGRST204')) {
        const fallbackCust = {
          name,
          phone: saveCustomerForm.mobile.trim(),
          shop_id: user.shop_id,
          balance: 0,
          created_at: new Date().toISOString()
        }
        const retry = await supabase.from('customers').insert([fallbackCust]).select()
        data = retry.data
        error = retry.error
      }
      if (error) throw error
      const saved = data[0]
      await db.customers.put(JSON.parse(JSON.stringify(saved)))
      setCustomers(prev => [...prev, saved])
      setCustomerId(String(saved.id))
      setWalkInName('')
      setShowSaveCustomer(false)
      setSaveCustomerForm({ name: '', mobile: '' })
    } catch (err) {
      const errMsg = err?.message || String(err)
      if (errMsg.includes('Failed to fetch') || !navigator.onLine) {
        const localCust = { ...newCustomer, id: crypto.randomUUID() }
        await db.customers.add(localCust)
        await addToSyncQueue('customers', 'INSERT', localCust)
        setCustomers(prev => [...prev, localCust])
        setCustomerId(String(localCust.id))
        setWalkInName('')
        setShowSaveCustomer(false)
        setSaveCustomerForm({ name: '', mobile: '' })
        notify('Offline: Customer saved locally. Will sync when online.')
      } else {
        notify('Error: ' + errMsg)
      }
    } finally {
      setSavingCustomer(false)
    }
  }

  const handleHoldBill = async () => {
    if (cart.length === 0) return

    const heldData = {
      shop_id: user.shop_id,
      customer_id: customerId || null,
      customer_name: customerId ? null : walkInName,
      items: cart,
      total,
      saved_at: new Date().toISOString()
    }

    try {
      await db.held_carts.add(heldData)
      await fetchHeldCarts()
      clearCart()
      notify('Bill held successfully! ⏸️')
    } catch (err) {
      notify('Error holding bill: ' + err.message)
    }
  }

  const handleResumeCart = async (held) => {
    if (cart.length > 0) {
      if (!await confirmDialog('Replace the current cart?\nThe items in the cart now will be removed.', { confirmLabel: 'Replace cart' })) return
    }
    const heldItems = held.items || []
    const validItems = []
    const removedItems = []

    for (const item of heldItems) {
      if (item.phone_id || item.item_type === 'phone') {
        const phId = item.phone_id || (typeof item.id === 'string' && item.id.startsWith('phone-') ? item.id.replace('phone-', '') : item.id)
        const ph = phones.find(p => String(p.id) === String(phId))
        if (ph && ph.status === 'in_stock') {
          validItems.push(item)
        } else {
          removedItems.push(item.name || `Phone (IMEI: ${item.imei_1 || item.imei || ''})`)
        }
      } else {
        const prod = products.find(p => String(p.id) === String(item.id))
        const availStock = Number(prod?.stock_quantity ?? 0)
        const reqQty = Number(item.qty || 1)
        if (prod && availStock >= reqQty) {
          validItems.push(item)
        } else if (prod && availStock > 0) {
          validItems.push({ ...item, qty: availStock })
          removedItems.push(`${item.name} (Qty adjusted to available: ${availStock})`)
        } else {
          removedItems.push(item.name || 'Product (Out of stock)')
        }
      }
    }

    if (removedItems.length > 0) {
      notify(`⚠️ Notice: Some items in this held bill are no longer in stock and were removed or adjusted:\n- ${removedItems.join('\n- ')}`)
    }

    if (validItems.length === 0) {
      notify('⚠️ This held bill contains no items that are currently in stock.')
      return
    }

    setCart(validItems)
    setCustomerId(held.customer_id || '')
    setWalkInName(held.customer_name || '')
    db.held_carts.delete(held.id).then(fetchHeldCarts)
    setShowHeldCarts(false)
  }

  const applyBrandDiscount = async () => {
    if (!selectedBrand) { notify('Select a brand first.'); return }
    const brandProducts = products.filter(p => p.brand === selectedBrand)
    const val = parseFloat(brandDiscountValue) || 0

    // Check for loss items before applying
    const lossItems = []
    brandProducts.forEach(product => {
      const isInCart = cart.find(i => i.id === product.id)
      if (brandDiscountMode === 'cart_only' && !isInCart) return
      const cRate = parseFloat(product.c_rate) || 0
      let discountedPrice
      if (brandDiscountType === 'percent' && cRate > 0) {
        const currentPrice = isInCart ? isInCart.custom_price : product.sale_price
        const currentDiscPct = (1 - currentPrice / cRate) * 100
        discountedPrice = cRate * (1 - (currentDiscPct + val) / 100)
      } else if (brandDiscountType === 'percent') {
        const currentPrice = isInCart ? isInCart.custom_price : product.sale_price
        discountedPrice = currentPrice - (currentPrice * val / 100)
      } else {
        const currentPrice = isInCart ? isInCart.custom_price : product.sale_price
        discountedPrice = currentPrice - val
      }
      discountedPrice = Math.max(0, parseFloat(discountedPrice.toFixed(2)))
      const costPrice = parseFloat(product.cost_price) || 0
      if (discountedPrice < costPrice) {
        lossItems.push({ name: product.name, cRate, costPrice, discountedPrice })
      }
    })

    if (lossItems.length > 0) {
      const details = lossItems.map(({ name, cRate, costPrice, discountedPrice }) =>
        `• ${name}${cRate > 0 ? ` (C.Rate: Rs.${cRate})` : ''} | Purchase: Rs.${costPrice} | Discount Price: Rs.${discountedPrice}`
      ).join('\n')
      const confirmed = await confirmDialog(
        `This discount sells below cost\nThese products would sell at a loss:\n${details}`, { confirmLabel: 'Apply discount anyway', cancelLabel: 'Go back', danger: true }
      )
      if (!confirmed) return
    }

    setCart(prev => {
      let updated = [...prev]
      brandProducts.forEach(product => {
        const cRate = parseFloat(product.c_rate) || 0
        const isInCart = updated.find(i => i.id === product.id)

        // In cart-only mode, skip products not already in the cart
        if (brandDiscountMode === 'cart_only' && !isInCart) return

        let discountedPrice
        if (brandDiscountType === 'percent' && cRate > 0) {
          // c_rate-based calculation:
          // 1. Find current discount% from c_rate that custom_price (or sale_price) represents
          const currentPrice = isInCart ? isInCart.custom_price : product.sale_price
          const currentDiscPct = (1 - currentPrice / cRate) * 100
          // 2. Add the brand discount %
          const newDiscPct = currentDiscPct + val
          // 3. New price = c_rate * (1 - newDiscPct / 100)
          discountedPrice = cRate * (1 - newDiscPct / 100)
        } else if (brandDiscountType === 'percent') {
          // Fallback if c_rate is 0: apply % on sale_price
          const currentPrice = isInCart ? isInCart.custom_price : product.sale_price
          discountedPrice = currentPrice - (currentPrice * val / 100)
        } else {
          // Fixed amount discount
          const currentPrice = isInCart ? isInCart.custom_price : product.sale_price
          discountedPrice = currentPrice - val
        }
        discountedPrice = Math.max(0, parseFloat(discountedPrice.toFixed(2)))

        if (isInCart) {
          updated = updated.map(i => i.id === product.id ? { ...i, custom_price: discountedPrice } : i)
        } else {
          // Only reached in 'add_all' mode
          updated = [...updated, { ...product, qty: 1, custom_price: discountedPrice }]
        }
      })
      return updated
    })
    setShowBrandDiscount(false)
    setBrandDiscountValue('')
  }

  const buildReceiptHTML = (r, isQuotation = false) => {
    // Always read shop settings fresh from localStorage at print time.
    // Uses shop_id-scoped keys for full multitenancy.
    const sid = user?.shop_id
    let saved = {}
    try { saved = JSON.parse((sid ? localStorage.getItem(`shop_settings_${sid}`) : null) || '{}') } catch (_) {}

    const freshLogo = (sid ? localStorage.getItem(`shop_logo_${sid}`) : null)
      || saved.logo_url || form.logo_url || ''

    const shopSettings = {
      ...form,
      name:             saved.name             || form.name,
      phone:            saved.phone            || form.phone,
      address:          saved.address          || form.address,
      invoice_footer:   saved.invoice_footer   || form.invoice_footer,
      quotation_footer: saved.quotation_footer || form.quotation_footer,
      print_size:       saved.print_size       || form.print_size       || 'thermal',
      print_mode:       saved.print_mode       || form.print_mode       || 'manual',
      print_template:   (sid ? localStorage.getItem(`print_template_${sid}`) : null) || saved.print_template || localStorage.getItem('print_template') || '2',
      logo_url:         freshLogo,
      shop_id:          sid,
    }
    return buildBillHTML(r, isQuotation, shopSettings)
  }

  // Phones bought on this device could be cached with a temporary browser UUID instead
  // of the server's id; the database then refused the sale ("invalid input syntax for
  // type integer"). Swap any such id for the server's in-stock phone with that IMEI.
  const resolveCartPhoneIds = async (items) => {
    const isServerId = (v) => /^\d+$/.test(String(v ?? '').trim())
    const unresolved = items.filter(i => i.phone_id && !isServerId(i.phone_id))
    if (unresolved.length === 0 || !navigator.onLine) return items

    const imeis = [...new Set(unresolved.map(i => String(i.imei_1 || i.imei || '').trim()).filter(Boolean))]
    let serverPhones = []
    if (imeis.length > 0) {
      const { data, error } = await supabase.from('phones').select('*')
        .eq('shop_id', user.shop_id).eq('status', 'in_stock').in('imei_1', imeis)
      if (error) {
        notify(`⚠️ Sale Nahi Ho Saki: could not check the phone in stock (${error.message}). Try again.`)
        return null
      }
      serverPhones = data || []
    }
    const byImei = new Map(serverPhones.map(p => [String(p.imei_1).trim(), p]))
    const missing = unresolved.filter(i => !byImei.has(String(i.imei_1 || i.imei || '').trim()))
    if (missing.length > 0) {
      notify(`⚠️ Sale Nahi Ho Saki: phone not found in stock (${missing.map(i => i.imei_1 || i.name).join(', ')}). Refresh POS and try again.`)
      return null
    }

    const fixed = items.map(i => {
      if (!i.phone_id || isServerId(i.phone_id)) return i
      const p = byImei.get(String(i.imei_1 || i.imei || '').trim())
      return { ...i, id: `phone-${p.id}`, phone_id: p.id }
    })
    // Replace the temporary local copies so the next sale starts with the right ids
    const staleIds = unresolved.map(i => i.phone_id)
    if (db.phones) {
      await db.phones.bulkDelete(staleIds).catch(() => {})
      await db.phones.bulkPut(JSON.parse(JSON.stringify(serverPhones))).catch(() => {})
    }
    setPhones(prev => deduplicatePhones([...serverPhones, ...prev.filter(p => !staleIds.includes(p.id))]))
    setCart(fixed)
    return fixed
  }

  const handleCompleteSale = async () => {
    const resolvedCart = await resolveCartPhoneIds(cart)
    if (!resolvedCart) return
    return completeSale(resolvedCart)
  }

  const completeSale = async (cart) => {
    if (cart.length === 0) {
      notify('The cart is empty. Add an item first.')
      return
    }

    const zeroPriceItem = cart.find(i => {
      const p = i.custom_price !== undefined && i.custom_price !== '' ? parseFloat(i.custom_price) : parseFloat(i.sale_price)
      return isNaN(p) || p <= 0
    })
    if (zeroPriceItem) {
      notify(`⚠️ Selling price must be entered for "${zeroPriceItem.name || zeroPriceItem.model || 'Item'}"! Please set the selling price greater than 0 before completing the sale.`)
      return
    }

    // Determine chosen bank or cash account
    const chosenAccountId = paymentType === 'online'
      ? (selectedBankAccountId || null)
      : (paymentType === 'cash' ? (selectedCashVaultId || null) : null)

    // If split payment not used, default to single payment
    const singleMethod = paymentType === 'online' ? onlineProvider : paymentType
    // A credit (udhaar) sale takes no money unless an amount is typed in; that amount is
    // cash in the drawer. Nothing is applied beyond the bill total.
    const finalPayments = buildSaleTenders({
      paymentType,
      total,
      receivedAmount,
      splitPayments: payments,
      singleMethod,
      provider: paymentType === 'online' ? onlineProvider : null,
      ref: paymentType === 'online' ? transactionRef : null,
      accountId: paymentType === 'credit' ? (selectedCashVaultId || null) : chosenAccountId
    })
    const { applied: appliedPayments, tendered: tenderedTotal, paid: totalPaid } = applyTenders(finalPayments, total)

    if ((paymentType === 'credit' || totalPaid < total) && !customerId && !walkInName.trim()) {
      notify('Part of this bill is on credit. Select a customer or type a walk-in name.')
      return
    }

    setSaving(true)

    // Sanitize integer FK — offline-created customers have UUID ids
    // (strict: parseInt('4132abec-...') would quietly give 4132, another customer's id)
    const toIntOrNull = (v) => (/^\d+$/.test(String(v ?? '').trim()) ? Number(v) : null)

    const primaryPaymentMethod = saleType === 'quotation'
      ? 'quotation'
      : (finalPayments.length > 1 ? 'split' : singleMethod)

    // Generate Sale Object with unguessable random invoice_token
    const idempotencyKey = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
      ? crypto.randomUUID()
      : (Date.now() + '-' + Math.random().toString(36).substring(2))
    const invoiceToken = generateRandomInvoiceToken()
    const publicInvoiceNo = `INV-${invoiceToken}`
    const hasPhoneItems = cart.some(i => i.item_type === 'phone')

    const selectedCustomer = customers.find(c => String(c.id) === String(customerId))
    const effectiveCustName = selectedCustomer ? selectedCustomer.name : (walkInName?.trim() || 'Walk-in Customer')
    const effectiveCustPhone = selectedCustomer ? (selectedCustomer.phone || '') : ''

    const saleData = {
      shop_id: user?.shop_id || 1,
      branch_id: user?.branch_id || null,
      customer_id: toIntOrNull(customerId),
      customer_name: effectiveCustName,
      customer_phone: effectiveCustPhone,
      total_amount: subtotal,
      discount: totalDiscount,
      net_amount: total,
      paid_amount: saleType === 'quotation' ? 0 : totalPaid,
      payment_type: primaryPaymentMethod,
      payment_method: primaryPaymentMethod,
      online_provider: paymentType === 'online' ? onlineProvider : null,
      transaction_ref: paymentType === 'online' ? (transactionRef || null) : null,
      sale_type: saleType,
      status: 'completed',
      idempotency_key: idempotencyKey,
      invoice_token: invoiceToken,
      invoice_number: publicInvoiceNo,
      created_by: user?.username || user?.email || user?.name || 'cashier',
      created_at: new Date().toISOString()
    }

    if (saleType !== 'quotation') {
      saleData.payment_details = appliedPayments
    }

    let finalSale = null

    try {
      // 1. If cart contains serialized mobile phones, attempt atomic RPC
      if (hasPhoneItems && saleType === 'sale') {
        let rpcRes = null
        let rpcErr = null
        try {
          const primaryRes = await supabase.rpc('process_phone_sale', {
            p_customer_id: toIntOrNull(customerId),
            p_customer_name: effectiveCustName,
            p_customer_phone: effectiveCustPhone,
            p_customer_whatsapp: effectiveCustPhone,
            p_branch_id: user?.branch_id || null,
            p_items: cart.map(i => {
              const imei = i.imei_1 || i.imei
              const baseName = i.name || `${i.brand || ''} ${i.model || ''}`.trim() || 'Mobile Phone'
              const formattedName = imei && !baseName.includes(imei) ? `${baseName} [IMEI: ${imei}]` : baseName
              return {
                phone_id: i.phone_id || null,
                product_id: i.phone_id ? null : toIntOrNull(i.id),
                name: formattedName,
                product_name: formattedName,
                price: i.custom_price,
                quantity: i.qty
              }
            }),
            p_total_amount: subtotal,
            p_discount: totalDiscount,
            p_net_amount: total,
            p_paid_amount: totalPaid,
            p_payment_method: primaryPaymentMethod,
            p_payment_details: appliedPayments,
            p_idempotency_key: idempotencyKey
          })

          if (primaryRes.error && (primaryRes.error.code === 'PGRST202' || primaryRes.error.message?.includes('schema cache'))) {
            const fallbackRes = await supabase.rpc('process_phone_sale', {
              p_customer_id: toIntOrNull(customerId),
              p_items: cart.map(i => {
                const imei = i.imei_1 || i.imei
                const baseName = i.name || `${i.brand || ''} ${i.model || ''}`.trim() || 'Mobile Phone'
                const formattedName = imei && !baseName.includes(imei) ? `${baseName} [IMEI: ${imei}]` : baseName
                return {
                  phone_id: i.phone_id || null,
                  product_id: i.phone_id ? null : toIntOrNull(i.id),
                  name: formattedName,
                  product_name: formattedName,
                  price: i.custom_price,
                  quantity: i.qty
                }
              }),
              p_total_amount: subtotal,
              p_discount: totalDiscount,
              p_net_amount: total,
              p_paid_amount: totalPaid,
              p_payment_method: primaryPaymentMethod,
              p_payment_details: appliedPayments,
              p_idempotency_key: idempotencyKey
            })
            rpcRes = fallbackRes.data
            rpcErr = fallbackRes.error
          } else {
            rpcRes = primaryRes.data
            rpcErr = primaryRes.error
          }
        } catch (callEx) {
          rpcErr = callEx
        }

        if (rpcRes && rpcRes.success) {
          const saleId = rpcRes.sale_id
          const localSaleItems = cart.map((i, idx) => ({
            id: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `item_${Date.now()}_${idx}`,
            sale_id: saleId,
            phone_id: i.phone_id || null,
            product_id: i.phone_id ? null : toIntOrNull(i.id),
            product_name: i.name || `${i.brand || ''} ${i.model || ''}`.trim() || 'Mobile Phone',
            quantity: Number(i.qty || 1),
            price: Number(i.custom_price || 0),
            unit_price: Number(i.custom_price || 0),
            cost_price: Number(i.cost_price || 0),
            additional_costs: Number(i.additional_costs || 0),
            subtotal: Number(i.custom_price || 0) * Number(i.qty || 1),
            line_total: Number(i.custom_price || 0) * Number(i.qty || 1),
            returned_qty: 0,
            imei_snapshot: (i.item_type === 'phone' || i.phone_id) ? {
              imei_1: i.imei_1,
              imei_2: i.imei_2,
              brand: i.brand,
              model: i.model,
              color: i.color,
              storage: i.storage,
              condition: i.condition,
              pta_status: i.pta_status,
              cost_price: Number(i.cost_price || 0),
              additional_costs: Number(i.additional_costs || 0)
            } : null
          }))

          // process_phone_sale does not accept the client token, so the row gets a
          // database default. Store ours on the row (or read the server's) so the
          // shared public link resolves for the customer.
          const confirmedToken = await persistSaleInvoiceToken(saleId, invoiceToken)
          // Some RPC versions (and the fallback call above) drop the customer's name and
          // phone; store them so the customer's bill does not say "Valued Customer".
          persistSaleCustomerDetails(saleId, { name: effectiveCustName, phone: effectiveCustPhone })

          finalSale = {
            ...saleData,
            id: saleId,
            invoice_token: confirmedToken,
            invoice_number: confirmedToken ? `INV-${confirmedToken}` : null,
            sale_items: localSaleItems
          }

          await db.sales.put(finalSale).catch(() => {})
          if (db.sale_items) {
            await db.sale_items.bulkPut(localSaleItems).catch(() => {})
          }
          for (const item of cart) {
            if (item.phone_id && db.phones) {
              await db.phones.update(item.phone_id, { status: 'sold' }).catch(() => {})
            } else if (item.id && !item.phone_id) {
              await applyLocalDelta('products', item.id, ['stock_quantity'], -(Number(item.qty) || 0))
            }
          }
          setPhones(prev => prev.filter(p => !cart.some(c => c.phone_id === p.id)))
          setProducts(prev => prev.map(p => {
            const sold = cart.find(c => c.id === p.id && !c.phone_id)
            if (sold) {
              return { ...p, stock_quantity: Math.max(0, (Number(p.stock_quantity) || 0) - (Number(sold.qty) || 0)) }
            }
            return p
          }))

          if (customerId) {
            const actualPaidToBill = Math.min(total, totalPaid)
            const balanceIncrease = total - actualPaidToBill
            if (balanceIncrease > 0) {
              await applyLocalDelta('customers', customerId, ['outstanding_balance', 'balance'], balanceIncrease)
            }
          }
        } else if (rpcRes && !rpcRes.success) {
          // The server checked the sale and refused it (already sold, not enough stock,
          // ...). Saving it another way would bypass that check, so stop here.
          notify(`⚠️ Sale Nahi Ho Saki: ${rpcRes.error || 'Inventory lock conflict'}`)
          setSaving(false)
          return
        } else if (rpcErr) {
          const errText = `${rpcErr.code || ''} ${rpcErr.message || rpcErr}`
          const functionMissing = rpcErr.code === 'PGRST202' || /could not find the function|schema cache/i.test(errText)
          const networkFailure = /fetch|network|load failed|timeout|connection/i.test(errText)
          if (!functionMissing && !networkFailure) {
            notify(`⚠️ Sale Nahi Ho Saki: ${rpcErr.message || 'Phone sale was refused by the server'}`)
            setSaving(false)
            return
          }
        }
      }

      // 2. Standard flow for accessories or RPC fallback
      if (!finalSale && hasPhoneItems && saleType === 'sale' && navigator.onLine) {
        let notInStock = []
        try {
          notInStock = await findPhonesNotInStock(cart.filter(i => i.phone_id).map(i => i.phone_id))
        } catch (checkErr) {
          console.warn('POS: could not confirm phone stock before saving:', checkErr)
        }
        if (notInStock.length > 0) {
          const names = cart.filter(i => notInStock.includes(String(i.phone_id)) || notInStock.includes(i.phone_id))
            .map(i => i.imei_1 || i.imei || i.name).join(', ')
          notify(`⚠️ Sale Nahi Ho Saki: phone already sold or not in stock (${names}). Refresh and try again.`)
          setSaving(false)
          return
        }
      }
      if (!finalSale) {
        let sale = null
        let resItems = null
        // Preferred: header, lines, stock, phones and customer balance in ONE database
        // transaction (sql/atomic_sale_and_cost.sql), so a failure leaves nothing half-saved.
        const atomicLines = cart.map(i => ({
          product_id: i.phone_id ? null : toIntOrNull(i.id),
          phone_id: i.phone_id || null,
          product_name: i.name,
          quantity: i.qty,
          price: i.custom_price,
          unit_price: i.custom_price,
          cost_price: i.cost_price || 0,
          subtotal: i.custom_price * i.qty,
          line_total: i.custom_price * i.qty,
          returned_qty: 0,
          imei_snapshot: (i.item_type === 'phone' || i.phone_id) ? {
            imei_1: i.imei_1,
            imei_2: i.imei_2,
            brand: i.brand,
            model: i.model,
            condition: i.condition,
            pta_status: i.pta_status,
            cost_price: Number(i.cost_price || 0),
            additional_costs: Number(i.additional_costs || 0)
          } : null
        }))
        const atomicBalance = (saleType === 'sale' && customerId) ? total - Math.min(total, totalPaid) : 0
        const atomicOpts = { balanceDelta: atomicBalance, applyStock: saleType === 'sale' }
        let atomic = await processPosSale(saleData, atomicLines, atomicOpts)
        // The reply may have been lost after the save: the same idempotency key returns it
        if (atomic.network && navigator.onLine) atomic = await processPosSale(saleData, atomicLines, atomicOpts)
        const savedAtomically = atomic.ok
        if (atomic.ok) {
          sale = atomic.sale
          resItems = atomic.items
        } else if (atomic.network) {
          throw new Error(atomic.error || 'Network error while saving the sale')
        } else if (!atomic.missing && /already sold|not in stock|not found in this shop/i.test(atomic.error || '')) {
          // Refused by the database (phone already sold, product removed): nothing was saved
          notify(`⚠️ Sale Nahi Ho Saki: ${atomic.error}. Refresh and try again.`)
          setSaving(false)
          return
        } else if (!atomic.missing) {
          // Some other problem with the data (old column type, branch, ...): nothing was
          // saved, so use the step-by-step save, which retries without optional fields
          console.warn('POS: one-step sale failed, using step-by-step save:', atomic.error)
        }

        if (!savedAtomically) {
          // Database not migrated yet: old step-by-step save
          let saleError = null
          const res = await supabase.from('sales').insert([saleData]).select().single()
          sale = res.data
          saleError = res.error

          if (saleError) {
            // Resilient retry without optional columns in case schema hasn't been migrated
            const cleanSaleData = { ...saleData }
            delete cleanSaleData.online_provider
            delete cleanSaleData.transaction_ref
            delete cleanSaleData.customer_name
            delete cleanSaleData.payment_details
            delete cleanSaleData.created_by
            delete cleanSaleData.branch_id
            if (saleError.code === '23503' || saleError.message?.includes('customer_id') || saleError.message?.includes('foreign key')) {
              cleanSaleData.customer_id = null
            }
            let retryRes = await supabase.from('sales').insert([cleanSaleData]).select().single()
            if (retryRes.error && (retryRes.error.code === '23503' || retryRes.error.message?.includes('customer_id') || retryRes.error.message?.includes('foreign key'))) {
              cleanSaleData.customer_id = null
              retryRes = await supabase.from('sales').insert([cleanSaleData]).select().single()
            }
            sale = retryRes.data
            saleError = retryRes.error
          }

          // A network failure can hide a successful insert response. Resolve by
          // the sale idempotency key before creating a local queued duplicate.
          if (saleError && saleData.idempotency_key) {
            const existing = await supabase.from('sales').select('*')
              .eq('idempotency_key', saleData.idempotency_key).maybeSingle()
            if (!existing.error && existing.data) {
              sale = existing.data
              saleError = null
            }
          }

          if (saleError) throw saleError
          finalSale = sale

          const items = cart.map(i => ({
            sale_id: sale.id,
            product_id: i.phone_id ? null : toIntOrNull(i.id),
            phone_id: i.phone_id || null,
            product_name: i.name,
            quantity: i.qty,
            price: i.custom_price,
            unit_price: i.custom_price,
            cost_price: i.cost_price || 0,
            subtotal: i.custom_price * i.qty,
            line_total: i.custom_price * i.qty,
            returned_qty: 0,
            imei_snapshot: (i.item_type === 'phone' || i.phone_id) ? {
              imei_1: i.imei_1,
              imei_2: i.imei_2,
              brand: i.brand,
              model: i.model,
              condition: i.condition,
              pta_status: i.pta_status,
              cost_price: Number(i.cost_price || 0),
              additional_costs: Number(i.additional_costs || 0)
            } : null
          }))
          const itemsRes = await supabase.from('sale_items').insert(items).select()
          resItems = itemsRes.data
          let itemsError = itemsRes.error
          if (itemsError) {
            const minimalItems = cart.map(i => ({
              sale_id: sale.id,
              product_id: i.phone_id ? null : toIntOrNull(i.id),
              phone_id: i.phone_id || null,
              product_name: i.name || null,
              quantity: i.qty,
              price: i.custom_price,
              unit_price: i.custom_price,
              cost_price: i.cost_price || 0,
              subtotal: i.custom_price * i.qty,
              line_total: i.custom_price * i.qty,
              returned_qty: 0
            }))
            const retryItems = await supabase.from('sale_items').insert(minimalItems).select()
            resItems = retryItems.data
            itemsError = retryItems.error
          }
          if (itemsError) throw itemsError
        }
        finalSale = sale

        // Mirror to local Dexie
        await db.sales.put(sale).catch(() => {})
        if (resItems) await db.sale_items.bulkPut(resItems).catch(() => {})

        // FIFO Batch Allocation for converted batch_tracked accessories
        let isBatchCostingActive = false
        try {
          const s = JSON.parse(localStorage.getItem(`shop_settings_${user?.shop_id}`) || '{}')
          isBatchCostingActive = Boolean(s.batch_costing_enabled)
        } catch (_) {}

        if (saleType === 'sale' && isBatchCostingActive && resItems && resItems.length > 0) {
          for (const item of cart) {
            if (!item.phone_id && item.inventory_mode === 'batch_tracked') {
              const matchedLine = resItems.find(ri => String(ri.product_id) === String(item.id))
              if (matchedLine?.id) {
                try {
                  await supabase.rpc('allocate_sale_line_fifo', {
                    p_sale_item_id: matchedLine.id,
                    p_product_id: Number(item.id),
                    p_quantity: Number(item.qty || 1)
                  })
                } catch (allocErr) {
                  console.warn('FIFO allocation warning for item ' + item.id, allocErr)
                }
              }
            }
          }
        }

        if (saleType === 'sale' && savedAtomically) {
          // The database already changed stock, phones and the balance
          if (!atomic.replay) {
            for (const item of cart) {
              if (item.phone_id) {
                if (db.phones) await db.phones.update(item.phone_id, { status: 'sold', sale_price: parseFloat(item.custom_price) || 0, sold_at: new Date().toISOString() }).catch(() => {})
              } else if (toIntOrNull(item.id) !== null && String(toIntOrNull(item.id)) === String(item.id)) {
                await applyLocalDelta('products', item.id, ['stock_quantity'], -(Number(item.qty) || 0))
              } else {
                // Product created offline and not synced yet: queue its stock change
                await adjustProductStock(item.id, -(Number(item.qty) || 0))
              }
            }
            if (atomicBalance !== 0 && sale?.customer_id) {
              await applyLocalDelta('customers', sale.customer_id, ['outstanding_balance', 'balance'], atomicBalance)
            }
          }
          setPhones(prev => prev.filter(p => !cart.some(c => c.phone_id === p.id)))
          setProducts(prev => prev.map(p => {
            const sold = cart.find(c => c.id === p.id && !c.phone_id)
            if (sold) {
              return { ...p, stock_quantity: Math.max(0, (Number(p.stock_quantity) || 0) - (Number(sold.qty) || 0)) }
            }
            return p
          }))
        } else if (saleType === 'sale') {
          // Phones first: if one was sold elsewhere a moment ago, undo this sale
          const markedPhoneIds = []
          for (const item of cart) {
            if (!item.phone_id) continue
            const phoneRes = await markPhoneSold(item.phone_id, parseFloat(item.custom_price) || 0)
            if (!phoneRes.ok) {
              if (markedPhoneIds.length > 0) {
                // Put back the phones this sale already marked
                const { error: undoErr } = await supabase.from('phones')
                  .update({ status: 'in_stock', sold_at: null }).in('id', markedPhoneIds)
                if (undoErr) console.error('POS: could not return phones to stock:', markedPhoneIds, undoErr)
                for (const pid of markedPhoneIds) {
                  if (db.phones) await db.phones.update(pid, { status: 'in_stock', sold_at: null }).catch(() => {})
                }
              }
              const conflict = new Error(phoneRes.error || 'Phone could not be marked sold')
              // A network failure goes to the offline queue as usual; a refusal stops the sale
              conflict.inventoryConflict = !/fetch|network|load failed|timeout|connection/i.test(conflict.message)
              throw conflict
            }
            markedPhoneIds.push(item.phone_id)
          }
          const stockProblems = []
          for (const item of cart) {
            if (item.phone_id) continue
            const res = await adjustProductStock(item.id, -(Number(item.qty) || 0))
            if (!res.ok) stockProblems.push(`${item.name || item.id}: ${res.error}`)
          }
          if (stockProblems.length > 0) {
            console.error('POS: stock not updated for', stockProblems)
            notify(`Sale saved, but stock could not be updated for:\n${stockProblems.join('\n')}\n\nPlease correct these in Inventory.`)
          }
          setPhones(prev => prev.filter(p => !cart.some(c => c.phone_id === p.id)))
          setProducts(prev => prev.map(p => {
            const sold = cart.find(c => c.id === p.id && !c.phone_id)
            if (sold) {
              return { ...p, stock_quantity: Math.max(0, (Number(p.stock_quantity) || 0) - (Number(sold.qty) || 0)) }
            }
            return p
          }))

          if (customerId) {
            const actualPaidToBill = Math.min(total, totalPaid)
            const balanceIncrease = total - actualPaidToBill
            if (balanceIncrease !== 0) {
              const balRes = await adjustCustomerBalance(customerId, balanceIncrease)
              if (!balRes.ok) {
                console.error('POS: customer balance not updated:', balRes.error)
                notify(`Sale saved, but the customer's balance could not be updated (${balRes.error}). Please add Rs ${balanceIncrease} to their account manually.`)
              }
            }
          }
        }
      }
    } catch (error) {
      console.warn('POS: Cloud sale creation encountered an issue (' + (error?.message || error) + ').', error)
      // If the header was already committed, prove it was removed before
      // falling back to a queued local sale. Otherwise a later sync could
      // create a second copy of the sale after the line write failed.
      if (finalSale?.id && navigator.onLine) {
        try {
          const rollback = await supabase.from('sales').delete().eq('id', finalSale.id).select('id').maybeSingle()
          if (rollback.error || !rollback.data) {
            notify('The sale could not be completed or safely rolled back. Check the sales list before retrying to avoid a duplicate.')
            setSaving(false)
            return
          }
          finalSale = null
        } catch (_) {
          notify('The sale could not be safely rolled back. Check the sales list before retrying to avoid a duplicate.')
          setSaving(false)
          return
        }
      }
      if (error?.inventoryConflict) {
        notify(`⚠️ Sale Nahi Ho Saki: ${error.message}. Refresh and try again.`)
        setSaving(false)
        return
      }
      // 3. RESILIENT OFFLINE FALLBACK (Always guarantees sale completion)
      const offlineId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
        ? crypto.randomUUID()
        : (Date.now() + '-' + Math.random().toString(36).substring(2))
      const offlineSaleData = { ...saleData, id: offlineId }
      finalSale = offlineSaleData

      try {
        await db.sales.add(offlineSaleData)
        await addToSyncQueue('sales', 'INSERT', offlineSaleData)
      } catch (dbErr) {
        console.warn('Dexie sales put error:', dbErr)
      }

      const items = cart.map(i => ({
        id: (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
          ? crypto.randomUUID()
          : (Date.now() + '-' + Math.random().toString(36).substring(2)),
        sale_id: offlineId,
        product_id: i.phone_id ? null : i.id,
        phone_id: i.phone_id || null,
        product_name: i.name,
        quantity: i.qty,
        price: i.custom_price,
        unit_price: i.custom_price,
        cost_price: i.cost_price || 0,
        subtotal: i.custom_price * i.qty,
        line_total: i.custom_price * i.qty,
        returned_qty: 0,
        imei_snapshot: (i.item_type === 'phone' || i.phone_id) ? {
            imei_1: i.imei_1,
            imei_2: i.imei_2,
            brand: i.brand,
            model: i.model,
            condition: i.condition,
            pta_status: i.pta_status,
            cost_price: Number(i.cost_price || 0),
            additional_costs: Number(i.additional_costs || 0)
          } : null
      }))

      try {
        await db.sale_items.bulkPut(items)
        await addToSyncQueue('sale_items', 'INSERT', items)
      } catch (dbErr) {
        console.warn('Dexie sale_items put error:', dbErr)
      }

      if (saleType === 'sale') {
        for (const item of cart) {
          if (item.phone_id) {
            await queuePhoneSold(item.phone_id, parseFloat(item.custom_price) || 0).catch(() => {})
          } else {
            await adjustProductStock(item.id, -(Number(item.qty) || 0), { queueOnly: true }).catch(() => {})
          }
        }
        setPhones(prev => prev.filter(p => !cart.some(c => c.phone_id === p.id)))

        if (customerId) {
          const actualPaidToBill = Math.min(total, totalPaid)
          const balanceIncrease = total - actualPaidToBill
          if (balanceIncrease !== 0) {
            await adjustCustomerBalance(customerId, balanceIncrease, { queueOnly: true }).catch(() => {})
          }
        }
      }
      setQueueToast('Offline/Sync Mode: Sale completed locally & queued to sync 🔄')
    }

    // Auto-credit sale proceeds into bank or cash account
    if (finalSale && saleType === 'sale' && totalPaid > 0) {
      recordSaleToAccounts({
        shopId: saleData.shop_id,
        saleId: finalSale.id,
        paymentType: saleData.payment_type,
        paymentMethod: saleData.payment_method,
        paymentDetails: appliedPayments,
        totalPaid: totalPaid,
        accountId: chosenAccountId,
        description: `POS Sale #${finalSale.id}${customerId ? '' : (walkInName ? ` - ${walkInName}` : '')}`
      }).then(() => {
        fetchShopAccounts()
      }).catch(accErr => console.warn('Account settlement credit warning:', accErr))
    }

    // 4. GUARANTEED RECEIPT DIALOG DISPLAY
    const customer = customers.find(c => String(c.id) === String(customerId))
    const tendered = receivedAmount !== '' ? Number(receivedAmount) : tenderedTotal
    const changeDueVal = (tendered > total && paymentType === 'cash') ? (tendered - total) : 0

    setLastReceipt({
      sale: finalSale,
      items: [...cart],
      customer,
      walkInName: customerId ? null : (walkInName || 'Walk-in Customer'),
      subtotal,
      totalDiscount,
      total,
      paymentType,
      receivedAmount: tendered,
      changeDue: changeDueVal,
      totalProfit,
      isQuotation: saleType === 'quotation'
    })

    // Auto-enqueue WhatsApp receipt for mobile outbox (sold phones only)
    const containsPhone = cart.some(i => i.is_phone || i.phone_id || (i.category_name && i.category_name.toLowerCase().includes('phone')) || i.imei_1 || i.imei)
    if (customer?.phone && containsPhone) {
      try {
        const sid = user?.shop_id || 1
        const shopInfo = {
          id: sid,
          shop_id: sid,
          name: form.name || (sid ? localStorage.getItem(`shop_name_${sid}`) : null) || 'EdgeX POS Store',
          phone: form.phone || user?.phone || '',
          address: form.address || '',
          wa_bill_template: (form.wa_bill_template && !isLegacyEnglishInvoiceTemplate(form.wa_bill_template))
            ? form.wa_bill_template
            : DEFAULT_PROFESSIONAL_INVOICE_TEMPLATE,
          warranty_terms: (sid ? localStorage.getItem(`shop_warranty_${sid}`) : null) || form.warranty_terms || getShopWarrantyTerms(sid)
        }
        // Only a server-confirmed (or about-to-sync offline) token may become a link.
        const token = normalizeInvoiceToken(finalSale?.invoice_token)
        const publicInvoiceNo = token ? `INV-${token}` : (finalSale?.id ? `INV-${finalSale.id}` : null)
        const saleWithToken = { ...finalSale, invoice_token: token, invoice_number: token ? publicInvoiceNo : null }
        const msgText = buildPhoneSaleReceiptText({
          sale: saleWithToken,
          customer,
          items: cart,
          shopInfo,
          language: 'urdu'
        })
        enqueueWhatsAppMessage({
          shop_id: sid,
          recipient_name: customer.name || walkInName || 'Customer',
          recipient_phone: customer.phone,
          message_type: 'phone_sale_receipt',
          reference_id: publicInvoiceNo,
          reference_data: {
            total,
            paid: tendered,
            change: changeDueVal,
            items_count: cart.length,
            has_phone: true,
            invoice_token: token,
            invoice_number: publicInvoiceNo,
            sale_id: finalSale?.id
          },
          message_text: msgText,
          created_by: user?.id
        }).then(() => {
          setQueuedForMobile(true)
        }).catch(err => console.warn('Auto queue whatsapp receipt:', err))
      } catch (waErr) {
        console.warn('Auto queue error:', waErr)
      }
    } else {
      setQueuedForMobile(false)
    }

    // Auto print for quotation
    if (saleType === 'quotation') {
      try {
        printHTML(buildReceiptHTML({
          sale: finalSale, items: cart, customer, subtotal, totalDiscount, total, paymentType
        }, true))
      } catch (prErr) {
        console.warn('Auto print quotation error:', prErr)
      }
    }

    // Safely record audit log without blocking UI
    try {
      recordAuditLog(
        saleType === 'quotation' ? 'CREATE_QUOTATION' : 'PROCESS_SALE',
        'sales',
        finalSale?.id || 'local',
        {
          total,
          items_count: cart.length,
          payment_type: paymentType,
          customer: customerId ? customers.find(c => c.id === customerId)?.name : walkInName
        },
        user?.id,
        user?.shop_id
      )
    } catch (_) {}

    clearCart()
    setShowTenderSheet(false)
    fetchAll()
    setSaving(false)
  }

  const handleQueueWhatsAppInvoice = async (language = 'urdu', openDesktop = false) => {
    if (!lastReceipt) return
    const hasPhone = (lastReceipt.items || []).some(i => i.is_phone || i.phone_id || (i.category_name && i.category_name.toLowerCase().includes('phone')) || i.imei_1 || i.imei)

    let customerPhone = lastReceipt.customer?.phone || ''
    let customerName = lastReceipt.customer?.name || lastReceipt.walkInName || 'Customer'
    if (!customerPhone) {
      const input = window.prompt('Customer WhatsApp number (e.g. 03001234567):', '')
      if (!input || !input.trim()) return
      customerPhone = input.trim()
    }
    // Keep the bill in step with who it was sent to (walk-in sales have no customer row)
    persistSaleCustomerDetails(lastReceipt.sale?.id, { name: customerName, phone: customerPhone })

    const sid = user?.shop_id || 1
    const shopInfo = {
      id: sid,
      shop_id: sid,
      name: form.name || (sid ? localStorage.getItem(`shop_name_${sid}`) : null) || 'EdgeX POS Store',
      phone: form.phone || user?.phone || '',
      address: form.address || '',
      wa_bill_template: (form.wa_bill_template && !isLegacyEnglishInvoiceTemplate(form.wa_bill_template))
        ? form.wa_bill_template
        : DEFAULT_PROFESSIONAL_INVOICE_TEMPLATE,
      warranty_terms: (sid ? localStorage.getItem(`shop_warranty_${sid}`) : null) || form.warranty_terms || getShopWarrantyTerms(sid)
    }

    // Generate invoice text using custom template or professional defaults with warranty
    const token = normalizeInvoiceToken(lastReceipt.sale?.invoice_token)
    const publicInvoiceNo = token ? `INV-${token}` : (lastReceipt.sale?.id ? `INV-${lastReceipt.sale.id}` : null)
    const saleWithToken = {
      ...(lastReceipt.sale || lastReceipt),
      invoice_token: token,
      invoice_number: token ? publicInvoiceNo : null
    }
    const msg = buildPhoneSaleReceiptText({
      sale: saleWithToken,
      customer: { ...(lastReceipt.customer || {}), name: customerName, phone: customerPhone },
      items: lastReceipt.items || [],
      shopInfo,
      language: language || 'urdu'
    })

    if (!hasPhone) {
      if (openDesktop) {
        const cleanedPhone = cleanPhoneNumber(customerPhone)
        const url = buildWhatsAppUrl(cleanedPhone, msg)
        window.open(url, '_blank')
        return
      }
      notify('WhatsApp Outbox is for sold phones only.')
      return
    }

    await enqueueWhatsAppMessage({
      shop_id: sid,
      recipient_name: customerName,
      recipient_phone: customerPhone,
      message_type: 'phone_sale_receipt',
      reference_id: publicInvoiceNo,
      reference_data: {
        total: lastReceipt.total,
        paid: lastReceipt.receivedAmount,
        change: lastReceipt.changeDue,
        items_count: (lastReceipt.items || []).length,
        has_phone: true,
        invoice_token: token,
        invoice_number: publicInvoiceNo,
        sale_id: lastReceipt.sale?.id
      },
      message_text: msg,
      created_by: user?.id
    })

    setQueuedForMobile(true)
    setQueueToast('✅ Added to Mobile WhatsApp Outbox! Send from your phone anytime 📲')
    setTimeout(() => setQueueToast(''), 4000)

    if (openDesktop) {
      const cleanedPhone = cleanPhoneNumber(customerPhone)
      const url = buildWhatsAppUrl(cleanedPhone, msg)
      window.open(url, '_blank')
    }
  }

  const handleSendWhatsAppInvoice = (language = 'urdu') => {
    handleQueueWhatsAppInvoice(language, false)
  }

  const handleSearchQuotation = async () => {
    if (!quotationIdInput) return
    let qId = quotationIdInput.trim()

    const loadSaleToCart = (sale) => {
      const items = sale.sale_items.map(si => {
        if (si.phone_id) {
          const ph = phones.find(p => p.id === si.phone_id)
          return {
            ...(ph || {}),
            id: `phone-${si.phone_id}`,
            phone_id: si.phone_id,
            item_type: 'phone',
            name: si.product_name,
            qty: si.quantity || 1,
            custom_price: si.unit_price,
            cost_price: si.cost_price || 0
          }
        }
        const prod = products.find(p => p.id === si.product_id)
        return {
          ...prod,
          id: si.product_id,
          name: si.product_name,
          qty: si.quantity,
          custom_price: si.unit_price,
          cost_price: si.cost_price
        }
      })

      setCart(items)
      setCustomerId(sale.customer_id || '')
      setWalkInName(sale.customer_name || '')
      setSaleType('sale') // Switch to sale mode
      setShowQuotationSearch(false)
      setQuotationIdInput('')
    }

    // Support searching with 'QT-' prefix or just the last 8 chars
    if (qId.startsWith('QT-')) qId = qId.replace('QT-', '')

    const query = supabase
      .from('sales')
      .select('*, sale_items(*)')
      .eq('shop_id', user.shop_id)
      .eq('sale_type', 'quotation')

    // If it's a number, try exact match first for performance
    if (!isNaN(qId)) {
      const { data, error } = await query.eq('id', parseInt(qId)).maybeSingle()
      if (data) {
        loadSaleToCart(data)
        return
      }
    }

    // Fallback: search by partial match. Since ID is integer, we need to cast (if DB allows)
    // or just search with exact if qId is long enough.
    // Most users will enter the full number if it's an integer.
    const { data: sale, error } = await query
      .filter('id', 'raw', `"id"::text ilike '%${qId}'`)
      .single()

    if (error || !sale) {
      notify('Quotation not found. Check the number.')
      return
    }

    loadSaleToCart(sale)
  }

  const printReceipt = () => {
    printHTML(buildReceiptHTML(lastReceipt, false))
  }

  const printQuotation = () => {
    const customer = customers.find(c => String(c.id) === String(customerId))
    // Same figures as the cart shows (percent discounts included, never above the subtotal)
    const sub = subtotal
    const disc = totalDiscount
    const tot = total
    const fakeSale = { id: Date.now(), created_at: new Date().toISOString(), created_by: user?.username || 'Staff', payment_type: paymentType, payment_details: null, paid_amount: tot }
    printHTML(buildReceiptHTML({ sale: fakeSale, items: cart, customer, subtotal: sub, totalDiscount: disc, total: tot, paymentType }, true))
  }

  const waQuotation = async (e) => {
    const btn = e?.currentTarget
    if (btn) { btn.disabled = true; btn.textContent = '⏳...' }
    try {
      const customer = customers.find(c => String(c.id) === String(customerId))
      // Same figures as the cart shows (percent discounts included, never above the subtotal)
      const sub = subtotal
      const disc = totalDiscount
      const tot = total
      const fakeSale = { id: Date.now(), created_at: new Date().toISOString(), created_by: user?.username || 'Staff', payment_type: paymentType, payment_details: null, paid_amount: tot }
      const quotationReceipt = { sale: fakeSale, items: cart, customer, subtotal: sub, totalDiscount: disc, total: tot, paymentType, isQuotation: true, shop_id: user?.shop_id }
      const html = buildReceiptHTML(quotationReceipt, true)
      const pdfBlob = await generateBillPDF(html, quotationReceipt)

      let formattedPhone = ''
      if (customer?.phone) {
        const ph = customer.phone.replace(/[^0-9]/g, '')
        formattedPhone = ph.startsWith('03') ? '92' + ph.substring(1) : ph.length === 10 ? '92' + ph : ph
      }

      const msg = `${form.name || 'Shop'} — Quotation\nTotal: Rs. ${tot.toFixed(0)}\n${customer ? 'Customer: ' + customer.name : walkInName ? 'Customer: ' + walkInName : ''}`
      await shareOrDownloadPDF(pdfBlob, `quotation-${String(fakeSale.id).slice(-8)}.pdf`, formattedPhone || null, msg)
    } catch (err) {
      console.error('Quotation PDF failed:', err)
      notify('Could not generate PDF quotation.')
    } finally {
      if (btn) { btn.disabled = false; btn.innerHTML = '💬' }
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Upper Main Workspace (Catalog on Left + Cart on Right) */}
      <div className="flex-1 flex min-h-0 flex-col gap-3 overflow-hidden md:flex-row pb-1">

        {/* LEFT: Products */}
        <div className="flex-1 flex flex-col gap-3 min-w-0 min-h-0">

        {/* Sale / Quotation / Exchange toggle */}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-6">
          <button onClick={() => setSaleType('sale')}
            className={`flex-1 py-2 rounded-lg font-semibold text-sm transition ${saleType === 'sale' ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 border'}`}>
            🧾 Sale
          </button>
          <Link
            to="/exchange"
            className="flex-1 py-2 bg-purple-50 hover:bg-purple-100 dark:bg-purple-950/30 text-purple-700 dark:text-purple-300 rounded-lg font-semibold text-sm border border-purple-200 dark:border-purple-800 transition-transform duration-150 ease-out motion-safe:active:scale-[0.96] motion-reduce:transform-none flex items-center justify-center gap-1"
          >
            🔄 Exchange
          </Link>
          <button onClick={() => setSaleType('quotation')}
            className={`flex-1 py-2 rounded-lg font-semibold text-sm transition ${saleType === 'quotation' ? 'bg-purple-600 text-white' : 'bg-white text-gray-600 border'}`}>
            📄 Quotation
          </button>
          <button onClick={() => setShowQuotationSearch(true)}
            className="flex-1 py-2 bg-gray-100 hover:bg-gray-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-gray-700 dark:text-gray-200 rounded-lg font-semibold text-sm border border-transparent transition-transform duration-150 ease-out motion-safe:active:scale-[0.96] motion-reduce:transform-none">
            🔍 Search Quotation
          </button>
          <button onClick={() => setBarcodeMode(b => !b)}
            className={`flex-1 py-2 rounded-lg font-semibold text-sm transition-transform duration-150 ease-out motion-safe:active:scale-[0.96] motion-reduce:transform-none border ${barcodeMode ? 'bg-green-500 text-white border-green-500 shadow-xs' : 'bg-white dark:bg-slate-900 text-gray-600 dark:text-gray-300 border-gray-200 dark:border-slate-800 hover:bg-green-50 dark:hover:bg-green-950/20 hover:border-green-300'}`}>
            📷 {barcodeMode ? 'Scanning...' : 'Barcode Scan'}
          </button>
          <button
            type="button"
            onClick={() => setShowCashSessionModal(true)}
            className={`flex-1 py-2 rounded-lg font-semibold text-sm transition-transform duration-150 ease-out motion-safe:active:scale-[0.96] motion-reduce:transform-none border flex items-center justify-center gap-1.5 ${
              activeCashSession
                ? 'bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800 hover:bg-emerald-100'
                : 'bg-white dark:bg-slate-900 text-gray-600 dark:text-gray-300 border-gray-200 dark:border-slate-800 hover:bg-gray-50 dark:hover:bg-slate-800/60'
            }`}
            title="Cash Register & Shift Drawer"
          >
            <span>💵</span>
            <span className="truncate">{activeCashSession ? 'Drawer Open' : 'Register'}</span>
          </button>
        </div>

        {/* Barcode Scanner Input */}
        {barcodeMode && (
          <form onSubmit={handleBarcodeSubmit} className="flex gap-2 items-center bg-green-50 border-2 border-green-400 rounded-xl px-3 py-2">
            <span className="text-green-600 text-lg">📷</span>
            <input aria-label="Scan barcode or type SKU Enter"
              ref={barcodeRef}
              type="text"
              value={barcodeInput}
              onChange={e => setBarcodeInput(e.target.value)}
              placeholder="Scan barcode or type SKU → Enter"
              className="flex-1 bg-transparent outline-none text-sm font-mono text-green-800 placeholder-green-400"
              autoComplete="off"
            />
            <button type="button" onClick={() => { setCameraScanError(''); setShowCameraScanner(true) }} className="min-h-10 shrink-0 rounded-lg border border-green-300 bg-white px-3 text-sm font-bold text-green-700 hover:bg-green-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-green-600">
              📷 Camera
            </button>
            <button type="submit" className="min-h-10 shrink-0 rounded-lg bg-green-500 px-3 text-sm font-bold text-white hover:bg-green-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-green-700">Add</button>
            <button type="button" onClick={() => { setBarcodeMode(false); setBarcodeInput('') }} className="min-h-10 shrink-0 px-2 text-sm font-bold text-green-700 hover:text-red-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-green-600">✕ Exit</button>
          </form>
        )}

        {showCameraScanner && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-3 sm:p-5" role="dialog" aria-modal="true" aria-labelledby="pos-imei-camera-title">
            <div className="w-full max-w-xl overflow-hidden rounded-2xl border border-white/10 bg-white p-4 shadow-2xl dark:bg-slate-900 sm:p-5">
              <div className="mb-3 flex items-center justify-between gap-3">
                <div>
                  <h2 id="pos-imei-camera-title" className="text-base font-bold text-gray-900 dark:text-white">Scan phone IMEI</h2>
                  <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">Hold the IMEI barcode steady inside the frame.</p>
                </div>
                <button type="button" aria-label="Close camera scanner" data-dialog-close onClick={() => setShowCameraScanner(false)} className="min-h-10 min-w-10 rounded-full bg-gray-100 text-lg font-bold text-gray-700 hover:bg-gray-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 dark:bg-slate-800 dark:text-white dark:hover:bg-slate-700">✕</button>
              </div>

              <div className="aspect-video overflow-hidden rounded-xl bg-black">
                <video ref={cameraVideoRef} autoPlay muted playsInline aria-label="Live camera view for scanning an IMEI barcode" className="h-full w-full object-cover" />
              </div>
              <p className={`mt-3 min-h-10 text-sm ${cameraScanError ? 'font-semibold text-red-600 dark:text-red-400' : 'text-gray-700 dark:text-gray-200'}`} role={cameraScanError ? 'alert' : 'status'} aria-live="polite">
                {cameraScanError || cameraScanStatus}
              </p>
              <div className="mt-2 flex justify-end">
                <button type="button" data-dialog-close onClick={() => setShowCameraScanner(false)} className="min-h-10 rounded-lg border border-gray-300 px-4 text-sm font-semibold text-gray-700 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 dark:border-slate-700 dark:text-gray-200 dark:hover:bg-slate-800">Close camera</button>
              </div>
            </div>
          </div>
        )}

        {/* Search + Filters */}
        <div className="flex gap-2 flex-wrap">
          <input aria-label="Search products / brand (F2)"
            ref={searchInputRef}
            type="text"
            placeholder="🔍 Search products / brand (F2)..."
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="flex-1 px-3 py-2 border rounded-lg text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 min-w-0 shadow-sm"
          />
          <select aria-label="Categories filter" value={selectedCategory} onChange={e => setSelectedCategory(e.target.value)}
            className="px-3 py-2 border rounded-lg text-sm bg-white focus:outline-none shadow-sm">
            <option value="">All Categories</option>
            {posCategories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select aria-label="Brands filter" value={selectedBrand} onChange={e => setSelectedBrand(e.target.value)}
            className="px-3 py-2 border rounded-lg text-sm bg-white focus:outline-none shadow-sm">
            <option value="">All Brands</option>
            {displayBrands.map(bName => <option key={bName} value={bName}>{bName}</option>)}
          </select>
          {selectedBrand && (
            <button onClick={() => setShowBrandDiscount(true)}
              className="px-3 py-2 bg-orange-500 hover:bg-orange-600 text-white rounded-lg text-sm transition-transform duration-150 ease-out motion-safe:active:scale-[0.96] motion-reduce:transform-none whitespace-nowrap shadow-sm">
              % Brand Discount
            </button>
          )}
        </div>

        {/* Catalog Tab Switcher: All | Accessories | Mobile Phones (hidden when the shop sells only one category) */}
        {!scopeSingle && (
        <div className="flex gap-1.5 border-b border-gray-200 dark:border-slate-800 pb-1 shrink-0 overflow-x-auto">
          <button
            type="button"
            onClick={() => setCatalogTab('all')}
            className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-transform duration-150 ease-out motion-safe:active:scale-[0.96] motion-reduce:transform-none whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${catalogTab === 'all' ? 'bg-blue-600 text-white shadow-xs' : 'bg-white dark:bg-slate-900 text-gray-600 dark:text-gray-300 border border-gray-200 dark:border-slate-800 hover:bg-gray-50 dark:hover:bg-slate-800/60'}`}
          >
            All Items ({filtered.length + filteredPhones.length})
          </button>
          <button
            type="button"
            onClick={() => setCatalogTab('products')}
            className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-transform duration-150 ease-out motion-safe:active:scale-[0.96] motion-reduce:transform-none whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${catalogTab === 'products' ? 'bg-blue-600 text-white shadow-xs' : 'bg-white dark:bg-slate-900 text-gray-600 dark:text-gray-300 border border-gray-200 dark:border-slate-800 hover:bg-gray-50 dark:hover:bg-slate-800/60'}`}
          >
            📦 Accessories ({filtered.length})
          </button>
          <button
            type="button"
            onClick={() => setCatalogTab('phones')}
            className={`px-3 py-1.5 text-xs font-bold rounded-lg transition-transform duration-150 ease-out motion-safe:active:scale-[0.96] motion-reduce:transform-none whitespace-nowrap flex items-center gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${catalogTab === 'phones' ? 'bg-emerald-600 text-white shadow-xs' : 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60 hover:bg-emerald-100 dark:hover:bg-emerald-900/50'}`}
          >
            <span>📱 Mobile Phones</span>
            <span className={`text-xs px-1.5 py-0.2 rounded-full font-black ${catalogTab === 'phones' ? 'bg-white/25 text-white' : 'bg-emerald-200/80 dark:bg-emerald-800/80 text-emerald-900 dark:text-emerald-100'}`}>
              {filteredPhones.length}
            </span>
          </button>
        </div>
        )}

        {/* Product & Phone Grid - High-Visibility Responsive Grid */}
        <div className="grid grid-cols-2 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-3 overflow-y-auto flex-1 min-h-0 content-start pb-24 md:pb-0 custom-scrollbar">
          {catalogTab !== 'products' && filteredPhones.map(phone => {
            const isPhoneInCart = cart.some(i => i.phone_id === phone.id)
            return (
              <div
                key={`phone-card-${phone.id}`}
                onClick={() => addPhoneToCart(phone)}
                className={`pos-product-card group rounded-2xl shadow-xs hover:shadow-md p-3 text-left transition-all duration-150 ease-out motion-safe:active:scale-[0.98] motion-reduce:transform-none border cursor-pointer flex flex-col justify-between select-none relative border-t-4 border-t-emerald-500 ${
                  isPhoneInCart
                    ? 'border-emerald-400 bg-emerald-50/40 dark:bg-emerald-950/30 dark:border-emerald-600'
                    : 'bg-white dark:bg-[#1c1c1e] border-gray-200/80 dark:border-[#38383a] hover:border-emerald-500 hover:bg-emerald-50/20 dark:hover:bg-emerald-950/20'
                }`}
              >
                {/* Row 1: Brand & Model */}
                <div className="w-full mb-1">
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-xs font-black uppercase text-emerald-700 dark:text-emerald-300 bg-emerald-100 dark:bg-emerald-900/50 px-1.5 py-0.5 rounded-md">
                      📱 Phone
                    </span>
                    <span className="text-xs font-bold text-gray-500 dark:text-gray-400 capitalize">
                      {phone.condition || 'Used'}
                    </span>
                  </div>
                  <h3 className="font-bold text-gray-900 dark:text-[#f5f5f7] text-xs sm:text-sm leading-snug break-words mt-1">
                    {phone.brand} {phone.model}
                  </h3>
                  <div className="text-xs text-gray-500 dark:text-gray-400 flex gap-1 mt-0.5">
                    {phone.storage && <span>{phone.storage}</span>}
                    {phone.color && <span>· {phone.color}</span>}
                  </div>
                </div>

                {/* Row 2: Price & PTA Status */}
                <div className="flex items-center justify-between gap-1 mb-1.5 pt-1 border-t border-gray-100/70 dark:border-white/10">
                  <span className="font-black text-sm sm:text-base text-emerald-600 dark:text-emerald-400 tracking-tight">
                    Rs. {Number(phone.sale_price).toLocaleString()}
                  </span>
                  <span className={`text-xs font-bold px-1.5 py-0.5 rounded-md border uppercase ${
                    phone.pta_status === 'approved'
                      ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                      : 'bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                  }`}>
                    {phone.pta_status || 'PTA'}
                  </span>
                </div>

                {/* Row 3: IMEI snippet & Masked/Visible Cost */}
                <div className="flex items-center justify-between pt-1 border-t border-gray-100 dark:border-white/10 mt-0.5 text-xs">
                  <span className="font-mono text-gray-600 dark:text-gray-400 truncate max-w-[130px]" title={`IMEI 1: ${phone.imei_1}`}>
                    SN: {String(phone.imei_1).slice(-6)}
                  </span>
                  {isPrivileged ? (
                    <span className="text-gray-500 dark:text-gray-500">Cost: Rs.{phone.cost_price}</span>
                  ) : (
                    <span className="text-gray-300 dark:text-gray-600">Cost: ***</span>
                  )}
                </div>
              </div>
            )
          })}

          {catalogTab !== 'phones' && filtered.map(p => {
            const isOutOfStock = Number(p.stock_quantity) <= 0
            const isLowStock = !isOutOfStock && Number(p.stock_quantity) <= (p.low_stock_threshold || 5)
            const catName = categoryNameMap[String(p.category_id)] || p.categories?.name || ''
            const catStyle = getCategoryColor(catName)

            return (
              <div
                key={p.id}
                onClick={() => { addToCart(p, parseFloat(cardQtys[p.id]) || 1); setCardQtys(prev => ({ ...prev, [p.id]: '' })) }}
                className={`pos-product-card group rounded-2xl shadow-xs hover:shadow-md p-3 text-left transition-all duration-150 ease-out motion-safe:active:scale-[0.98] motion-reduce:transform-none border cursor-pointer flex flex-col justify-between select-none relative border-t-4 ${catStyle.border} ${
                  isOutOfStock
                    ? 'border-red-200 dark:border-red-900/50 bg-red-50/20 dark:bg-red-950/20 opacity-80'
                    : isLowStock
                      ? 'border-amber-200 dark:border-amber-900/50 bg-amber-50/15 dark:bg-amber-950/20 hover:border-amber-400'
                      : 'bg-white dark:bg-[#1c1c1e] border-gray-200/80 dark:border-[#38383a] hover:border-blue-500 hover:bg-blue-50/30 dark:hover:bg-blue-950/20'
                }`}
              >
                {/* Row 1: Dedicated Product Name (100% visible, multi-line wrapping allowed) */}
                <div className="w-full mb-1">
                  <h3 className="font-bold text-gray-900 dark:text-[#f5f5f7] text-xs sm:text-sm leading-snug break-words w-full" title={p.name}>
                    {p.name}
                  </h3>
                </div>

                {/* Row 2: Separate Price Line & Category / Brand / Stock Status Badges */}
                <div className="flex items-center justify-between gap-1 mb-1.5 pt-1 border-t border-gray-100/70 dark:border-white/10">
                  <span className="font-black text-sm sm:text-base text-blue-600 dark:text-blue-400 tracking-tight">
                    Rs. {Number(p.sale_price).toLocaleString()}
                  </span>

                  <div className="flex items-center gap-1 shrink-0">
                    {catName && (
                      <span className={`text-xs font-bold px-1.5 py-0.5 rounded-md border truncate max-w-[75px] ${catStyle.pill}`} title={catName}>
                        {catName}
                      </span>
                    )}
                    {p.brand && (
                      <span className="text-xs font-semibold text-slate-500 dark:text-slate-400 bg-slate-100 dark:bg-slate-800/80 px-1.5 py-0.5 rounded-md border border-slate-200/60 dark:border-slate-700/60 truncate max-w-[80px]">
                        {p.brand}
                      </span>
                    )}
                    {isOutOfStock ? (
                      <span className="text-xs font-black uppercase px-1.5 py-0.5 rounded-md bg-red-100 dark:bg-red-900/50 text-red-700 dark:text-red-300">
                        Out
                      </span>
                    ) : isLowStock ? (
                      <span className="text-xs font-black uppercase px-1.5 py-0.5 rounded-md bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300">
                        Low
                      </span>
                    ) : null}
                  </div>
                </div>

                {/* Row 3: Stock, Cost & Quick Qty Action */}
                <div className="flex items-center justify-between pt-1 border-t border-gray-100 dark:border-white/10 mt-0.5">
                  <div className="text-xs flex items-center gap-1 text-gray-500 dark:text-gray-400">
                    <span className={isOutOfStock ? 'text-red-600 dark:text-red-400 font-bold' : isLowStock ? 'text-amber-600 dark:text-amber-400 font-semibold' : 'text-gray-500 dark:text-gray-400'}>
                      Stock: <span className="font-semibold">{p.stock_quantity}</span>
                    </span>
                    {isPrivileged && p.cost_price != null && (
                      <span className="text-gray-500 dark:text-gray-500 text-xs hidden sm:inline">
                        · Cost: {p.cost_price}
                      </span>
                    )}
                  </div>

                  <div onClick={e => e.stopPropagation()} className="flex items-center gap-1 shrink-0">
                    <input aria-label="Qty"
                      type="number"
                      step="any"
                      min="0.001"
                      max={p.stock_quantity > 0 ? p.stock_quantity : undefined}
                      value={cardQtys[p.id] || ''}
                      onChange={e => setCardQtys(prev => ({ ...prev, [p.id]: e.target.value }))}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          e.stopPropagation();
                          addToCart(p, parseFloat(cardQtys[p.id]) || 1);
                          setCardQtys(prev => ({ ...prev, [p.id]: '' }))
                        }
                      }}
                      placeholder="Qty"
                      title="Custom quantity"
                      className="w-12 text-xs font-medium text-center border border-gray-200 dark:border-[#38383a] rounded-md px-1 py-0.5 outline-none focus:border-blue-500 bg-white dark:bg-[#2c2c2e] text-gray-900 dark:text-white"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        addToCart(p, parseFloat(cardQtys[p.id]) || 1);
                        setCardQtys(prev => ({ ...prev, [p.id]: '' }))
                      }}
                      title="Add to cart"
                      className="px-2 py-0.5 bg-blue-50 dark:bg-blue-900/30 hover:bg-blue-600 text-blue-600 dark:text-blue-400 hover:text-white rounded-md text-xs font-black transition-transform duration-150 ease-out border border-blue-200 dark:border-blue-800 hover:border-transparent motion-safe:active:scale-[0.96] motion-reduce:transform-none"
                    >
                      +
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {/* Mobile Cart Floating Badge */}
      {cart.length > 0 && (
        <button
          onClick={() => setShowMobileCart(true)}
          className="md:hidden fixed bottom-5 right-5 z-40 bg-blue-600 text-white rounded-full w-16 h-16 flex flex-col items-center justify-center shadow-2xl hover:bg-blue-700 transition active:scale-95"
        >
          <span className="text-lg">🛒</span>
          <span className="text-xs font-black">{cart.length}</span>
          <span className="absolute -top-1 -right-1 bg-red-500 text-white text-xs font-black w-6 h-6 rounded-full flex items-center justify-center">Rs.{total.toFixed(0)}</span>
        </button>
      )}

      {/* RIGHT: Cart — hidden on mobile, overlay when toggled */}
      {/* Mobile overlay backdrop */}
      {showMobileCart && (
        <div className="md:hidden fixed inset-0 bg-black/50 z-40" onClick={() => setShowMobileCart(false)} />
      )}
      <div className={`${showMobileCart ? 'fixed inset-x-2 top-2 bottom-2 z-50 flex max-h-[calc(100dvh-1rem)]' : 'hidden md:flex'} md:static md:w-96 lg:w-[410px] xl:w-[430px] flex-col gap-2 bg-gradient-to-b from-blue-50/95 via-sky-50/40 to-blue-50/80 rounded-2xl shadow-xl border-2 border-blue-200/90 dark:border-[#38383a] dark:from-[#1c1c1e] dark:via-[#252528] dark:to-[#1c1c1e] dark:text-[#f5f5f7] p-3 h-full min-h-0 overflow-hidden shrink-0`}>

        {/* Mobile close button */}
        <button
          type="button"
          onClick={() => setShowMobileCart(false)}
          aria-label="Close cart drawer"
          className="md:hidden self-end text-gray-500 hover:text-gray-700 dark:hover:text-gray-200 text-lg font-bold -mt-1 -mr-1 w-8 h-8 flex items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10 transition active:scale-95"
        >
          ✕
        </button>

        {/* Cart Header */}
        <div className="border-b border-blue-200/80 pb-2 shrink-0 flex justify-between items-center gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-black text-blue-950 tracking-tight flex items-center gap-1.5">
              <span>🛒 Cart</span>
              <span className="bg-blue-600 text-white text-xs font-black px-1.5 py-0.5 rounded-full">{cart.length}</span>
            </h2>
            {saleType === 'quotation' && <span className="text-purple-600 font-bold text-xs uppercase bg-purple-50 px-1.5 py-0.5 rounded border border-purple-200">Quotation</span>}
          </div>
          <div className="flex items-center gap-1.5">
            {/* Quick POS Layout Switcher */}
            <div className="hidden sm:flex items-center bg-white/90 p-0.5 rounded-lg border border-blue-200/80 text-xs font-bold shadow-2xs">
              <button
                type="button"
                onClick={() => switchPosLayout('two_stage')}
                title="Two-Stage Flow (Max Vertical Cart)"
                aria-label="Switch layout to 2-Stage mode"
                className={`px-1.5 py-0.5 rounded transition active:scale-95 ${posLayout === 'two_stage' ? 'bg-blue-600 text-white shadow-2xs font-black' : 'text-slate-600 hover:text-blue-900'}`}
              >
                ⚡ 2-Stage
              </button>
              <button
                type="button"
                onClick={() => switchPosLayout('bottom_dock')}
                title="Global Bottom Dock (Full-height Cart)"
                aria-label="Switch layout to Bottom Dock mode"
                className={`px-1.5 py-0.5 rounded transition active:scale-95 ${posLayout === 'bottom_dock' ? 'bg-blue-600 text-white shadow-2xs font-black' : 'text-slate-600 hover:text-blue-900'}`}
              >
                🖥️ Dock
              </button>
              <button
                type="button"
                onClick={() => switchPosLayout('compact_dock')}
                title="Compact Sidebar"
                aria-label="Switch layout to Compact Sidebar mode"
                className={`px-1.5 py-0.5 rounded transition active:scale-95 ${posLayout === 'compact_dock' ? 'bg-blue-600 text-white shadow-2xs font-black' : 'text-slate-600 hover:text-blue-900'}`}
              >
                📱 Side
              </button>
            </div>

            {heldCarts.length > 0 && (
              <button
                onClick={() => setShowHeldCarts(true)}
                className="px-2 py-1 bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-200/80 rounded-lg text-xs font-bold uppercase transition flex items-center gap-1"
              >
                <span>⏸️</span> Held ({heldCarts.length})
              </button>
            )}
            <button
              onClick={() => setShowQuickView(true)}
              className="px-2 py-1 bg-white hover:bg-blue-100 text-blue-700 border border-blue-200/80 rounded-lg text-xs font-black uppercase transition flex items-center gap-1 shadow-2xs"
            >
              <span>🔍</span> Quick
            </button>
          </div>
        </div>

        {/* Compact Customer Selector with Real-Time Credit Badge */}
        <div className="flex flex-col gap-1 shrink-0 bg-white/95 p-1.5 rounded-xl border border-blue-200/90 shadow-2xs">
          <div className="flex items-center gap-1.5">
            <select aria-label="Walk-in Customer"
              value={customerId}
              onChange={e => setCustomerId(e.target.value)}
              className="flex-1 min-w-0 px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 shadow-xs truncate"
            >
              <option value="">👤 Walk-in Customer</option>
              {customers.map(c => (
                <option key={c.id} value={c.id}>
                  {c.name} {c.outstanding_balance > 0 ? `(Rs.${c.outstanding_balance} credit)` : ''}
                </option>
              ))}
            </select>

            {!customerId && (
              <>
                <input aria-label="Walk-in Name"
                  type="text"
                  placeholder="Walk-in Name"
                  value={walkInName}
                  onChange={e => setWalkInName(e.target.value)}
                  className="w-28 sm:w-32 px-2 py-1.5 border border-blue-200 rounded-lg text-xs font-medium focus:outline-none focus:ring-2 focus:ring-blue-400 bg-white placeholder:text-gray-400"
                />
                {walkInName.trim() && (
                  <button
                    onClick={() => { setSaveCustomerForm({ name: walkInName, mobile: '' }); setShowSaveCustomer(true) }}
                    title="Save customer permanently"
                    className="px-2 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold transition shrink-0 shadow-xs"
                  >
                    + Save
                  </button>
                )}
              </>
            )}
          </div>

          {/* Real-time Customer Credit / Balance Summary Badge */}
          {customerId && (() => {
            const selectedCust = customers.find(c => String(c.id) === String(customerId))
            if (!selectedCust) return null
            const bal = Number(selectedCust.outstanding_balance || 0)
            return (
              <div className={`flex items-center justify-between px-2.5 py-1 rounded-lg text-xs font-bold border transition ${
                bal > 0 ? 'bg-red-50 text-red-700 border-red-200' : 'bg-emerald-50 text-emerald-700 border-emerald-200'
              }`}>
                <span className="flex items-center gap-1 font-semibold truncate max-w-[200px]">
                  <span>👤 {selectedCust.name}</span>
                  {selectedCust.phone && <span className="text-xs text-slate-500">({selectedCust.phone})</span>}
                </span>
                <span className="font-mono font-black shrink-0">
                  {bal > 0 ? `🔴 Udhaar: Rs. ${bal.toLocaleString()}` : `🟢 Previous Due: Clean`}
                </span>
              </div>
            )
          })()}
        </div>

        {/* Cart Items — Expanded High-Density Scrollable View */}
        <div className="flex-1 overflow-y-auto min-h-0 space-y-1.5 pr-0.5 custom-scrollbar">
          {cart.length === 0 && (
            <div className="flex flex-col items-center justify-center h-full py-12 text-center text-gray-500">
              <span className="text-3xl mb-1 opacity-50">🛍️</span>
              <p className="text-xs font-semibold">Cart is empty</p>
              <p className="text-xs text-gray-500 mt-0.5">Click products on left panel to add</p>
            </div>
          )}
          {cart.map(item => {
            const isPhone = item.item_type === 'phone'
            const totalItemUnitCost = (Number(item.cost_price) || 0) + (Number(item.additional_costs) || 0)
            const itemProfit = (Number(item.custom_price || 0) - totalItemUnitCost) * item.qty
            return (
              <div key={item.id} className={`group bg-white hover:bg-blue-50/40 border ${isPhone ? 'border-emerald-300 bg-emerald-50/15' : 'border-blue-100 hover:border-blue-300'} rounded-lg px-2 py-1 transition duration-150 shadow-2xs`}>
                <div className="flex items-center justify-between gap-1.5">
                  {/* Left: Product Name, Brand & Unit Price edit */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1 flex-wrap">
                      {isPhone && (
                        <span className="text-xs font-black uppercase text-emerald-700 bg-emerald-100 px-1 py-0.2 rounded shrink-0">
                          📱 PHONE
                        </span>
                      )}
                      <p className="text-xs font-bold text-slate-900 truncate leading-tight">{item.name}</p>
                      {item.brand && !isPhone && <span className="text-xs text-slate-500 font-medium shrink-0">({item.brand})</span>}
                    </div>

                    {isPhone && (
                      <div className="text-xs font-mono text-emerald-800 flex items-center gap-1 mt-0.5">
                        <span className="bg-emerald-100/70 px-1 rounded">IMEI: {item.imei_1}</span>
                        {item.pta_status && <span className="text-xs text-slate-500 font-sans uppercase">({item.pta_status})</span>}
                      </div>
                    )}

                    <div className="flex items-center gap-1 mt-0.5 text-xs">
                      <span className="font-bold text-slate-500 uppercase">Unit:</span>
                      <div className={`flex items-center bg-white border rounded px-1.5 py-0.5 shadow-2xs transition-all ${
                        Number(item.custom_price || 0) <= 0
                          ? 'border-amber-500 ring-2 ring-amber-300 bg-amber-50/60'
                          : 'border-blue-200'
                      }`} title="Editable Unit Price">
                        <span className="font-bold text-slate-500 mr-0.5">Rs.</span>
                        <input aria-label="Price"
                          type="number"
                          value={item.custom_price === 0 || item.custom_price === '0' ? '' : item.custom_price}
                          placeholder="Price *"
                          onChange={e => updatePrice(item.id, e.target.value)}
                          className={`w-16 text-xs font-bold outline-none p-0 bg-transparent ${
                            Number(item.custom_price || 0) <= 0
                              ? 'text-amber-800 placeholder-amber-500 font-extrabold'
                              : 'text-blue-700'
                          }`}
                        />
                      </div>

                      {Number(item.custom_price || 0) <= 0 ? (
                        <span className="bg-amber-500 text-white font-black text-xs px-1.5 py-0.5 rounded shadow-xs uppercase tracking-wider">
                          Enter Price *
                        </span>
                      ) : (
                        isPrivileged && itemProfit !== 0 && (
                          <span className={`font-bold px-1 py-0.2 rounded ${itemProfit < 0 ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}`}>
                            {itemProfit < 0 ? '⚠️ -' : '+'}{Math.abs(itemProfit).toFixed(0)}
                          </span>
                        )
                      )}
                    </div>
                  </div>

                  {/* Right: Stepper (or locked 1 pcs for phone) + Line Total + Remove button */}
                  <div className="flex items-center gap-1.5 shrink-0">
                    {isPhone ? (
                      <span className="text-xs font-black uppercase text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded">
                        1 pcs
                      </span>
                    ) : (
                      <div className="flex items-center bg-white dark:bg-[#2c2c2e] border border-slate-200 dark:border-[#38383a] rounded-lg px-1 py-0.5 shadow-2xs">
                        <button
                          type="button"
                          onClick={() => updateQty(item.id, Math.max(1, (parseFloat(item.qty) || 1) - 1))}
                          aria-label="Decrease quantity"
                          className="w-6 h-6 flex items-center justify-center text-sm font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/10 rounded-md active:scale-90 transition select-none [@media(pointer:coarse)]:w-10 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:text-lg"
                        >
                          −
                        </button>
                        <input
                          type="number"
                          step="any"
                          min="0.001"
                          aria-label="Item quantity"
                          value={item.qty}
                          onChange={e => updateQty(item.id, e.target.value)}
                          className="w-10 text-center text-xs font-bold font-mono tabular-nums text-slate-900 dark:text-[#f5f5f7] border-none outline-none p-0 bg-transparent"
                        />
                        <button
                          onClick={() => updateQty(item.id, (parseFloat(item.qty) || 0) + 1)}
                          className="w-6 h-6 flex items-center justify-center text-sm font-bold text-slate-500 hover:bg-slate-100 rounded-md select-none [@media(pointer:coarse)]:w-10 [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:text-lg"
                        >
                          +
                        </button>
                      </div>
                    )}

                    <span className="font-black text-xs text-slate-900 dark:text-[#f5f5f7] min-w-[62px] text-right font-mono tabular-nums" title="Item Total">
                      Rs.{(item.custom_price * item.qty).toFixed(0)}
                    </span>

                    <button
                      type="button"
                      onClick={() => removeFromCart(item.id)}
                      aria-label="Remove item from cart"
                      className="w-6 h-6 [@media(pointer:coarse)]:w-10 [@media(pointer:coarse)]:h-10 flex items-center justify-center text-slate-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-md font-bold text-xs transition active:scale-90"
                      title="Remove item"
                    >
                      ✕
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>

        {/* 1. BOTTOM DOCK MODE: Slim Cart Footer (checkout controls sit in Global Bottom Dock) */}
        {posLayout === 'bottom_dock' && (
          <div className="shrink-0 pt-1.5 border-t border-blue-200/70 flex items-center justify-between text-xs bg-white/90 px-3 py-1.5 rounded-xl border border-blue-200/80 shadow-2xs">
            <div className="flex items-center gap-1.5 text-slate-700 font-bold">
              <span>🛒 {cart.length} items</span>
              <span className="text-slate-500">·</span>
              <span className="text-slate-900 font-black">Subtotal: Rs. {subtotal.toFixed(0)}</span>
            </div>
            <span className="text-xs font-black uppercase text-blue-700 bg-blue-100/80 px-2 py-0.5 rounded-full border border-blue-300/60">
              Terminal Below ↓
            </span>
          </div>
        )}

        {/* 2. TWO-STAGE MODE: Maximum Cart Items Height + Streamlined Charge Button */}
        {posLayout === 'two_stage' && (
          <div className="shrink-0 space-y-2 border-t border-gray-100 pt-2 bg-white">
            {/* Subtotal & Discount Summary Card */}
            <div className="bg-slate-50/80 rounded-xl p-2 border border-slate-200/60 space-y-1 text-xs">
              <div className="flex items-center justify-between text-xs">
                <div className="flex items-center gap-1.5 text-slate-600 font-medium">
                  <span>Subtotal ({cart.reduce((a, c) => a + (parseFloat(c.qty) || 0), 0)} pcs):</span>
                  <span className="font-bold text-gray-900">Rs. {subtotal.toFixed(0)}</span>
                </div>

                {hasFeature('discount') && (
                  <div className="flex items-center gap-1">
                    <span className="text-xs font-bold text-slate-500">Disc:</span>
                    <div className="flex bg-slate-200/80 rounded p-0.5 text-xs font-bold">
                      <button
                        type="button"
                        onClick={() => setDiscountMode('fixed')}
                        className={`px-1 py-0.2 rounded transition ${discountMode === 'fixed' ? 'bg-blue-600 text-white shadow-2xs' : 'text-slate-600'}`}
                      >
                        Rs
                      </button>
                      <button
                        type="button"
                        onClick={() => setDiscountMode('percent')}
                        className={`px-1 py-0.2 rounded transition ${discountMode === 'percent' ? 'bg-blue-600 text-white shadow-2xs' : 'text-slate-600'}`}
                      >
                        %
                      </button>
                    </div>

                    {discountMode === 'percent' ? (
                      <div className="flex items-center gap-0.5">
                        <input
                          type="number"
                          step="any"
                          min="0"
                          max="100"
                          value={discountPercent}
                          onChange={e => handlePercentDiscountChange(e.target.value)}
                          placeholder="0"
                          className="w-12 px-1 py-0.5 border border-blue-300 rounded text-right text-xs font-bold text-blue-700 bg-white outline-none"
                        />
                        <span className="text-xs font-bold text-slate-500">%</span>
                      </div>
                    ) : (
                      <div className="flex items-center gap-0.5">
                        <span className="text-xs text-slate-500">Rs.</span>
                        <input
                          type="number"
                          step="any"
                          min="0"
                          value={discount}
                          onChange={e => handleFixedDiscountChange(e.target.value)}
                          placeholder="0"
                          className="w-14 px-1 py-0.5 border border-blue-300 rounded text-right text-xs font-bold text-blue-700 bg-white outline-none"
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Quick % Presets */}
              {hasFeature('discount') && (
                <div className="flex items-center gap-1 pt-0.5 border-t border-slate-200/50">
                  <span className="text-xs text-slate-500 font-semibold shrink-0">Quick %:</span>
                  {[2, 5, 10, 15, 20].map(pct => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() => {
                        setDiscountMode('percent')
                        handlePercentDiscountChange(pct.toString())
                      }}
                      className={`px-1.5 py-0.2 rounded text-xs font-bold border transition shrink-0 ${
                        discountMode === 'percent' && Number(discountPercent) === pct
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {pct}%
                    </button>
                  ))}
                  {(Number(totalDiscount) > 0 || Number(discountPercent) > 0) && (
                    <button
                      type="button"
                      onClick={() => {
                        setDiscount(0)
                        setDiscountPercent('')
                      }}
                      className="text-xs text-red-500 hover:underline ml-1 font-bold shrink-0"
                    >
                      Clear
                    </button>
                  )}
                  {Number(totalDiscount) > 0 && (
                    <span className="text-xs font-bold text-red-600 ml-auto">
                      −Rs. {Number(totalDiscount).toFixed(0)}
                    </span>
                  )}
                </div>
              )}

              {/* Net Total & Profit */}
              <div className="flex justify-between items-center pt-1 border-t border-slate-200/70">
                <div>
                  <span className="text-slate-500 text-xs uppercase font-black tracking-wider block">Net Total</span>
                  {isPrivileged && totalProfit !== 0 && (
                    <div className={`text-xs font-bold ${totalProfit >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                      Profit: Rs. {totalProfit.toFixed(0)}
                    </div>
                  )}
                </div>
                <div className="font-black text-xl text-slate-900 tracking-tight leading-none">
                  Rs. {total.toFixed(0)}
                </div>
              </div>
            </div>

            {/* Action Buttons Row */}
            <div className="flex gap-1.5 pt-0.5">
              <button
                type="button"
                onClick={handleHoldBill}
                disabled={cart.length === 0}
                aria-label="Hold this bill"
                title="Hold this cart"
                className="px-3 py-2.5 bg-amber-100 hover:bg-amber-200 text-amber-800 rounded-xl text-xs font-bold transition active:scale-95 disabled:opacity-40 shrink-0"
              >
                ⏸️
              </button>
              <button
                type="button"
                onClick={clearCart}
                disabled={cart.length === 0}
                aria-label="Clear entire cart"
                title="Clear cart"
                className="px-3 py-2.5 bg-slate-100 hover:bg-red-100 hover:text-red-700 text-slate-600 rounded-xl text-xs font-bold transition active:scale-95 disabled:opacity-40 shrink-0"
              >
                🗑️
              </button>

              {saleType === 'quotation' ? (
                <>
                  <button
                    onClick={handleCompleteSale}
                    disabled={saving || cart.length === 0}
                    className="flex-1 py-2.5 bg-purple-600 hover:bg-purple-700 text-white font-black text-sm rounded-xl transition shadow-md shadow-purple-200 active:scale-[0.99] disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    {saving ? 'Processing...' : '🖨️ Print Quote'}
                  </button>
                  {cart.length > 0 && (
                    <button
                      onClick={waQuotation}
                      title="Send quotation via WhatsApp"
                      className="px-3 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-sm font-bold transition shrink-0 shadow-xs"
                    >
                      💬
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  onClick={openTenderSheetSafe}
                  disabled={cart.length === 0}
                  className="flex-1 py-2.5 bg-gradient-to-r from-blue-600 via-indigo-600 to-blue-700 hover:from-blue-700 hover:to-indigo-800 text-white font-black text-sm rounded-xl transition-all shadow-lg shadow-blue-200/50 active:scale-[0.97] duration-150 ease-out disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  <span>💳 Charge Rs. {total.toFixed(0)}</span>
                  <span className="text-xs bg-white/25 px-1.5 py-0.5 rounded font-mono font-normal">F4 →</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* 3. COMPACT DOCK MODE: Standard Compact Sidebar Toolbar */}
        {posLayout === 'compact_dock' && (
          <div className="shrink-0 space-y-2 border-t border-gray-100 pt-2 bg-white">
            {/* Subtotal & Discount Summary Card */}
            <div className="bg-slate-50/80 rounded-xl p-2 border border-slate-200/60 space-y-1 text-xs">
              <div className="flex items-center justify-between text-xs">
                <div className="flex items-center gap-1.5 text-slate-600 font-medium">
                  <span>Subtotal ({cart.reduce((a, c) => a + (parseFloat(c.qty) || 0), 0)} pcs):</span>
                  <span className="font-bold text-gray-900">Rs. {subtotal.toFixed(0)}</span>
                </div>

                {hasFeature('discount') && (
                  <div className="flex items-center gap-1">
                    <span className="text-xs font-bold text-slate-500">Disc:</span>
                    <div className="flex bg-slate-200/80 rounded p-0.5 text-xs font-bold">
                      <button
                        type="button"
                        onClick={() => setDiscountMode('fixed')}
                        className={`px-1 py-0.2 rounded transition ${discountMode === 'fixed' ? 'bg-blue-600 text-white shadow-2xs' : 'text-slate-600'}`}
                      >
                        Rs
                      </button>
                      <button
                        type="button"
                        onClick={() => setDiscountMode('percent')}
                        className={`px-1 py-0.2 rounded transition ${discountMode === 'percent' ? 'bg-blue-600 text-white shadow-2xs' : 'text-slate-600'}`}
                      >
                        %
                      </button>
                    </div>

                    {discountMode === 'percent' ? (
                      <div className="flex items-center gap-0.5">
                        <input
                          type="number"
                          step="any"
                          min="0"
                          max="100"
                          value={discountPercent}
                          onChange={e => handlePercentDiscountChange(e.target.value)}
                          placeholder="0"
                          className="w-12 px-1 py-0.5 border border-blue-300 rounded text-right text-xs font-bold text-blue-700 bg-white outline-none"
                        />
                        <span className="text-xs font-bold text-slate-500">%</span>
                      </div>
                    ) : (
                      <div className="flex items-center gap-0.5">
                        <span className="text-xs text-slate-500">Rs.</span>
                        <input
                          type="number"
                          step="any"
                          min="0"
                          value={discount}
                          onChange={e => handleFixedDiscountChange(e.target.value)}
                          placeholder="0"
                          className="w-14 px-1 py-0.5 border border-blue-300 rounded text-right text-xs font-bold text-blue-700 bg-white outline-none"
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Quick % Presets */}
              {hasFeature('discount') && (
                <div className="flex items-center gap-1 pt-0.5 border-t border-slate-200/50">
                  <span className="text-xs text-slate-500 font-semibold shrink-0">Quick %:</span>
                  {[2, 5, 10, 15, 20].map(pct => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() => {
                        setDiscountMode('percent')
                        handlePercentDiscountChange(pct.toString())
                      }}
                      className={`px-1.5 py-0.2 rounded text-xs font-bold border transition shrink-0 ${
                        discountMode === 'percent' && Number(discountPercent) === pct
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {pct}%
                    </button>
                  ))}
                  {(Number(totalDiscount) > 0 || Number(discountPercent) > 0) && (
                    <button
                      type="button"
                      onClick={() => {
                        setDiscount(0)
                        setDiscountPercent('')
                      }}
                      className="text-xs text-red-500 hover:underline ml-1 font-bold shrink-0"
                    >
                      Clear
                    </button>
                  )}
                  {Number(totalDiscount) > 0 && (
                    <span className="text-xs font-bold text-red-600 ml-auto">
                      −Rs. {Number(totalDiscount).toFixed(0)}
                    </span>
                  )}
                </div>
              )}

              {/* Net Total */}
              <div className="flex justify-between items-center pt-1 border-t border-slate-200/70">
                <div>
                  <span className="text-slate-500 text-xs uppercase font-black tracking-wider block">Net Total</span>
                  {isPrivileged && totalProfit !== 0 && (
                    <div className={`text-xs font-bold ${totalProfit >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
                      Net Profit: Rs. {totalProfit.toFixed(0)}
                    </div>
                  )}
                </div>
                <div className="font-black text-xl text-slate-900 tracking-tight leading-none">
                  Rs. {total.toFixed(0)}
                </div>
              </div>
            </div>

            {/* Tendered & Payment Section */}
            {saleType === 'sale' && (
              <div className="flex flex-col gap-1 bg-gradient-to-br from-blue-50/80 to-indigo-50/50 p-2 rounded-xl border border-blue-100 shadow-2xs">
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1 shrink-0">
                    <span className="text-xs font-bold text-blue-900">💵 Tendered:</span>
                    <div className="flex items-center bg-white border border-blue-300 rounded-md px-1.5 py-0.5 shadow-2xs">
                      <span className="text-xs font-bold text-slate-500 mr-0.5">Rs.</span>
                      <input
                        type="number"
                        value={receivedAmount}
                        onChange={e => {
                          const val = e.target.value;
                          setReceivedAmount(val);
                          if (val !== '' && Number(val) < total) setPaymentType('partial');
                          else if (val !== '' && Number(val) >= total) setPaymentType('cash');
                        }}
                        placeholder={total.toFixed(0)}
                        className="w-20 text-right font-black text-blue-900 text-xs outline-none bg-transparent"
                      />
                    </div>
                  </div>

                  <div className="flex items-center gap-1 overflow-x-auto custom-scrollbar">
                    <button
                      type="button"
                      onClick={() => { setPaymentType('cash'); setReceivedAmount(total.toString()) }}
                      className="px-1.5 py-0.5 text-xs font-black rounded bg-emerald-600 hover:bg-emerald-700 text-white transition shrink-0 shadow-2xs"
                    >
                      Exact
                    </button>
                    {(() => {
                      const ceil100 = Math.ceil(total / 100) * 100
                      const ceil500 = Math.ceil(total / 500) * 500
                      const ceil1000 = Math.ceil(total / 1000) * 1000
                      const notes = [
                        ceil100 > total ? ceil100 : null,
                        ceil500 > total && ceil500 !== ceil100 ? ceil500 : null,
                        ceil1000 > total && ceil1000 !== ceil500 ? ceil1000 : null,
                        500 > total ? 500 : null,
                        1000 > total ? 1000 : null,
                        5000 > total ? 5000 : null
                      ].filter((v, i, arr) => v !== null && arr.indexOf(v) === i).sort((a,b) => a - b).slice(0, 3)

                      return notes.map(note => (
                        <button
                          key={note}
                          type="button"
                          onClick={() => { setPaymentType('cash'); setReceivedAmount(note.toString()) }}
                          className="px-1.5 py-0.5 text-xs font-bold rounded bg-white border border-blue-200 hover:bg-blue-100 text-blue-700 transition shrink-0 shadow-2xs"
                        >
                          Rs.{note}
                        </button>
                      ))
                    })()}
                  </div>
                </div>

                {receivedAmount !== '' && Number(receivedAmount) > total && (
                  <div className="flex items-center justify-between bg-emerald-600 text-white px-2 py-0.5 rounded-lg text-xs font-bold shadow-2xs">
                    <span>🟢 Change Due:</span>
                    <span className="text-sm font-black">Rs. {(Number(receivedAmount) - total).toFixed(0)}</span>
                  </div>
                )}
                {receivedAmount !== '' && Number(receivedAmount) < total && (
                  <div className="flex items-center justify-between bg-amber-500 text-white px-2 py-0.5 rounded-lg text-xs font-bold shadow-2xs">
                    <span>🟠 Balance (Credit):</span>
                    <span className="text-sm font-black">Rs. {(total - Number(receivedAmount)).toFixed(0)}</span>
                  </div>
                )}

                <div className="grid grid-cols-4 gap-1">
                  <button onClick={() => { setPaymentType('cash'); setReceivedAmount(total.toString()) }}
                    className={`py-1 [@media(pointer:coarse)]:py-3 [@media(pointer:coarse)]:text-xs rounded-lg font-bold text-xs uppercase transition flex items-center justify-center gap-1 ${paymentType === 'cash' ? 'bg-emerald-600 text-white shadow-xs' : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'}`}>
                    💵 Cash
                  </button>
                  <button onClick={() => { setPaymentType('online'); setReceivedAmount(total.toString()) }}
                    className={`py-1 [@media(pointer:coarse)]:py-3 [@media(pointer:coarse)]:text-xs rounded-lg font-bold text-xs uppercase transition flex items-center justify-center gap-1 ${paymentType === 'online' ? 'bg-blue-600 text-white shadow-xs' : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'}`}>
                    📱 Online
                  </button>
                  <button onClick={() => { setPaymentType('credit'); setReceivedAmount('0') }}
                    className={`py-1 [@media(pointer:coarse)]:py-3 [@media(pointer:coarse)]:text-xs rounded-lg font-bold text-xs uppercase transition flex items-center justify-center gap-1 ${paymentType === 'credit' ? 'bg-amber-600 text-white shadow-xs' : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'}`}>
                    📒 Credit
                  </button>
                  <button onClick={() => { setPaymentType('split'); setShowPaymentModal(true); if (payments.length === 0) setPayments([{ method: 'cash', amount: total }]) }}
                    className={`py-1 [@media(pointer:coarse)]:py-3 [@media(pointer:coarse)]:text-xs rounded-lg font-bold text-xs uppercase transition flex items-center justify-center gap-1 ${paymentType === 'split' ? 'bg-purple-600 text-white shadow-xs' : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-50'}`}>
                    🔀 Split
                  </button>
                </div>

                {paymentType === 'cash' && cashVaults.length > 0 && (
                  <div className="p-1.5 bg-emerald-50/80 border border-emerald-200 rounded-lg flex items-center gap-1.5 shadow-2xs">
                    <span className="text-xs font-bold text-emerald-900 shrink-0">Vault:</span>
                    <select
                      value={selectedCashVaultId}
                      onChange={e => setSelectedCashVaultId(e.target.value)}
                      className="w-full text-xs font-semibold px-2 py-0.5 bg-white border border-emerald-300 rounded-md focus:ring-1 focus:ring-emerald-500 outline-none text-slate-800"
                    >
                      {cashVaults.map(c => (
                        <option key={c.id} value={c.id}>
                          {c.account_name} (Rs. {Number(c.current_balance || 0).toLocaleString()})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {paymentType === 'online' && (
                  <div className="p-1.5 bg-white border border-blue-200 rounded-lg space-y-1 shadow-2xs">
                    {bankOnlyAccounts.length > 0 && (
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-bold text-blue-900 shrink-0">Bank:</span>
                        <select
                          value={selectedBankAccountId}
                          onChange={e => {
                            const val = e.target.value
                            setSelectedBankAccountId(val)
                            const chosen = bankOnlyAccounts.find(b => String(b.id) === String(val))
                            if (chosen) {
                              const bName = (chosen.bank_name || chosen.account_name || '').toLowerCase()
                              if (bName.includes('meezan')) setOnlineProvider('meezan')
                              else if (bName.includes('hbl')) setOnlineProvider('hbl')
                              else if (bName.includes('ubl')) setOnlineProvider('ubl')
                              else if (bName.includes('mcb')) setOnlineProvider('mcb')
                              else if (bName.includes('alfalah')) setOnlineProvider('alfalah')
                              else if (bName.includes('abl')) setOnlineProvider('abl')
                              else if (bName.includes('faysal')) setOnlineProvider('faysal')
                              else if (bName.includes('bop')) setOnlineProvider('bop')
                              else if (bName.includes('askari')) setOnlineProvider('askari')
                              else if (bName.includes('jazzcash')) setOnlineProvider('jazzcash')
                              else if (bName.includes('easypaisa')) setOnlineProvider('easypaisa')
                              else if (bName.includes('sadapay')) setOnlineProvider('sadapay')
                              else if (bName.includes('nayapay')) setOnlineProvider('nayapay')
                            }
                          }}
                          className="w-full text-xs font-bold px-2 py-0.5 bg-slate-50 border border-blue-300 rounded-md focus:ring-1 focus:ring-blue-500 outline-none text-slate-800"
                        >
                          {bankOnlyAccounts.map(b => (
                            <option key={b.id} value={b.id}>
                              {b.bank_name ? `${b.bank_name} - ` : ''}{b.account_name} (Rs. {Number(b.current_balance || 0).toLocaleString()})
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-bold text-blue-900 shrink-0">Provider:</span>
                      <select aria-label="JazzCash"
                        value={onlineProvider}
                        onChange={e => setOnlineProvider(e.target.value)}
                        className="w-full text-xs font-semibold px-2 py-0.5 bg-slate-50 border border-blue-300 rounded-md focus:ring-1 focus:ring-blue-500 outline-none text-slate-800"
                      >
                        <optgroup label="Mobile Wallets & FinTech">
                          <option value="jazzcash">📱 JazzCash</option>
                          <option value="easypaisa">🟢 Easypaisa</option>
                          <option value="sadapay">💳 SadaPay</option>
                          <option value="nayapay">🟣 NayaPay</option>
                        </optgroup>
                        <optgroup label="Pakistani Banks (IBFT / Raast)">
                          <option value="meezan">🏦 Meezan Bank</option>
                          <option value="hbl">🏦 HBL (Habib Bank)</option>
                          <option value="ubl">🏦 UBL (United Bank)</option>
                          <option value="mcb">🏦 MCB Bank</option>
                          <option value="abl">🏦 Allied Bank (ABL)</option>
                          <option value="alfalah">🏦 Bank Alfalah</option>
                          <option value="faysal">🏦 Faysal Bank</option>
                          <option value="bop">🏦 Bank of Punjab (BOP)</option>
                          <option value="askari">🏦 Askari Bank</option>
                          <option value="other_bank">🏛️ Other Bank Transfer / Raast</option>
                        </optgroup>
                      </select>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-semibold text-blue-800 shrink-0">TID / Ref:</span>
                      <input aria-label="TID-98214 (optional)"
                        type="text"
                        value={transactionRef}
                        onChange={e => setTransactionRef(e.target.value)}
                        placeholder="e.g. TID-98214 (optional)"
                        className="w-full text-xs px-2 py-0.5 bg-slate-50 border border-blue-200 rounded-md outline-none focus:border-blue-400 placeholder:text-gray-400 font-mono"
                      />
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Action Buttons Row */}
            <div className="flex gap-1.5 pt-1">
              <button
                onClick={handleHoldBill}
                disabled={cart.length === 0}
                title="Hold this cart"
                className="px-3 py-2 bg-amber-100 hover:bg-amber-200 text-amber-800 rounded-xl text-xs font-bold transition disabled:opacity-40 shrink-0"
              >
                ⏸️
              </button>
              <button
                onClick={clearCart}
                disabled={cart.length === 0}
                title="Clear cart"
                className="px-3 py-2 bg-slate-100 hover:bg-red-100 hover:text-red-700 text-slate-600 rounded-xl text-xs font-bold transition disabled:opacity-40 shrink-0"
              >
                🗑️
              </button>
              <button
                type="button"
                onClick={saleType === 'quotation' ? handleCompleteSale : openTenderSheetSafe}
                disabled={saving || cart.length === 0}
                className={`flex-1 py-2.5 text-white text-sm font-black rounded-xl transition duration-150 shadow-md active:scale-[0.99] disabled:opacity-50 flex items-center justify-center gap-2 ${
                  saleType === 'quotation'
                    ? 'bg-purple-600 hover:bg-purple-700 shadow-purple-200'
                    : 'bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 shadow-blue-200'
                }`}
              >
                {saving ? 'Processing...' : saleType === 'quotation' ? '🖨️ Print Quote' : `💳 Charge Rs. ${total.toFixed(0)}`}
              </button>
              {saleType === 'quotation' && cart.length > 0 && (
                <button
                  onClick={waQuotation}
                  title="Send quotation via WhatsApp"
                  className="px-3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-sm font-bold transition shrink-0 shadow-xs"
                >
                  💬
                </button>
              )}
            </div>
          </div>
        )}
      </div>
      {/* End Upper Main Workspace */}
      </div>

      {/* 4. GLOBAL BOTTOM DOCK (renders across bottom when posLayout === 'bottom_dock') */}
      {posLayout === 'bottom_dock' && (
        <div className="shrink-0 bg-slate-100/95 border-t-[3px] border-slate-300 shadow-[0_-8px_20px_rgba(0,0,0,0.06)] px-4 py-2 z-30 relative text-slate-800">
          <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
            {/* LEFT / CENTER: Remaining Area of the Dock (Tender, Notes, Methods, Hold/Clear) */}
            <div className="flex-1 min-w-0 flex flex-wrap items-center justify-between gap-2.5">
              {/* Tendered Input & Smart Quick Notes */}
              {saleType === 'sale' && (
                <div className="flex items-center gap-2 shrink-0">
                  <div className="flex items-center gap-1.5 bg-white px-2.5 py-1.5 rounded-xl border border-slate-200/90 shadow-2xs shrink-0">
                    <span className="text-xs font-bold text-slate-600 shrink-0 whitespace-nowrap">💵 Tendered:</span>
                    <div className="flex items-center bg-slate-50 border border-slate-300 rounded-lg px-2 py-0.5 shrink-0 focus-within:border-blue-500 focus-within:bg-white transition">
                      <span className="text-xs font-bold text-slate-500 mr-1 shrink-0">Rs.</span>
                      <input
                        type="number"
                        value={receivedAmount}
                        onChange={e => {
                          const val = e.target.value;
                          setReceivedAmount(val);
                          if (val !== '' && Number(val) < total) setPaymentType('partial');
                          else if (val !== '' && Number(val) >= total) setPaymentType('cash');
                        }}
                        placeholder={total.toFixed(0)}
                        className="w-20 font-black text-xs text-blue-900 bg-transparent text-right outline-none font-mono"
                      />
                    </div>

                    {/* Quick exact & smart round note buttons */}
                    <button
                      type="button"
                      onClick={() => { setPaymentType('cash'); setReceivedAmount(total.toString()) }}
                      className="px-2.5 py-1 text-xs font-black rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white transition shadow-2xs shrink-0 active:scale-95"
                    >
                      Exact
                    </button>
                    {(() => {
                      if (total <= 0) return null;
                      const next100 = Math.ceil(total / 100) * 100;
                      const next500 = Math.ceil(total / 500) * 500;
                      const next1000 = Math.ceil(total / 1000) * 1000;
                      const next5000 = Math.ceil(total / 5000) * 5000;
                      const candidates = [next100, next500, next1000, next5000, 1000, 5000];
                      const notes = candidates
                        .filter((v, i, arr) => v > total && arr.indexOf(v) === i)
                        .sort((a, b) => a - b)
                        .slice(0, 2);

                      return notes.map(note => (
                        <button
                          key={note}
                          type="button"
                          onClick={() => { setPaymentType('cash'); setReceivedAmount(note.toString()) }}
                          className="px-2 py-1 text-xs font-bold rounded-lg bg-slate-50 hover:bg-blue-50 hover:text-blue-700 text-slate-700 border border-slate-200 transition shrink-0 active:scale-95 whitespace-nowrap shadow-2xs"
                        >
                          Rs.{note}
                        </button>
                      ));
                    })()}
                  </div>

                  {/* Live Change Due / Balance Indicator */}
                  {receivedAmount !== '' && Number(receivedAmount) > total && (
                    <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 px-2.5 py-1 rounded-xl text-xs font-bold shrink-0 flex items-center gap-1 shadow-2xs">
                      <span>🟢 Change:</span>
                      <span className="font-mono font-black text-emerald-700 text-sm">Rs. {(Number(receivedAmount) - total).toFixed(0)}</span>
                    </div>
                  )}
                  {receivedAmount !== '' && Number(receivedAmount) < total && (
                    <div className="bg-amber-50 border border-amber-200 text-amber-800 px-2.5 py-1 rounded-xl text-xs font-bold shrink-0 flex items-center gap-1 shadow-2xs">
                      <span>🟠 Balance:</span>
                      <span className="font-mono font-black text-amber-700 text-sm">Rs. {(total - Number(receivedAmount)).toFixed(0)}</span>
                    </div>
                  )}
                </div>
              )}

              {/* Payment Method Tabs & Online Details */}
              {saleType === 'sale' && (
                <div className="flex items-center gap-1.5 shrink-0">
                  <div className="flex items-center bg-white p-1 rounded-xl border border-slate-200/90 shadow-2xs">
                    <button
                      type="button"
                      onClick={() => { setPaymentType('cash'); setReceivedAmount(total.toString()) }}
                      className={`px-2.5 py-1 rounded-lg text-xs font-bold transition flex items-center gap-1 ${paymentType === 'cash' ? 'bg-emerald-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'}`}
                    >
                      💵 Cash
                    </button>
                    <button
                      type="button"
                      onClick={() => { setPaymentType('online'); setReceivedAmount(total.toString()) }}
                      className={`px-2.5 py-1 rounded-lg text-xs font-bold transition flex items-center gap-1 ${paymentType === 'online' ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'}`}
                    >
                      📱 Online
                    </button>
                    <button
                      type="button"
                      onClick={() => { setPaymentType('credit'); setReceivedAmount('0') }}
                      className={`px-2.5 py-1 rounded-lg text-xs font-bold transition flex items-center gap-1 ${paymentType === 'credit' ? 'bg-amber-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'}`}
                    >
                      📒 Credit
                    </button>
                    <button
                      type="button"
                      onClick={() => { setPaymentType('split'); setShowPaymentModal(true); if (payments.length === 0) setPayments([{ method: 'cash', amount: total }]) }}
                      className={`px-2.5 py-1 rounded-lg text-xs font-bold transition flex items-center gap-1 ${paymentType === 'split' ? 'bg-purple-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900 hover:bg-slate-50'}`}
                    >
                      🔀 Split
                    </button>
                  </div>

                  {paymentType === 'online' && (
                    <div className="flex items-center gap-1.5 bg-white p-1 rounded-xl border border-blue-200 shadow-2xs">
                      <select aria-label="JazzCash"
                        value={onlineProvider}
                        onChange={e => setOnlineProvider(e.target.value)}
                        className="text-xs font-semibold px-2 py-0.5 bg-slate-50 border border-slate-200 rounded-lg text-slate-800 outline-none focus:border-blue-500"
                      >
                        <optgroup label="Wallets">
                          <option value="jazzcash">JazzCash</option>
                          <option value="easypaisa">Easypaisa</option>
                          <option value="sadapay">SadaPay</option>
                          <option value="nayapay">NayaPay</option>
                        </optgroup>
                        <optgroup label="Banks">
                          <option value="meezan">Meezan Bank</option>
                          <option value="hbl">HBL</option>
                          <option value="ubl">UBL</option>
                          <option value="mcb">MCB</option>
                          <option value="abl">ABL</option>
                          <option value="alfalah">Bank Alfalah</option>
                          <option value="other_bank">Other Bank</option>
                        </optgroup>
                      </select>
                      <input aria-label="TID/Ref"
                        type="text"
                        value={transactionRef}
                        onChange={e => setTransactionRef(e.target.value)}
                        placeholder="TID/Ref"
                        className="w-24 text-xs px-2 py-0.5 bg-slate-50 border border-slate-200 rounded-lg text-slate-800 outline-none placeholder:text-slate-400 font-mono focus:border-blue-500"
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Hold & Clear Buttons */}
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  onClick={handleHoldBill}
                  disabled={cart.length === 0}
                  title="Hold this cart"
                  className="px-3 py-2 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded-xl text-xs font-bold transition disabled:opacity-40 flex items-center gap-1 shadow-2xs active:scale-95"
                >
                  ⏸️ Hold
                </button>
                <button
                  onClick={clearCart}
                  disabled={cart.length === 0}
                  title="Clear cart"
                  className="px-3 py-2 bg-slate-50 hover:bg-red-50 text-slate-600 hover:text-red-700 border border-slate-200 hover:border-red-200 rounded-xl text-xs font-bold transition disabled:opacity-40 flex items-center gap-1 shadow-2xs active:scale-95"
                >
                  🗑️ Clear
                </button>
              </div>
            </div>

            {/* RIGHT: Aligned Below the Cart Sidebar (Totals & Discount + Complete Sale) */}
            <div className="w-full md:w-96 lg:w-[410px] xl:w-[430px] shrink-0 flex items-center justify-between gap-2.5 md:pl-3 md:border-l-2 md:border-slate-300/80">
              {/* Totals & Discount Card */}
              <div className="bg-white border border-blue-200/90 rounded-xl px-3 py-2 shadow-2xs flex-1 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs uppercase font-black text-slate-500 tracking-wider leading-none">Net Payable</span>
                  {hasFeature('discount') && (
                    <div className="flex items-center gap-1.5 text-xs">
                      <span className="font-bold text-slate-500 text-xs">Disc:</span>
                      <button
                        type="button"
                        onClick={() => setDiscountMode(m => m === 'percent' ? 'fixed' : 'percent')}
                        className="px-2 py-0.5 rounded-md text-xs font-black bg-blue-600 hover:bg-blue-700 text-white transition shadow-2xs"
                      >
                        {discountMode === 'percent' ? '%' : 'Rs'}
                      </button>
                      {discountMode === 'percent' ? (
                        <div className="flex items-center bg-slate-50 border border-slate-300 rounded-lg px-2 py-0.5 focus-within:border-blue-500 focus-within:bg-white transition">
                          <input
                            type="number"
                            step="any"
                            min="0"
                            max="100"
                            value={discountPercent}
                            onChange={e => handlePercentDiscountChange(e.target.value)}
                            placeholder="0"
                            className="w-16 text-center text-xs font-black text-blue-700 bg-transparent outline-none"
                          />
                          <span className="text-xs font-bold text-slate-500 ml-0.5">%</span>
                        </div>
                      ) : (
                        <div className="flex items-center bg-slate-50 border border-slate-300 rounded-lg px-2 py-0.5 focus-within:border-blue-500 focus-within:bg-white transition">
                          <span className="text-xs font-bold text-slate-500 mr-1">Rs.</span>
                          <input
                            type="number"
                            step="any"
                            min="0"
                            value={discount}
                            onChange={e => handleFixedDiscountChange(e.target.value)}
                            placeholder="0"
                            className="w-20 text-right text-xs font-black text-blue-700 bg-transparent outline-none font-mono"
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>
                <div className="flex items-baseline justify-between gap-1 mt-1">
                  <div className="text-xl font-black text-slate-900 leading-tight tracking-tight">Rs. {total.toFixed(0)}</div>
                  <div className="text-xs text-slate-500 font-medium">Subtotal: Rs. {subtotal.toFixed(0)}</div>
                </div>
              </div>

              {/* Complete Sale Primary Action */}
              <button
                type="button"
                onClick={saleType === 'quotation' ? handleCompleteSale : openTenderSheetSafe}
                disabled={saving || cart.length === 0}
                className={`px-4 py-2.5 text-white text-sm font-black rounded-xl transition shadow-md active:scale-95 disabled:opacity-40 flex items-center justify-center gap-1.5 shrink-0 ${
                  saleType === 'quotation'
                    ? 'bg-purple-600 hover:bg-purple-700 shadow-purple-200'
                    : 'bg-gradient-to-r from-blue-600 via-indigo-600 to-blue-700 hover:from-blue-700 hover:to-indigo-800 shadow-blue-200'
                }`}
              >
                {saving ? 'Processing...' : saleType === 'quotation' ? '🖨️ Quote' : `💳 Charge Rs. ${total.toFixed(0)}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 5. TWO-STAGE TENDER SHEET MODAL */}
      {showTenderSheet && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center z-50 p-3 sm:p-4 animate-in fade-in duration-150">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg overflow-hidden flex flex-col max-h-[92dvh]">
            {/* Tender Header */}
            <div className="bg-gradient-to-r from-blue-700 via-indigo-700 to-blue-800 text-white p-4 flex justify-between items-center shrink-0">
              <div>
                <span className="text-xs uppercase tracking-wider font-bold text-blue-200 block">EdgeX Checkout</span>
                <h3 className="text-xl font-black flex items-center gap-2">
                  <span>💳 Total Payable:</span>
                  <span className="text-emerald-300">Rs. {total.toFixed(0)}</span>
                </h3>
              </div>
              <button
                onClick={() => setShowTenderSheet(false)}
                className="w-8 h-8 rounded-full bg-white/20 hover:bg-white/30 flex items-center justify-center text-white font-bold text-sm transition"
                title="Close (Esc)"
              >
                ✕
              </button>
            </div>

            <div className="p-4 overflow-y-auto space-y-4">
              {/* Customer Info Reminder */}
              <div className="flex items-center justify-between bg-slate-50 px-3 py-2 rounded-xl border border-slate-200 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-slate-700">
                  <span>👤 Customer:</span>
                  <span className="font-bold text-blue-700">
                    {customerId ? customers.find(c => String(c.id) === String(customerId))?.name : (walkInName || 'Walk-in Customer')}
                  </span>
                </div>
                {customerId && (() => {
                  const cust = customers.find(c => String(c.id) === String(customerId))
                  return cust?.outstanding_balance > 0 ? (
                    <span className="text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full text-xs font-bold">
                      Prev Due: Rs. {cust.outstanding_balance}
                    </span>
                  ) : null
                })()}
              </div>

              {/* Tendered Input & Quick Cash Notes */}
              <div className="bg-gradient-to-br from-blue-50/90 to-indigo-50/60 p-3 rounded-xl border border-blue-200/80 space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-black text-blue-900 uppercase tracking-wide">💵 Received / Tendered Amount</label>
                  <span className="text-xs text-blue-600 font-semibold">Bill: Rs. {total.toFixed(0)}</span>
                </div>

                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 font-bold text-slate-500 text-sm">Rs.</span>
                  <input
                    type="number"
                    autoFocus
                    value={receivedAmount}
                    onChange={e => {
                      const val = e.target.value;
                      setReceivedAmount(val);
                      if (val !== '' && Number(val) < total) setPaymentType('partial');
                      else if (val !== '' && Number(val) >= total) setPaymentType('cash');
                    }}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleCompleteSale();
                      }
                    }}
                    placeholder={total.toFixed(0)}
                    className="w-full pl-10 pr-3 py-2.5 bg-white border-2 border-blue-400 rounded-xl text-lg font-black text-slate-900 outline-none focus:ring-2 focus:ring-blue-500 shadow-inner"
                  />
                </div>

                {/* Quick Cash Presets */}
                <div className="flex items-center gap-1.5 pt-1 overflow-x-auto custom-scrollbar">
                  <span className="text-xs font-bold text-blue-800 shrink-0">Quick Cash:</span>
                  <button
                    type="button"
                    onClick={() => { setPaymentType('cash'); setReceivedAmount(total.toString()) }}
                    className="px-2.5 py-1 text-xs font-black rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white transition shadow-xs shrink-0"
                  >
                    Exact (Rs. {total.toFixed(0)})
                  </button>
                  {(() => {
                    const ceil100 = Math.ceil(total / 100) * 100
                    const ceil500 = Math.ceil(total / 500) * 500
                    const ceil1000 = Math.ceil(total / 1000) * 1000
                    const ceil5000 = Math.ceil(total / 5000) * 5000
                    const notes = [
                      ceil100 > total ? ceil100 : null,
                      ceil500 > total && ceil500 !== ceil100 ? ceil500 : null,
                      ceil1000 > total && ceil1000 !== ceil500 ? ceil1000 : null,
                      ceil5000 > total && ceil5000 !== ceil1000 ? ceil5000 : null,
                      500 > total ? 500 : null,
                      1000 > total ? 1000 : null,
                      5000 > total ? 5000 : null
                    ].filter((v, i, arr) => v !== null && arr.indexOf(v) === i).sort((a,b) => a - b).slice(0, 4)

                    return notes.map(note => (
                      <button
                        key={note}
                        type="button"
                        onClick={() => { setPaymentType('cash'); setReceivedAmount(note.toString()) }}
                        className="px-2.5 py-1 text-xs font-bold rounded-lg bg-white border border-blue-300 hover:bg-blue-100 text-blue-800 transition shadow-xs shrink-0"
                      >
                        Rs. {note}
                      </button>
                    ))
                  })()}
                </div>

                {/* Change Due / Balance Warning */}
                {receivedAmount !== '' && Number(receivedAmount) > total && (
                  <div className="flex items-center justify-between bg-emerald-600 text-white px-3 py-2 rounded-xl text-sm font-bold shadow-sm">
                    <span className="flex items-center gap-1.5">🟢 Wapis Karein (Change Due):</span>
                    <span className="text-lg font-black tracking-tight">Rs. {(Number(receivedAmount) - total).toFixed(0)}</span>
                  </div>
                )}
                {receivedAmount !== '' && Number(receivedAmount) < total && (
                  <div className="flex items-center justify-between bg-amber-500 text-white px-3 py-2 rounded-xl text-sm font-bold shadow-sm">
                    <span className="flex items-center gap-1.5">🟠 Baqaya (Credit Balance):</span>
                    <span className="text-lg font-black tracking-tight">Rs. {(total - Number(receivedAmount)).toFixed(0)}</span>
                  </div>
                )}
              </div>

              {/* Payment Methods */}
              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700 uppercase tracking-wide">Payment Method</label>
                <div className="grid grid-cols-4 gap-2">
                  <button
                    type="button"
                    onClick={() => { setPaymentType('cash'); setReceivedAmount(total.toString()) }}
                    className={`py-2.5 rounded-xl font-bold text-xs uppercase transition flex flex-col items-center justify-center gap-1 border ${
                      paymentType === 'cash' ? 'bg-emerald-600 text-white border-emerald-600 shadow-md' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <span className="text-base">💵</span>
                    <span>Cash</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => { setPaymentType('online'); setReceivedAmount(total.toString()) }}
                    className={`py-2.5 rounded-xl font-bold text-xs uppercase transition flex flex-col items-center justify-center gap-1 border ${
                      paymentType === 'online' ? 'bg-blue-600 text-white border-blue-600 shadow-md' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <span className="text-base">📱</span>
                    <span>Online</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => { setPaymentType('credit'); setReceivedAmount('0') }}
                    className={`py-2.5 rounded-xl font-bold text-xs uppercase transition flex flex-col items-center justify-center gap-1 border ${
                      paymentType === 'credit' ? 'bg-amber-600 text-white border-amber-600 shadow-md' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <span className="text-base">📒</span>
                    <span>Credit</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPaymentType('split');
                      setShowPaymentModal(true);
                      if (payments.length === 0) setPayments([{ method: 'cash', amount: total }]);
                    }}
                    className={`py-2.5 rounded-xl font-bold text-xs uppercase transition flex flex-col items-center justify-center gap-1 border ${
                      paymentType === 'split' ? 'bg-purple-600 text-white border-purple-600 shadow-md' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <span className="text-base">🔀</span>
                    <span>Split</span>
                  </button>
                </div>
              </div>

              {/* Cash Vault Selection */}
              {paymentType === 'cash' && cashVaults.length > 0 && (
                <div className="p-3 bg-emerald-50/80 border border-emerald-200 rounded-xl space-y-1.5">
                  <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <span className="text-xs font-bold text-emerald-900 shrink-0 flex items-center gap-1">
                      💵 Cash Deposit Vault:
                    </span>
                    <select
                      value={selectedCashVaultId}
                      onChange={e => setSelectedCashVaultId(e.target.value)}
                      className="flex-1 text-xs font-bold px-2.5 py-1.5 bg-white border border-emerald-300 rounded-lg focus:ring-2 focus:ring-emerald-500 outline-none text-slate-800"
                    >
                      {cashVaults.map(c => (
                        <option key={c.id} value={c.id}>
                          {c.account_name} (Current: Rs. {Number(c.current_balance || 0).toLocaleString()})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}

              {/* Online Provider & Bank Account Selection & TID Input */}
              {paymentType === 'online' && (
                <div className="p-3 bg-blue-50/70 border border-blue-200 rounded-xl space-y-2">
                  {bankOnlyAccounts.length > 0 && (
                    <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                      <span className="text-xs font-bold text-blue-900 shrink-0 flex items-center gap-1">
                        🏦 Deposit To Bank Account:
                      </span>
                      <select
                        value={selectedBankAccountId}
                        onChange={e => {
                          const val = e.target.value
                          setSelectedBankAccountId(val)
                          const chosen = bankOnlyAccounts.find(b => String(b.id) === String(val))
                          if (chosen) {
                            const bName = (chosen.bank_name || chosen.account_name || '').toLowerCase()
                            if (bName.includes('meezan')) setOnlineProvider('meezan')
                            else if (bName.includes('hbl')) setOnlineProvider('hbl')
                            else if (bName.includes('ubl')) setOnlineProvider('ubl')
                            else if (bName.includes('mcb')) setOnlineProvider('mcb')
                            else if (bName.includes('alfalah')) setOnlineProvider('alfalah')
                            else if (bName.includes('abl')) setOnlineProvider('abl')
                            else if (bName.includes('faysal')) setOnlineProvider('faysal')
                            else if (bName.includes('bop')) setOnlineProvider('bop')
                            else if (bName.includes('askari')) setOnlineProvider('askari')
                            else if (bName.includes('jazzcash')) setOnlineProvider('jazzcash')
                            else if (bName.includes('easypaisa')) setOnlineProvider('easypaisa')
                            else if (bName.includes('sadapay')) setOnlineProvider('sadapay')
                            else if (bName.includes('nayapay')) setOnlineProvider('nayapay')
                          }
                        }}
                        className="flex-1 text-xs font-bold px-2.5 py-1.5 bg-white border border-blue-300 rounded-lg focus:ring-2 focus:ring-blue-500 outline-none text-slate-800"
                      >
                        {bankOnlyAccounts.map(b => (
                          <option key={b.id} value={b.id}>
                            {b.bank_name ? `${b.bank_name} - ` : ''}{b.account_name} (Balance: Rs. {Number(b.current_balance || 0).toLocaleString()}) {b.is_default ? '★' : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <span className="text-xs font-bold text-blue-900 shrink-0">Select Bank / Wallet:</span>
                    <select aria-label="JazzCash"
                      value={onlineProvider}
                      onChange={e => setOnlineProvider(e.target.value)}
                      className="flex-1 text-xs font-semibold px-2.5 py-1.5 bg-white border border-blue-300 rounded-lg focus:ring-2 focus:ring-blue-500 outline-none text-slate-800"
                    >
                      <optgroup label="Mobile Wallets & FinTech">
                        <option value="jazzcash">📱 JazzCash</option>
                        <option value="easypaisa">🟢 Easypaisa</option>
                        <option value="sadapay">💳 SadaPay</option>
                        <option value="nayapay">🟣 NayaPay</option>
                      </optgroup>
                      <optgroup label="Pakistani Banks (IBFT / Raast)">
                        <option value="meezan">🏦 Meezan Bank</option>
                        <option value="hbl">🏦 HBL (Habib Bank)</option>
                        <option value="ubl">🏦 UBL (United Bank)</option>
                        <option value="mcb">🏦 MCB Bank</option>
                        <option value="abl">🏦 Allied Bank (ABL)</option>
                        <option value="alfalah">🏦 Bank Alfalah</option>
                        <option value="faysal">🏦 Faysal Bank</option>
                        <option value="bop">🏦 Bank of Punjab (BOP)</option>
                        <option value="askari">🏦 Askari Bank</option>
                        <option value="other_bank">🏛️ Other Bank Transfer / Raast</option>
                      </optgroup>
                    </select>
                  </div>
                  <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <span className="text-xs font-semibold text-blue-800 shrink-0">Transaction Ref / TID:</span>
                    <input aria-label="TID-98214 (optional)"
                      type="text"
                      value={transactionRef}
                      onChange={e => setTransactionRef(e.target.value)}
                      placeholder="e.g. TID-98214 (optional)"
                      className="flex-1 text-xs px-2.5 py-1.5 bg-white border border-blue-300 rounded-lg outline-none focus:ring-2 focus:ring-blue-500 placeholder:text-gray-400 font-mono"
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Tender Footer Actions */}
            <div className="p-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setShowTenderSheet(false)}
                className="px-4 py-2.5 bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 rounded-xl text-xs font-bold transition"
              >
                ← Back to Cart
              </button>
              <button
                type="button"
                onClick={handleCompleteSale}
                disabled={saving || cart.length === 0}
                className="flex-1 py-3 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white font-black text-sm rounded-xl transition shadow-lg shadow-emerald-200 active:scale-[0.99] disabled:opacity-50 flex items-center justify-center gap-2"
              >
                {saving ? 'Processing...' : `✅ Complete Sale (Rs. ${total.toFixed(0)})`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Save Walk-in as Customer Modal */}
      {showSaveCustomer && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 bg-black bg-opacity-40 flex items-start sm:items-center justify-center z-50 overflow-y-auto py-4 px-2 sm:px-4">
          <div className="bg-white rounded-2xl shadow-2xl p-4 sm:p-6 w-full max-w-sm">
            <h3 className="font-bold text-gray-800 text-lg mb-1">👤 Customer Save Karein</h3>
            <p className="text-sm text-gray-500 mb-4">Add this walk-in customer to your customer list</p>
            <div className="space-y-3">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Naam *</label>
                <input aria-label="Naam"
                  type="text"
                  value={saveCustomerForm.name}
                  onChange={e => setSaveCustomerForm(f => ({ ...f, name: e.target.value }))}
                  placeholder="Customer ka naam"
                  autoFocus
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Mobile Number</label>
                <input aria-label="Mobile Number"
                  type="tel"
                  value={saveCustomerForm.mobile}
                  onChange={e => setSaveCustomerForm(f => ({ ...f, mobile: e.target.value }))}
                  placeholder="0300-0000000"
                  className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                />
              </div>
            </div>
            <div className="flex gap-3 mt-5">
              <button
                onClick={handleSaveCustomer}
                disabled={savingCustomer}
                className="flex-1 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-bold transition disabled:opacity-50"
              >
                {savingCustomer ? 'Saving...' : '✅ Save Customer'}
              </button>
              <button
                onClick={() => { setShowSaveCustomer(false); setSaveCustomerForm({ name: '', mobile: '' }) }}
                className="flex-1 py-2.5 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg font-bold transition"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Brand Discount Modal */}
      {showBrandDiscount && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 bg-black bg-opacity-40 flex items-start sm:items-center justify-center z-50 overflow-y-auto py-4 px-2 sm:px-4">
          <div className="bg-white rounded-2xl shadow-2xl p-4 sm:p-6 w-full max-w-sm">
            <h3 className="font-bold text-gray-800 mb-2">🏷️ {selectedBrand} — Brand Discount</h3>

            {/* Mode Toggle */}
            <div className="flex gap-2 mb-3">
              <button onClick={() => setBrandDiscountMode('cart_only')}
                className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition ${brandDiscountMode === 'cart_only' ? 'bg-green-600 text-white' : 'bg-gray-100 text-gray-600'}`}>
                🛒 Cart Only
              </button>
              <button onClick={() => setBrandDiscountMode('add_all')}
                className={`flex-1 py-1.5 rounded-lg text-xs font-bold transition ${brandDiscountMode === 'add_all' ? 'bg-orange-500 text-white' : 'bg-gray-100 text-gray-600'}`}>
                📦 Add All Products
              </button>
            </div>
            <p className="text-xs text-gray-500 mb-3">
              {brandDiscountMode === 'cart_only'
                ? 'Only this brand\'s products already in the cart get the new price.'
                : 'Every product of this brand is added to the cart with the discount.'}
            </p>

            {/* Discount Type */}
            <div className="flex gap-2 mb-3">
              <button onClick={() => setBrandDiscountType('percent')}
                className={`flex-1 py-2 rounded-lg text-sm font-medium ${brandDiscountType === 'percent' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600'}`}>
                % Percent ({pricingConfig.label})
              </button>
              <button onClick={() => setBrandDiscountType('fixed')}
                className={`flex-1 py-2 rounded-lg text-sm font-medium ${brandDiscountType === 'fixed' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-600'}`}>
                Rs. Fixed
              </button>
            </div>
            <input type="number" value={brandDiscountValue} onChange={e => setBrandDiscountValue(e.target.value)}
              placeholder={brandDiscountType === 'percent' ? `e.g. 1 (extra % from ${pricingConfig.label})` : 'e.g. 50 (Rs.)'}
              className="w-full px-4 py-2 border rounded-lg mb-3 focus:outline-none focus:ring-2 focus:ring-blue-500" />

            {/* Preview */}
            {brandDiscountType === 'percent' && brandDiscountValue && (() => {
              const val = parseFloat(brandDiscountValue) || 0
              const cartBrandItems = cart.filter(i => i.brand === selectedBrand)
              const previewItems = brandDiscountMode === 'cart_only'
                ? cartBrandItems
                : products.filter(p => p.brand === selectedBrand).map(p => {
                    const inCart = cartBrandItems.find(c => c.id === p.id)
                    return inCart || p
                  })
              if (previewItems.length === 0) return <p className="text-xs text-gray-500 mb-3 italic">No matching items in cart.</p>
              return (
                <div className="bg-gray-50 rounded-lg p-2 mb-3 max-h-32 overflow-y-auto">
                  <p className="text-xs font-bold text-gray-500 uppercase mb-1">Preview</p>
                  {previewItems.slice(0, 5).map(item => {
                    const cRate = parseFloat(item.c_rate) || 0
                    const currentPrice = item.custom_price || item.sale_price
                    let newPrice = currentPrice
                    if (cRate > 0) {
                      const currentDisc = (1 - currentPrice / cRate) * 100
                      newPrice = cRate * (1 - (currentDisc + val) / 100)
                    } else {
                      newPrice = currentPrice - (currentPrice * val / 100)
                    }
                    newPrice = Math.max(0, newPrice)
                    return (
                      <div key={item.id} className="flex justify-between text-xs text-gray-600">
                        <span className="truncate flex-1">{item.name}</span>
                        <span className="text-gray-500 line-through mx-1">{Math.round(currentPrice)}</span>
                        <span className="text-green-600 font-bold">{Math.round(newPrice)}</span>
                      </div>
                    )
                  })}
                  {previewItems.length > 5 && <p className="text-xs text-gray-500">+{previewItems.length - 5} more...</p>}
                </div>
              )
            })()}

            <div className="flex gap-3">
              <button onClick={applyBrandDiscount} className="flex-1 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-medium transition">
                {brandDiscountMode === 'cart_only' ? '✅ Apply to Cart' : 'Apply & Add All'}
              </button>
              <button onClick={() => setShowBrandDiscount(false)} className="flex-1 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg transition">Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* Receipt Modal */}
      {lastReceipt && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 bg-black/70 backdrop-blur-xs flex items-start sm:items-center justify-center z-[100] overflow-y-auto py-4 px-2 sm:px-4">
          <div className="bg-white rounded-2xl shadow-2xl p-4 sm:p-6 w-full max-w-sm">
            <div className="text-center mb-4">
              <div className="text-4xl mb-1">✅</div>
              <h2 className="text-xl font-bold text-gray-800">Sale Complete!</h2>
              <p className="text-gray-500 text-sm">{lastReceipt.paymentType === 'credit' ? '📒 Credit sale' : '💵 Cash sale'}</p>
              {form.logo_url && (
                <div className="mt-2 flex justify-center">
                  <img src={form.logo_url} alt="Logo Preview" className="h-10 object-contain opacity-50 sepia-[.5]" />
                </div>
              )}
              {lastReceipt.changeDue > 0 && (
                <div className="bg-gradient-to-r from-emerald-600 via-teal-600 to-emerald-700 text-white rounded-2xl p-3.5 text-center shadow-xl my-3 border-2 border-emerald-300 transform transition">
                  <p className="text-xs uppercase font-black tracking-widest text-emerald-100">🟢 WAPIS KAREIN (CHANGE DUE)</p>
                  <p className="text-3xl font-black font-mono mt-1 tracking-tight">Rs. {lastReceipt.changeDue.toFixed(0)}</p>
                  <div className="flex justify-center gap-3 text-xs text-emerald-100 mt-1 font-semibold pt-1 border-t border-emerald-500/50">
                    <span>Paid: Rs. {lastReceipt.receivedAmount}</span>
                    <span>•</span>
                    <span>Total: Rs. {lastReceipt.total.toFixed(0)}</span>
                  </div>
                </div>
              )}
            </div>
            <div className="bg-gray-50 rounded-lg p-3 mb-4 text-sm space-y-1">
              {lastReceipt.items.map(i => (
                <div key={i.id} className="flex justify-between text-xs">
                  <span>{i.name} × {i.qty} @ Rs.{i.custom_price}</span>
                  <span>Rs. {(i.custom_price * i.qty).toFixed(0)}</span>
                </div>
              ))}
              <div className="border-t pt-1 flex justify-between font-bold">
                <span>Total</span><span>Rs. {lastReceipt.total.toFixed(0)}</span>
              </div>
              {isPrivileged && (
                <div className={`flex justify-between text-xs ${lastReceipt.totalProfit >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                  <span>Profit</span><span>Rs. {lastReceipt.totalProfit.toFixed(0)}</span>
                </div>
              )}
            </div>
            <div className="flex flex-col gap-2">
              {queueToast && (
                <div className="bg-emerald-50 text-emerald-800 border border-emerald-300 rounded-xl p-2.5 text-center text-xs font-bold shadow-sm">
                  {queueToast}
                </div>
              )}

              {queuedForMobile && !queueToast && (
                <div className="bg-emerald-50 text-emerald-800 border border-emerald-200 rounded-xl p-2 flex items-center justify-between text-xs">
                  <span className="font-bold flex items-center gap-1.5">
                    <span>📲</span>
                    <span>Queued in Mobile Outbox</span>
                  </span>
                  <Link to="/whatsapp-queue" className="font-black text-emerald-700 underline text-xs hover:text-emerald-900">
                    Open Outbox →
                  </Link>
                </div>
              )}

              {/* Primary Actions: Print & Quick WhatsApp Buttons (WhatsApp for sold phones only) */}
              {(() => {
                const hasPhoneItem = (lastReceipt.items || []).some(i => i.is_phone || i.phone_id || (i.category_name && i.category_name.toLowerCase().includes('phone')) || i.imei_1 || i.imei)
                return (
                  <div className={`grid ${hasPhoneItem ? 'grid-cols-2' : 'grid-cols-1'} gap-2`}>
                    <button
                      onClick={printReceipt}
                      className="py-2.5 px-3 bg-blue-600 hover:bg-blue-700 active:scale-95 text-white rounded-xl font-bold text-xs sm:text-sm transition flex items-center justify-center gap-1.5 shadow-sm"
                      title="Print invoice on thermal or A4 printer"
                    >
                      <span className="text-base">🖨️</span>
                      <span>Print</span>
                    </button>
                    {hasPhoneItem && (
                      <button
                        onClick={() => handleQueueWhatsAppInvoice('urdu', false)}
                        className="py-2.5 px-3 bg-[#25D366] hover:bg-[#20bd5a] active:scale-95 text-white rounded-xl font-bold text-xs sm:text-sm transition flex items-center justify-center gap-1.5 shadow-sm text-center"
                        title="Queue phone sale receipt and warranty in Urdu for mobile WhatsApp"
                      >
                        <span className="text-base">📲</span>
                        <span className="truncate">WhatsApp Outbox</span>
                      </button>
                    )}
                  </div>
                )
              })()}

              {/* Secondary Option: Share PDF Bill Document */}
              {lastReceipt.customer?.phone && (
                <button
                  onClick={async (e) => {
                    const btn = e.currentTarget
                    btn.disabled = true
                    btn.textContent = '⏳ Generating PDF...'
                    try {
                      const phone = lastReceipt.customer.phone.replace(/[^0-9]/g, '')
                      let formattedPhone = phone
                      if (phone.startsWith('03')) formattedPhone = '92' + phone.substring(1)
                      else if (phone.length === 10) formattedPhone = '92' + phone

                      const receiptWithShop = { ...lastReceipt, shop_id: user?.shop_id }
                      const billHtml = buildReceiptHTML(receiptWithShop, false)
                      const pdfBlob = await generateBillPDF(billHtml, receiptWithShop)
                      const invoiceId = String(lastReceipt.sale?.id || Date.now()).slice(-8)
                      const msg = `Asslam o Alaikum ${lastReceipt.customer.name || 'Customer'},\nAttached is your official PDF bill for Invoice #INV-${invoiceId} from ${form.name || 'our store'}. Thank you!`
                      await shareOrDownloadPDF(pdfBlob, `bill-${invoiceId}.pdf`, formattedPhone, msg)
                    } catch (err) {
                      console.error('PDF share failed:', err)
                      handleQueueWhatsAppInvoice('urdu', false)
                    } finally {
                      btn.disabled = false
                      btn.innerHTML = '<span>📄</span> Send Full PDF Bill (WhatsApp)'
                    }
                  }}
                  className="w-full py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold transition flex items-center justify-center gap-1.5"
                >
                  <span>📄</span>
                  <span>Send Full PDF Bill (WhatsApp)</span>
                </button>
              )}

              {/* Desktop fallback link */}
              <div className="flex justify-center items-center gap-3 text-xs text-gray-500 pt-0.5">
                <button
                  type="button"
                  onClick={() => handleQueueWhatsAppInvoice('urdu', true)}
                  className="hover:text-emerald-600 underline cursor-pointer"
                >
                  Open on Desktop WhatsApp
                </button>
                <span>•</span>
                <Link
                  to="/whatsapp-queue"
                  className="hover:text-emerald-600 underline font-semibold text-emerald-700"
                >
                  Mobile Outbox 📲
                </Link>
              </div>

              <button onClick={() => { setLastReceipt(null); setQueuedForMobile(false); setQueueToast('') }} className="w-full py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-lg transition font-medium text-xs">Close</button>
            </div>
          </div>
        </div>
      )}
      {/* Quotation Search Modal */}
      {showQuotationSearch && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 bg-black bg-opacity-40 flex items-start sm:items-center justify-center z-50 overflow-y-auto py-4 px-2 sm:px-4">
          <div className="bg-white rounded-2xl shadow-2xl p-4 sm:p-6 w-full max-w-sm">
            <h2 className="text-xl font-bold text-gray-800 mb-4">Search Quotation</h2>
            <p className="text-sm text-gray-500 mb-4">Enter the quotation number printed on the bill (e.g. QT-abcd1234).</p>
            <div className="space-y-4">
              <input aria-label="Last 8 digits or full ID"
                type="text"
                autoFocus
                placeholder="Last 8 digits or full ID..."
                value={quotationIdInput}
                onChange={e => setQuotationIdInput(e.target.value)}
                className="w-full px-4 py-2 border rounded-lg focus:ring-2 focus:ring-purple-500 outline-none"
              />
              <div className="flex gap-3">
                <button
                  onClick={handleSearchQuotation}
                  className="flex-1 py-2 bg-purple-600 hover:bg-purple-700 text-white font-bold rounded-lg transition"
                >
                  Load to Cart
                </button>
                <button
                  onClick={() => setShowQuotationSearch(false)}
                  className="px-6 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold rounded-lg transition"
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* Held Carts Modal */}
      {showHeldCarts && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 bg-black bg-opacity-40 flex items-start sm:items-center justify-center z-50 overflow-y-auto py-4 px-2 sm:px-4">
          <div className="bg-white rounded-2xl shadow-2xl p-4 sm:p-6 w-full max-w-md">
            <div className="flex justify-between items-center mb-4">
              <h2 className="text-xl font-bold text-gray-800">⏸️ Held Bills</h2>
              <button onClick={() => setShowHeldCarts(false)} className="text-gray-500 hover:text-gray-600 text-2xl">×</button>
            </div>
            <div className="max-h-[400px] overflow-y-auto space-y-3">
              {heldCarts.map(held => (
                <div key={held.id} className="p-4 border rounded-xl hover:border-blue-400 hover:bg-blue-50 transition cursor-pointer group" onClick={() => handleResumeCart(held)}>
                  <div className="flex justify-between items-start mb-2">
                    <div>
                      <p className="font-bold text-gray-800">{held.customer_name || 'Walk-in Customer'}</p>
                      <p className="text-xs text-gray-500 uppercase font-bold tracking-tighter">
                        Saved: {new Date(held.saved_at).toLocaleTimeString()}
                      </p>
                    </div>
                    <p className="font-black text-blue-600">Rs. {held.total.toFixed(0)}</p>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {held.items.slice(0, 3).map((it, idx) => (
                      <span key={idx} className="text-xs bg-white border px-1.5 py-0.5 rounded text-gray-500">
                        {it.name} × {it.qty}
                      </span>
                    ))}
                    {held.items.length > 3 && <span className="text-xs text-gray-500 ml-1">+{held.items.length - 3} more</span>}
                  </div>
                  <button className="w-full mt-3 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-bold opacity-0 group-hover:opacity-100 transition">Resume Bill</button>
                </div>
              ))}
              {heldCarts.length === 0 && (
                <div className="text-center py-10 text-gray-500 italic">No held bills found</div>
              )}
            </div>
          </div>
        </div>
      )}
      {/* Split Payment Modal */}
      {showPaymentModal && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 bg-black bg-opacity-40 flex items-start sm:items-center justify-center z-50 overflow-y-auto py-4 px-2 sm:px-4">
          <div className="bg-white rounded-2xl shadow-2xl p-4 sm:p-6 w-full max-w-sm">
            <h2 className="text-xl font-bold text-gray-800 mb-4">🔀 Split Payment</h2>
            <div className="space-y-3 mb-4 max-h-[340px] overflow-y-auto">
              {payments.map((p, idx) => (
                <div key={idx} className="flex flex-col gap-1.5 bg-gray-50 p-2.5 rounded-lg border border-gray-200">
                  <div className="flex gap-2 items-center">
                    <select aria-label="Cash"
                      value={p.method}
                      onChange={(e) => {
                        const newP = [...payments]; newP[idx].method = e.target.value; setPayments(newP)
                      }}
                      className="flex-1 bg-white border border-gray-300 rounded px-2 py-1.5 text-xs font-semibold outline-none focus:border-blue-500"
                    >
                      <option value="cash">💵 Cash</option>
                      <optgroup label="Mobile Wallets & FinTech">
                        <option value="jazzcash">📱 JazzCash</option>
                        <option value="easypaisa">🟢 Easypaisa</option>
                        <option value="sadapay">💳 SadaPay</option>
                        <option value="nayapay">🟣 NayaPay</option>
                      </optgroup>
                      <optgroup label="Pakistani Banks">
                        <option value="meezan">🏦 Meezan Bank</option>
                        <option value="hbl">🏦 HBL (Habib Bank)</option>
                        <option value="ubl">🏦 UBL (United Bank)</option>
                        <option value="mcb">🏦 MCB Bank</option>
                        <option value="abl">🏦 Allied Bank (ABL)</option>
                        <option value="bank">🏛️ Bank Transfer / Raast</option>
                        <option value="card">💳 Card</option>
                      </optgroup>
                    </select>
                    <input aria-label="Amount"
                      type="number"
                      step="any"
                      min="0"
                      value={p.amount}
                      onChange={(e) => {
                        const newP = [...payments]; newP[idx].amount = e.target.value; setPayments(newP)
                      }}
                      className="w-24 border border-gray-300 rounded px-2 py-1.5 text-xs font-bold text-right"
                      placeholder="Amount"
                    />
                    <button onClick={() => setPayments(payments.filter((_, i) => i !== idx))} className="text-red-500 font-bold px-1 text-sm hover:bg-red-50 rounded">✕</button>
                  </div>
                  <input aria-label="TID / Ref / Account (optional)"
                    type="text"
                    value={p.ref || ''}
                    onChange={(e) => {
                      const newP = [...payments]; newP[idx].ref = e.target.value; setPayments(newP)
                    }}
                    className="w-full text-xs border border-gray-200 rounded px-2 py-1 bg-white outline-none focus:border-blue-400 placeholder:text-gray-400"
                    placeholder="TID / Ref # / Account (optional)"
                  />
                </div>
              ))}
            </div>

            <div className="border-t pt-3 space-y-2">
              <div className="flex justify-between text-sm">
                <span>Total Bill:</span><span className="font-bold">Rs. {total.toFixed(0)}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span>Paid So Far:</span><span className="font-bold text-green-600">Rs. {payments.reduce((s, p) => s + Number(p.amount), 0).toFixed(0)}</span>
              </div>
              <div className="flex justify-between text-sm">
                <span>Remaining:</span>
                <span className={`font-bold ${total - payments.reduce((s, p) => s + Number(p.amount), 0) > 0 ? 'text-red-600' : 'text-gray-500'}`}>
                  Rs. {(total - payments.reduce((s, p) => s + Number(p.amount), 0)).toFixed(0)}
                </span>
              </div>
            </div>

            <div className="mt-4 flex gap-2">
              <button
                onClick={() => {
                  const remaining = total - payments.reduce((s, p) => s + Number(p.amount), 0)
                  setPayments([...payments, { method: 'jazzcash', amount: Math.max(0, remaining), ref: '' }])
                }}
                className="flex-1 py-1.5 border border-purple-200 text-purple-600 rounded-lg text-xs font-bold hover:bg-purple-50"
              >
                + Add Payment
              </button>
              <button onClick={() => setShowPaymentModal(false)} className="flex-1 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-bold">Done</button>
            </div>
          </div>
        </div>
      )}
      {/* Quick View Modal */}
      {showQuickView && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 bg-black bg-opacity-40 flex items-start sm:items-center justify-center z-50 overflow-y-auto py-4 px-2 sm:px-4">
          <div className="bg-white rounded-2xl shadow-2xl p-6 w-full max-w-4xl flex flex-col max-h-[90vh]">
            <div className="flex justify-between items-center mb-4 shrink-0">
              <h2 className="text-xl font-bold text-gray-800 flex items-center gap-2">
                <span>🔍 Cart Quick View</span>
                <span className="text-sm font-normal text-gray-500">({cart.length} items)</span>
              </h2>
              <button onClick={() => setShowQuickView(false)} className="text-gray-500 hover:text-gray-600 text-2xl">×</button>
            </div>

            <div className="flex-1 overflow-y-auto mb-4 border rounded-xl">
              <table className="w-full text-left border-collapse">
                <thead className="bg-gray-50 sticky top-0 border-b">
                  <tr>
                    <th className="px-4 py-3 text-xs font-bold text-gray-500 uppercase">Product</th>
                    <th className="px-4 py-3 text-xs font-bold text-gray-500 uppercase text-center">Price (Rs.)</th>
                    <th className="px-4 py-3 text-xs font-bold text-gray-500 uppercase text-center">Quantity</th>
                    <th className="px-4 py-3 text-xs font-bold text-gray-500 uppercase text-right">Total (Rs.)</th>
                    <th className="px-4 py-3 text-xs font-bold text-gray-500 uppercase text-center">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {cart.map(item => (
                    <tr key={item.id} className="hover:bg-gray-50">
                      <td className="px-4 py-3">
                        <p className="font-semibold text-gray-800">{item.name}</p>
                        {item.brand && <p className="text-xs text-gray-500">{item.brand}</p>}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <div className="flex flex-col items-center">
                          <input aria-label="Price" type="number" value={item.custom_price === 0 || item.custom_price === '0' ? '' : item.custom_price} placeholder="Price *" onChange={e => updatePrice(item.id, e.target.value)}
                            className={`w-24 px-2 py-1 border rounded text-center font-semibold outline-none ${Number(item.custom_price || 0) <= 0 ? 'border-amber-500 ring-2 ring-amber-300 text-amber-800 bg-amber-50' : 'text-blue-600 focus:ring-1 focus:ring-blue-500'}`} />
                          {Number(item.custom_price || 0) <= 0 && (
                            <span className="text-xs font-black text-amber-600 mt-0.5">Enter Price *</span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-center">
                        <div className="flex items-center justify-center gap-2">
                          <button onClick={() => updateQty(item.id, Math.max(0.01, item.qty - 1))} className="w-8 h-8 flex items-center justify-center bg-gray-100 rounded-lg hover:bg-gray-200 font-bold">-</button>
                          <input type="number" step="any" min="0.001" value={item.qty} onChange={e => updateQty(item.id, e.target.value)}
                            className="w-20 px-2 py-1 border rounded text-center focus:ring-1 focus:ring-blue-500 outline-none" />
                          <button onClick={() => updateQty(item.id, item.qty + 1)} className="w-8 h-8 flex items-center justify-center bg-gray-100 rounded-lg hover:bg-gray-200 font-bold">+</button>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right font-bold text-gray-800">
                        {(item.custom_price * item.qty).toLocaleString()}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <button onClick={() => removeFromCart(item.id)} className="text-red-500 hover:text-red-700 font-bold p-2">🗑️</button>
                      </td>
                    </tr>
                  ))}
                  {cart.length === 0 && (
                    <tr><td colSpan="5" className="px-4 py-10 text-center text-gray-500 italic">Cart is empty</td></tr>
                  )}
                </tbody>
              </table>
            </div>

            <div className="shrink-0 flex justify-between items-center p-4 bg-gray-50 rounded-xl border border-gray-100">
              <div className="space-y-1">
                <p className="text-gray-500 text-xs">Subtotal: Rs. {subtotal.toLocaleString()}</p>
                {totalDiscount > 0 && <p className="text-red-500 text-xs">Discount: - Rs. {totalDiscount.toLocaleString()}</p>}
                <p className="text-2xl font-black text-gray-800">Total: Rs. {total.toLocaleString()}</p>
              </div>
              <button onClick={() => setShowQuickView(false)} className="px-8 py-3 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-xl shadow-lg shadow-blue-100 transition">Return to POS</button>
            </div>
          </div>
        </div>
      )}

      {/* Cash Drawer & Shift Reconciliation Modal */}
      <CashSessionModal
        isOpen={showCashSessionModal}
        onClose={() => setShowCashSessionModal(false)}
        user={user}
        onSessionChange={setActiveCashSession}
      />
    </div>
  )
}

export default POS
