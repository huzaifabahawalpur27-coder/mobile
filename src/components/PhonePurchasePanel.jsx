import BarcodeCamera from './BarcodeCamera'
import { useState, useRef, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../services/supabase'
import { db } from '../services/db'
import { useAuth } from '../context/AuthContext'
import { Plus, Trash2, Smartphone, DollarSign, Shield, CheckCircle, AlertCircle, Scan, Landmark, ChevronDown, Check, Send } from 'lucide-react'
import { searchIphoneModels, getIphoneColorsForModel, ALL_IPHONE_COLORS, IPHONE_MODELS } from '../utils/iphonePresets'
import { getBankAccounts, deductBankBalance, findOrCreateAccountForPayment, recordPurchaseToAccounts } from '../services/bankService'
import { adjustSupplierBalance } from '../services/atomicOps'
import { insertBillPayment } from '../services/moneyOps'
import BankAccountModal from './BankAccountModal'
import PurchaseSplitPaymentModal from './PurchaseSplitPaymentModal'
import { notify } from '../utils/toast'

const COMMON_BRANDS = ['Apple', 'Samsung', 'Xiaomi', 'Vivo', 'Oppo', 'Realme', 'Google', 'OnePlus', 'Infinix', 'Tecno', 'Other']
const STORAGE_OPTIONS = ['32GB', '64GB', '128GB', '256GB', '512GB', '1TB', '2TB']
const CONDITIONS = ['Used', 'New', 'Refurbished']
const DEFAULT_PTA_STATUSES = [
  'PTA Approved',
  'Non-PTA',
  'JV',
  'CPID / Patch',
  'CPID Approved',
  'VIP Approved',
  'Software Patch',
  '60-Days Extension',
  'Custom'
]

function normalizeCondition(cond) {
  if (!cond) return 'used'
  const c = cond.toLowerCase().trim()
  if (c === 'new' || c === 'brand new' || c === 'brand_new') return 'brand_new'
  if (c === 'refurbished') return 'refurbished'
  if (c === 'open_box' || c === 'open box') return 'open_box'
  if (c === 'faulty') return 'faulty'
  return 'used'
}

function normalizePtaStatus(status) {
  if (!status) return 'approved'
  const s = status.toLowerCase().trim()
  if (s.includes('non') || s === 'non-pta' || s === 'non_pta') return 'non_pta'
  if (s === 'jv' || s.includes('jv')) return 'JV'
  if (s.includes('cpid') || s.includes('patch') || s.includes('software')) return 'cpid'
  if (s.includes('vip') || s.includes('gevey')) return 'vip'
  if (s.includes('block')) return 'blocked'
  return 'approved'
}

export default function PhonePurchasePanel({ suppliers = [], onPurchaseComplete, onQuickAddSupplier }) {
  const { user } = useAuth()
  const imeiInputRef = useRef(null)

  const [phoneCart, setPhoneCart] = useState([])
  const [supplierId, setSupplierId] = useState('')
  const [paymentType, setPaymentType] = useState('cash')
  const [splitPayments, setSplitPayments] = useState([])
  const [showSplitModal, setShowSplitModal] = useState(false)
  const [paidAmount, setPaidAmount] = useState('')
  const [purchaseNotes, setPurchaseNotes] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [successMsg, setSuccessMsg] = useState('')

  // Single phone entry form state
  const [phoneForm, setPhoneForm] = useState({
    imei_1: '',
    imei_2: '',
    brand: 'Apple',
    model: '',
    storage: '128GB',
    color: '',
    condition: 'Used',
    pta_status: 'PTA Approved',
    cost_price: '',
    additional_costs: '',
    sale_price: '',
    notes: ''
  })

  // IMEI Auto-fetch & Buy-back History State
  const [historyMatch, setHistoryMatch] = useState(null)
  const [imeiLookupLoading, setImeiLookupLoading] = useState(false)
  const lookupTimeoutRef = useRef(null)
  const lookupVersion = useRef(0)
  const secondaryEntered = useRef(false)

  // Quick Supplier state
  const [showSupplierModal, setShowSupplierModal] = useState(false)
  const [newSupplierName, setNewSupplierName] = useState('')
  const [newSupplierPhone, setNewSupplierPhone] = useState('')
  const [savingSupplier, setSavingSupplier] = useState(false)

  // Bank Accounts & Deduction state
  const [bankAccounts, setBankAccounts] = useState([])
  const [selectedBankAccountId, setSelectedBankAccountId] = useState('')
  const [showBankModal, setShowBankModal] = useState(false)

  // iPhone Model, Color & PTA Dropdown States
  const [showModelDropdown, setShowModelDropdown] = useState(false)
  const [showColorDropdown, setShowColorDropdown] = useState(false)
  const [showPtaDropdown, setShowPtaDropdown] = useState(false)
  const [ptaDropdownDirection, setPtaDropdownDirection] = useState('down') // 'down' | 'up'
  const [colorDropdownDirection, setColorDropdownDirection] = useState('down') // 'down' | 'up'
  const modelDropdownRef = useRef(null)
  const colorDropdownRef = useRef(null)
  const ptaDropdownRef = useRef(null)

  // Smart direction positioning for popovers to prevent bottom clipping
  useEffect(() => {
    if (showPtaDropdown && ptaDropdownRef.current) {
      const rect = ptaDropdownRef.current.getBoundingClientRect()
      const spaceBelow = window.innerHeight - rect.bottom
      const spaceAbove = rect.top
      if (spaceBelow < 280 && spaceAbove > spaceBelow) {
        setPtaDropdownDirection('up')
      } else {
        setPtaDropdownDirection('down')
      }
    }
  }, [showPtaDropdown])

  useEffect(() => {
    if (showColorDropdown && colorDropdownRef.current) {
      const rect = colorDropdownRef.current.getBoundingClientRect()
      const spaceBelow = window.innerHeight - rect.bottom
      const spaceAbove = rect.top
      if (spaceBelow < 280 && spaceAbove > spaceBelow) {
        setColorDropdownDirection('up')
      } else {
        setColorDropdownDirection('down')
      }
    }
  }, [showColorDropdown])

  const togglePtaDropdown = () => {
    if (!showPtaDropdown && ptaDropdownRef.current) {
      const rect = ptaDropdownRef.current.getBoundingClientRect()
      const spaceBelow = window.innerHeight - rect.bottom
      const spaceAbove = rect.top
      if (spaceBelow < 280 && spaceAbove > spaceBelow) {
        setPtaDropdownDirection('up')
      } else {
        setPtaDropdownDirection('down')
      }
    }
    setShowPtaDropdown(prev => !prev)
  }

  const toggleColorDropdown = () => {
    if (!showColorDropdown && colorDropdownRef.current) {
      const rect = colorDropdownRef.current.getBoundingClientRect()
      const spaceBelow = window.innerHeight - rect.bottom
      const spaceAbove = rect.top
      if (spaceBelow < 280 && spaceAbove > spaceBelow) {
        setColorDropdownDirection('up')
      } else {
        setColorDropdownDirection('down')
      }
    }
    setShowColorDropdown(prev => !prev)
  }

  // Real-time Custom Colors state
  const [customColors, setCustomColors] = useState(() => {
    try {
      const sid = user?.shop_id
      const saved = sid ? localStorage.getItem(`shop_custom_colors_${sid}`) : null
      return saved ? JSON.parse(saved) : []
    } catch {
      return []
    }
  })
  const [newCustomColor, setNewCustomColor] = useState('')

  // Real-time Custom PTA Statuses state
  const [customPtaStatuses, setCustomPtaStatuses] = useState(() => {
    try {
      const sid = user?.shop_id
      const saved = sid ? localStorage.getItem(`shop_custom_pta_${sid}`) : null
      return saved ? JSON.parse(saved) : []
    } catch {
      return []
    }
  })
  const [newCustomPta, setNewCustomPta] = useState('')

  // Combined PTA statuses list
  const allPtaStatuses = [
    ...customPtaStatuses,
    ...DEFAULT_PTA_STATUSES.filter(s => !customPtaStatuses.includes(s))
  ]

  const handleAddCustomColor = () => {
    const trimmed = newCustomColor.trim()
    if (!trimmed) return
    if (!customColors.includes(trimmed)) {
      const updated = [trimmed, ...customColors]
      setCustomColors(updated)
      if (user?.shop_id) {
        localStorage.setItem(`shop_custom_colors_${user.shop_id}`, JSON.stringify(updated))
      }
    }
    setPhoneForm(prev => ({ ...prev, color: trimmed }))
    setNewCustomColor('')
    setShowColorDropdown(false)
  }

  const handleRemoveCustomColor = (colorToRemove) => {
    const updated = customColors.filter(c => c !== colorToRemove)
    setCustomColors(updated)
    if (user?.shop_id) {
      localStorage.setItem(`shop_custom_colors_${user.shop_id}`, JSON.stringify(updated))
    }
  }

  const handleAddCustomPta = () => {
    const trimmed = newCustomPta.trim()
    if (!trimmed) return
    if (!allPtaStatuses.includes(trimmed)) {
      const updated = [trimmed, ...customPtaStatuses]
      setCustomPtaStatuses(updated)
      if (user?.shop_id) {
        localStorage.setItem(`shop_custom_pta_${user.shop_id}`, JSON.stringify(updated))
      }
    }
    setPhoneForm(prev => ({ ...prev, pta_status: trimmed }))
    setNewCustomPta('')
    setShowPtaDropdown(false)
  }

  const handleRemoveCustomPta = (statusToRemove) => {
    const updated = customPtaStatuses.filter(s => s !== statusToRemove)
    setCustomPtaStatuses(updated)
    if (user?.shop_id) {
      localStorage.setItem(`shop_custom_pta_${user.shop_id}`, JSON.stringify(updated))
    }
  }

  // Load bank accounts
  const loadBankAccounts = async () => {
    if (!user?.shop_id) return
    try {
      const list = await getBankAccounts(user.shop_id)
      setBankAccounts(list)
      setSelectedBankAccountId(prev => {
        if (prev) return prev
        const def = list.find(a => a.is_default)
        return def ? String(def.id) : ''
      })
    } catch (err) {
      console.warn('Failed to load bank accounts:', err)
    }
  }

  useEffect(() => {
    loadBankAccounts()
  }, [user?.shop_id])

  // Click outside listener for model, color, and pta popovers
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (modelDropdownRef.current && !modelDropdownRef.current.contains(e.target)) {
        setShowModelDropdown(false)
      }
      if (colorDropdownRef.current && !colorDropdownRef.current.contains(e.target)) {
        setShowColorDropdown(false)
      }
      if (ptaDropdownRef.current && !ptaDropdownRef.current.contains(e.target)) {
        setShowPtaDropdown(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  // Calculations
  const totalCost = phoneCart.reduce((sum, p) => sum + (parseFloat(p.cost_price) || 0) + (parseFloat(p.additional_costs) || 0), 0)
  // Credit purchases default to 0 paid unless user explicitly enters an advance/partial payment amount
  const isSplit = paymentType === 'split'
  const splitTendersTotal = splitPayments.reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0)
  const effectivePaid = isSplit
    ? Math.min(totalCost, splitTendersTotal)
    : paymentType === 'credit'
    ? (paidAmount === '' ? 0 : (parseFloat(paidAmount) || 0))
    : (paidAmount === '' ? totalCost : (parseFloat(paidAmount) || 0))
  const remainingBalance = Math.max(0, totalCost - effectivePaid)

  // Selected Bank Account
  const selectedBankAccount = bankAccounts.find(b => String(b.id) === String(selectedBankAccountId))

  // Autocomplete Model & Color derivations
  const matchingIphoneModels = searchIphoneModels(phoneForm.model)
  const officialModelColors = IPHONE_MODELS.find(
    m => m.name.toLowerCase() === phoneForm.model.trim().toLowerCase()
  )?.colors || []

  function updateSecondaryImei(value) {
    secondaryEntered.current = Boolean(value)
    setPhoneForm(prev => ({ ...prev, imei_2: value }))
  }

  function updatePrimaryImei(value, immediate = false) {
    clearTimeout(lookupTimeoutRef.current)
    lookupVersion.current++
    const keepSecondary = secondaryEntered.current
    setPhoneForm(prev => ({ ...prev, imei_1: value, imei_2: keepSecondary ? prev.imei_2 : '' }))
    setHistoryMatch(null)
    if (immediate) performImeiLookup(value)
    else lookupTimeoutRef.current = setTimeout(() => performImeiLookup(value), 350)
  }

  // Focus IMEI 1 input on load
  useEffect(() => {
    imeiInputRef.current?.focus()
    return () => clearTimeout(lookupTimeoutRef.current)
  }, [])

  // 🔍 Smart IMEI Auto-Fetch for Customer Phone Buy-Backs
  const performImeiLookup = async (imeiRaw) => {
    clearTimeout(lookupTimeoutRef.current)
    const version = ++lookupVersion.current
    const cleanImei = String(imeiRaw || '').replace(/[^0-9]/g, '')
    if (cleanImei.length < 8) {
      setImeiLookupLoading(false)
      setHistoryMatch(null)
      return
    }

    setImeiLookupLoading(true)
    try {
      let foundPhone = null

      // 1. Check local Dexie first for instant response
      try {
        const localPhones = (await db.phones?.toArray()) || []
        foundPhone = localPhones.find(p =>
          (String(p.imei_1 || '').replace(/[^0-9]/g, '') === cleanImei ||
           String(p.imei_2 || '').replace(/[^0-9]/g, '') === cleanImei) &&
          String(p.shop_id) === String(user.shop_id)
        )
      } catch (_) {}

      // 2. Query Supabase if online and not found locally
      if (!foundPhone && navigator.onLine) {
        const { data } = await supabase
          .from('phones')
          .select('*')
          .eq('shop_id', user.shop_id)
          .or(`imei_1.eq.${cleanImei},imei_2.eq.${cleanImei}`)
          .order('id', { ascending: false })
          .limit(1)
          .maybeSingle()
        if (data) foundPhone = data
      }

      if (foundPhone) {
        // Query last sale for this phone to get the customer who bought it
        let saleInfo = null
        if (navigator.onLine) {
          try {
            const { data: saleItems } = await supabase
              .from('sale_items')
              .select('id, sale_id, price, cost_price, created_at, sales(id, customer_name, customer_id, created_at, total_amount)')
              .eq('phone_id', foundPhone.id)
              .order('created_at', { ascending: false })
              .limit(1)

            if (saleItems && saleItems.length > 0) {
              saleInfo = saleItems[0]
            }
          } catch (_) {}
        }

        // Offline fallback for sale history
        if (!saleInfo) {
          try {
            const localItems = (await db.sale_items?.toArray()) || []
            const localSales = (await db.sales?.toArray()) || []
            const matchedItem = localItems.find(i =>
              i.phone_id === foundPhone.id ||
              (i.imei_snapshot && JSON.stringify(i.imei_snapshot).includes(cleanImei))
            )
            if (matchedItem) {
              const matchedSale = localSales.find(s => s.id === matchedItem.sale_id)
              saleInfo = { ...matchedItem, sales: matchedSale }
            }
          } catch (_) {}
        }

        const originalBuyer = foundPhone.customer_name || saleInfo?.sales?.customer_name || 'Customer'
        const originalPhone = foundPhone.customer_phone || ''
        const originalPrice = Number(foundPhone.sale_price || saleInfo?.price || 0)
        const originalCost = Number(foundPhone.cost_price || saleInfo?.cost_price || 0)
        const soldDate = foundPhone.sold_at || saleInfo?.created_at || saleInfo?.sales?.created_at
        const invoiceNo = foundPhone.invoice_no || saleInfo?.sales?.id || saleInfo?.sale_id

        const match = {
          phoneId: foundPhone.id,
          brand: foundPhone.brand,
          model: foundPhone.model,
          storage: foundPhone.storage || '128GB',
          color: foundPhone.color || '',
          pta_status: foundPhone.pta_status || 'PTA Approved',
          imei_1: foundPhone.imei_1,
          imei_2: foundPhone.imei_2 || '',
          originalBuyer,
          originalPhone,
          originalPrice,
          originalCost,
          soldDate,
          invoiceNo,
          status: foundPhone.status
        }

        if (version !== lookupVersion.current) return
        setHistoryMatch(match)

        const keepSecondary = secondaryEntered.current
        setPhoneForm(prev => ({
          ...prev,
          brand: match.brand || prev.brand,
          model: match.model || prev.model,
          storage: match.storage || prev.storage,
          color: match.color || prev.color,
          pta_status: match.pta_status || prev.pta_status,
          imei_2: keepSecondary ? prev.imei_2 : (String(match.imei_2).replace(/\D/g, '') === cleanImei
            ? match.imei_1 : match.imei_2) || '',
          condition: 'Used',
          sale_price: prev.sale_price || (originalPrice ? String(Math.round(originalPrice * 0.95)) : ''),
          notes: prev.notes || (soldDate ? `[Customer Buy-Back: Originally sold on ${new Date(soldDate).toLocaleDateString()} to ${originalBuyer}]` : `[Buy-Back from ${originalBuyer}]`)
        }))
      } else if (version === lookupVersion.current) {
        setHistoryMatch(null)
      }
    } catch (e) {
      console.warn('IMEI lookup error:', e)
    } finally {
      if (version === lookupVersion.current) setImeiLookupLoading(false)
    }
  }

  // 1-Click Set Customer as Seller
  const handleSetCustomerAsSeller = async (custName, custPhone) => {
    if (!custName || custName === 'Walk-in Customer' || custName === 'Customer') return
    const existing = suppliers.find(s => s.name?.toLowerCase().trim() === custName.toLowerCase().trim())
    if (existing) {
      setSupplierId(String(existing.id))
      setSuccessMsg(`👤 Selected "${existing.name}" as seller for this buy-back!`)
      return
    }

    try {
      const { data, error } = await supabase.from('suppliers').insert([{
        name: custName.trim(),
        phone: custPhone?.trim() || '',
        shop_id: user.shop_id,
        balance: 0
      }]).select().single()

      if (error) throw error
      if (data) {
        setSupplierId(String(data.id))
        setSuccessMsg(`👤 Created & selected "${data.name}" as seller!`)
        if (onQuickAddSupplier) onQuickAddSupplier(data)
      }
    } catch (err) {
      console.warn('Auto-create supplier notice:', err)
      setNewSupplierName(custName)
      setNewSupplierPhone(custPhone || '')
      setShowSupplierModal(true)
    }
  }

  const handleAddPhoneToCart = (e) => {
    e.preventDefault()
    setErrorMsg('')

    const imei1 = phoneForm.imei_1.trim()
    const imei2 = phoneForm.imei_2.trim()

    if (!imei1) {
      setErrorMsg('IMEI 1 is required!')
      imeiInputRef.current?.focus()
      return
    }

    if (!phoneForm.brand || !phoneForm.model.trim()) {
      setErrorMsg('Brand and Model are required!')
      return
    }

    const costNum = parseFloat(phoneForm.cost_price)
    if (!phoneForm.cost_price || isNaN(costNum) || costNum <= 0) {
      setErrorMsg('Cost Price is compulsory and must be greater than 0!')
      return
    }

    if (imei2 && imei1 === imei2) {
      setErrorMsg('IMEI 1 and IMEI 2 cannot be identical!')
      return
    }

    // Prevent re-purchasing device that is already in-stock
    if (historyMatch && historyMatch.status === 'in_stock') {
      setErrorMsg(`Device with IMEI ${imei1} (${historyMatch.brand} ${historyMatch.model}) is already IN STOCK in your inventory!`)
      return
    }

    // Check duplicate in current cart
    const existsInCart = phoneCart.some(p =>
      p.imei_1 === imei1 ||
      (p.imei_2 && p.imei_2 === imei1) ||
      (imei2 && (p.imei_1 === imei2 || p.imei_2 === imei2))
    )

    if (existsInCart) {
      setErrorMsg(`IMEI (${imei1}) is already added to this purchase batch!`)
      return
    }

    const newPhone = {
      ...phoneForm,
      id: crypto.randomUUID(),
      imei_1: imei1,
      imei_2: imei2 || null,
      model: phoneForm.model.trim(),
      cost_price: parseFloat(phoneForm.cost_price) || 0,
      additional_costs: parseFloat(phoneForm.additional_costs) || 0,
      sale_price: parseFloat(phoneForm.sale_price) || 0
    }

    setPhoneCart(prev => [newPhone, ...prev])

    // Reset IMEI fields and model, keep brand/storage/condition for rapid batch entry
    clearTimeout(lookupTimeoutRef.current)
    lookupVersion.current++
    secondaryEntered.current = false
    setImeiLookupLoading(false)
    setPhoneForm(prev => ({
      ...prev,
      imei_1: '',
      imei_2: '',
      notes: ''
    }))
    setHistoryMatch(null)

    imeiInputRef.current?.focus()
  }

  const handleRemoveFromCart = (id) => {
    setPhoneCart(prev => prev.filter(p => p.id !== id))
  }

  const handleCreateSupplier = async (e) => {
    e.preventDefault()
    if (!newSupplierName.trim()) return
    setSavingSupplier(true)
    try {
      const payload = {
        name: newSupplierName.trim(),
        phone: newSupplierPhone.trim(),
        shop_id: user.shop_id,
        balance: 0
      }
      const { data, error } = await supabase.from('suppliers').insert([payload]).select().single()
      if (error) throw error
      if (data) {
        await db.suppliers.put(data)
        if (onQuickAddSupplier) onQuickAddSupplier(data)
        setSupplierId(String(data.id))
        setShowSupplierModal(false)
        setNewSupplierName('')
        setNewSupplierPhone('')
      }
    } catch (err) {
      notify('Error creating supplier: ' + err.message)
    } finally {
      setSavingSupplier(false)
    }
  }

  const handlePostPurchase = async () => {
    if (phoneCart.length === 0) {
      setErrorMsg('Add at least one phone to the batch.')
      return
    }
    if (!supplierId) {
      setErrorMsg('Please select a supplier.')
      return
    }

    setSubmitting(true)
    setErrorMsg('')
    setSuccessMsg('')
    const savedPhonesList = []; const savedItemsList = [];

    try {
      const phonesPayload = phoneCart.map(p => ({
        imei_1: p.imei_1.trim(),
        imei_2: p.imei_2 ? p.imei_2.trim() : null,
        brand: p.brand || 'Unknown',
        model: p.model || 'Unknown',
        storage: p.storage || null,
        color: p.color || null,
        condition: normalizeCondition(p.condition),
        pta_status: normalizePtaStatus(p.pta_status),
        cost_price: parseFloat(p.cost_price) || 0,
        additional_costs: parseFloat(p.additional_costs) || 0,
        sale_price: parseFloat(p.sale_price) || 0,
        notes: p.notes ? `${p.notes} [PTA: ${p.pta_status}]` : `[PTA: ${p.pta_status}]`
      }))

      // Sanitize split payments
      let appliedSplitPayments = []
      if (paymentType === 'split') {
        appliedSplitPayments = splitPayments
          .filter(p => (parseFloat(p.amount) || 0) > 0)
          .map(p => {
            const acc = bankAccounts.find(a => String(a.id) === String(p.account_id))
            return {
              method: p.method || 'cash',
              provider: p.provider || (p.method !== 'cash' ? p.method : null),
              amount: parseFloat(p.amount) || 0,
              ref: p.ref?.trim() || null,
              account_id: p.account_id ? Number(p.account_id) : (acc ? acc.id : null),
              account_name: acc?.account_name || (p.method === 'cash' ? 'Cash in Hand' : p.method),
              bank_name: acc?.bank_name || null
            }
          })

        if (appliedSplitPayments.length === 0) {
          setShowSplitModal(true)
          throw new Error('Please configure at least one payment method with an amount in Split Payment!')
        }
      }

      // Determine effective payment type
      const isBankSelected = Boolean(selectedBankAccountId)
      const effectivePaymentType = paymentType === 'split'
        ? 'split'
        : (isBankSelected || paymentType === 'bank' ? 'bank' : paymentType)
      const isBankPurchase = effectivePaymentType === 'bank' && selectedBankAccountId
      const selectedBank = isBankPurchase ? bankAccounts.find(b => String(b.id) === String(selectedBankAccountId)) : null

      // Build effective purchase notes
      let effectiveNotes = purchaseNotes?.trim() || ''
      let paymentDetailsObj = null

      if (effectivePaymentType === 'split') {
        paymentDetailsObj = appliedSplitPayments
        const parts = appliedSplitPayments.map(p => {
          const name = p.bank_name ? `${p.bank_name} (${p.account_name})` : p.account_name
          return `${name}: Rs. ${Number(p.amount).toLocaleString()}${p.ref ? ` [Ref: ${p.ref}]` : ''}`
        })
        const splitTag = `[Paid via Split: ${parts.join(' | ')}]`
        effectiveNotes = effectiveNotes ? `${effectiveNotes} ${splitTag}` : splitTag
      } else if (selectedBank && effectivePaid > 0) {
        paymentDetailsObj = {
          bank_account_id: selectedBank.id,
          bank_name: selectedBank.bank_name,
          account_name: selectedBank.account_name
        }
        const bankTag = `[Paid via ${selectedBank.bank_name ? `${selectedBank.bank_name} - ` : ''}${selectedBank.account_name}]`
        effectiveNotes = effectiveNotes ? `${effectiveNotes} ${bankTag}` : bankTag
      } else if (effectivePaymentType === 'cash' && effectivePaid > 0) {
        const cashTag = `[Paid via Cash in Hand]`
        effectiveNotes = effectiveNotes ? `${effectiveNotes} ${cashTag}` : cashTag
      }

      // Pre-check for customer buy-backs (phones previously sold or in database)
      // Both IMEIs of every phone, matched against both IMEI columns (a phone recorded
      // with its IMEIs the other way round is still recognised). Only letters and digits,
      // so the values are safe inside the filter.
      const cleanImei = (v) => String(v || '').replace(/[^0-9A-Za-z]/g, '')
      const imeiList = [...new Set(phoneCart.flatMap(p => [cleanImei(p.imei_1), cleanImei(p.imei_2)]).filter(Boolean))]
      let hasBuyBacks = false
      try {
        const imeiCsv = imeiList.join(',')
        const { data: exPhones } = await supabase
          .from('phones')
          .select('id, imei_1, imei_2, status, brand, model')
          .eq('shop_id', user.shop_id)
          .or(`imei_1.in.(${imeiCsv}),imei_2.in.(${imeiCsv})`)

        if (exPhones && exPhones.length > 0) {
          const inStock = exPhones.find(p => p.status === 'in_stock')
          if (inStock) {
            throw new Error(`Device with IMEI ${inStock.imei_1} (${inStock.brand} ${inStock.model}) is already IN STOCK in your inventory!`)
          }
          // Devices exist in database but were previously sold/returned -> Customer Buy-Back
          hasBuyBacks = true
        }
      } catch (chkErr) {
        if (chkErr.message?.includes('already IN STOCK')) throw chkErr
      }

      let rpcData = null, rpcError = null
      {
        // sql/fix_phone_purchase_atomic.sql: all-or-nothing, buy-backs included
        const primaryRes = await supabase.rpc('record_phone_purchase', {
          p_supplier_id: parseInt(supplierId),
          p_branch_id: user.branch_id || null,
          p_phones: phonesPayload,
          p_total_amount: totalCost,
          p_paid_amount: effectivePaid,
          p_payment_type: effectivePaymentType,
          p_notes: effectiveNotes || null
        })

        if (primaryRes.error && (primaryRes.error.code === 'PGRST202' || primaryRes.error.message?.includes('schema cache'))) {
          console.warn('Falling back to legacy record_phone_purchase signature...', primaryRes.error.message)
          const fallbackRes = await supabase.rpc('record_phone_purchase', {
            p_supplier_id: parseInt(supplierId),
            p_phones: phonesPayload,
            p_total_amount: totalCost,
            p_paid_amount: effectivePaid,
            p_payment_method: effectivePaymentType,
            p_remarks: effectiveNotes || null
          })
          rpcData = fallbackRes.data
          rpcError = fallbackRes.error
        } else {
          rpcData = primaryRes.data
          rpcError = primaryRes.error
        }
      }

      // The step-by-step save below is used only when the database function cannot do
      // this purchase at all: not installed, or an old version without buy-back support
      // (duplicate IMEI). Any other refusal means nothing was saved: show it and stop,
      // so a purchase is never saved twice.
      const rpcErrText = `${rpcError?.code || ''} ${rpcError?.message || ''}`
      const rpcMissing = Boolean(rpcError) && (rpcError.code === 'PGRST202' || /could not find the function|schema cache/i.test(rpcErrText))
      const oldRpcNoBuyBack = hasBuyBacks && (
        (rpcError && (rpcError.code === '23505' || /duplicate key|uq_shop_imei/i.test(rpcErrText))) ||
        (rpcData && rpcData.success === false && /already|duplicate/i.test(rpcData.error || '') && !/in stock/i.test(rpcData.error || ''))
      )
      if ((rpcError && !rpcMissing && !oldRpcNoBuyBack) || (!rpcError && rpcData && rpcData.success === false && !oldRpcNoBuyBack)) {
        throw new Error(rpcError?.message || rpcData?.error || 'Purchase was refused by the server')
      }

      if (rpcMissing || oldRpcNoBuyBack) {
        console.warn('PhonePurchasePanel: RPC failed (' + (rpcError?.message || rpcData?.error) + '). Falling back to direct database insert...')

        // 1. Insert or Reuse Purchase Record
        let purchaseId = rpcData?.purchase_id || null
        if (!purchaseId) {
          const purchaseRecord = {
            shop_id: user.shop_id,
            branch_id: user.branch_id || null,
            user_id: user.id || null,
            supplier_id: parseInt(supplierId),
            total_amount: totalCost,
            net_amount: totalCost,
            paid_amount: effectivePaid,
            amount_paid: effectivePaid,
            payment_method: effectivePaymentType,
            payment_type: effectivePaymentType,
            payment_details: paymentDetailsObj,
            remarks: effectiveNotes || null,
            notes: effectiveNotes || null,
            status: 'completed',
            created_at: new Date().toISOString()
          }

          let pRes = await supabase.from('purchases').insert([purchaseRecord]).select().single()
          if (pRes.error) {
            const corePurchase = {
              shop_id: user.shop_id,
              supplier_id: parseInt(supplierId),
              total_amount: totalCost,
              net_amount: totalCost,
              paid_amount: effectivePaid,
              amount_paid: effectivePaid,
              payment_method: effectivePaymentType,
              payment_type: effectivePaymentType,
              payment_details: paymentDetailsObj,
              remarks: effectiveNotes || null
            }
            pRes = await supabase.from('purchases').insert([corePurchase]).select().single()
          }

          if (pRes.error) throw pRes.error
          purchaseId = pRes.data.id
        }

        // 2. Insert or Re-activate Phones & Purchase Items (handles Customer Buy-Backs)
        for (const phoneItem of phoneCart) {
          const cleanCondition = normalizeCondition(phoneItem.condition)
          const cleanPta = phoneItem.pta_status || 'approved'
          const costVal = parseFloat(phoneItem.cost_price) || 0
          const saleVal = parseFloat(phoneItem.sale_price) || 0
          const imei1Val = phoneItem.imei_1?.trim()
          const imei2Val = phoneItem.imei_2?.trim() || null

          // Check if phone already exists in this shop (e.g. previously sold device being bought back)
          let existingPhone = null
          try {
            const keys = [cleanImei(imei1Val), cleanImei(imei2Val)].filter(Boolean).join(',')
            const { data: exRows } = await supabase
              .from('phones')
              .select('*')
              .eq('shop_id', user.shop_id)
              .or(`imei_1.in.(${keys}),imei_2.in.(${keys})`)
              .order('id', { ascending: false })
            // Prefer the record whose first IMEI matches
            const exData = (exRows || []).find(r => r.imei_1 === imei1Val) || (exRows || [])[0]
            if (exData) existingPhone = exData
          } catch (_) {}

          let savedPhone = null

          if (existingPhone) {
            if (existingPhone.status === 'in_stock') {
              throw new Error(`Phone with IMEI ${imei1Val} (${existingPhone.brand} ${existingPhone.model}) is already IN STOCK in your inventory.`)
            }

            // Previously sold or returned device -> Re-activate to 'in_stock'
            const phoneUpdate = {
              branch_id: user.branch_id || null,
              brand: phoneItem.brand?.trim() || existingPhone.brand,
              model: phoneItem.model?.trim() || existingPhone.model,
              storage: phoneItem.storage || existingPhone.storage,
              color: phoneItem.color || existingPhone.color,
              condition: cleanCondition,
              pta_status: cleanPta,
              cost_price: costVal,
              additional_costs: parseFloat(phoneItem.additional_costs) || 0,
              sale_price: saleVal,
              selling_price: saleVal,
              expected_sale_price: saleVal,
              supplier_id: parseInt(supplierId),
              purchase_id: purchaseId,
              status: 'in_stock',
              sold_at: null,
              sale_id: null,
              notes: phoneItem.notes || null,
              updated_at: new Date().toISOString()
            }

            const { data: uData, error: uErr } = await supabase
              .from('phones')
              .update(phoneUpdate)
              .eq('id', existingPhone.id)
              .select()
              .single()

            if (uErr) throw uErr
            savedPhone = uData || { ...existingPhone, ...phoneUpdate }
          } else {
            // New phone never seen before
            const phoneRecord = {
              shop_id: user.shop_id,
              branch_id: user.branch_id || null,
              imei_1: imei1Val,
              imei_2: imei2Val,
              brand: phoneItem.brand?.trim() || 'Unknown',
              model: phoneItem.model?.trim() || 'Unknown Phone',
              storage: phoneItem.storage || null,
              color: phoneItem.color || null,
              condition: cleanCondition,
              pta_status: cleanPta,
              cost_price: costVal,
              additional_costs: parseFloat(phoneItem.additional_costs) || 0,
              sale_price: saleVal,
              selling_price: saleVal,
              expected_sale_price: saleVal,
              supplier_id: parseInt(supplierId),
              purchase_id: purchaseId,
              status: 'in_stock',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString()
            }

            let phoneRes = await supabase.from('phones').insert([phoneRecord]).select().single()
            if (phoneRes.error) {
              const corePhone = {
                shop_id: user.shop_id,
                imei_1: imei1Val,
                brand: phoneItem.brand?.trim() || 'Unknown',
                model: phoneItem.model?.trim() || 'Unknown Phone',
                cost_price: costVal,
                additional_costs: parseFloat(phoneItem.additional_costs) || 0,
                sale_price: saleVal,
                supplier_id: parseInt(supplierId),
                purchase_id: purchaseId,
                status: 'in_stock'
              }
              phoneRes = await supabase.from('phones').insert([corePhone]).select().single()
            }

            if (phoneRes.error) throw phoneRes.error
            savedPhone = phoneRes.data
          }

          if (savedPhone) {
            savedPhonesList.push(savedPhone)
            const phoneDisplayName = `${savedPhone.brand} ${savedPhone.model}${savedPhone.storage ? ` ${savedPhone.storage}` : ''}`.trim()
            // Insert Purchase Item with explicit product_name & imei_list
            const itemRecord = {
              purchase_id: purchaseId,
              phone_id: savedPhone.id,
              product_name: phoneDisplayName,
              quantity: 1,
              unit_price: costVal,
              cost_price: costVal,
              additional_costs: parseFloat(phoneItem.additional_costs) || 0,
              total_price: costVal + (parseFloat(phoneItem.additional_costs) || 0),
              subtotal: costVal + (parseFloat(phoneItem.additional_costs) || 0),
              imei_list: [savedPhone.imei_1]
            }
            try {
              const { data: piData } = await supabase.from('purchase_items').insert([itemRecord]).select()
              if (piData && piData[0]) savedItemsList.push(piData[0])
            } catch (piErr) {
              try {
                const { data: minPi } = await supabase.from('purchase_items').insert([{
                  purchase_id: purchaseId,
                  phone_id: savedPhone.id,
                  quantity: 1,
                  cost_price: costVal,
                  subtotal: costVal
                }]).select()
                if (minPi && minPi[0]) savedItemsList.push(minPi[0])
              } catch (_) {}
            }

            // Insert phone_history audit entry
            try {
              await supabase.from('phone_history').insert([{
                phone_id: savedPhone.id,
                shop_id: user.shop_id,
                branch_id: user.branch_id || null,
                action: existingPhone ? 'BUY_BACK' : 'PURCHASED',
                previous_status: existingPhone ? existingPhone.status : null,
                new_status: 'in_stock',
                user_id: user.id || null,
                details: {
                  purchase_id: purchaseId,
                  supplier_id: parseInt(supplierId),
                  cost_price: costVal,
                  imei_1: savedPhone.imei_1,
                  is_buyback: Boolean(existingPhone)
                }
              }])
            } catch (_) {}
          }
        }



        // 4. Record Supplier Payment if paid > 0
        if (effectivePaid > 0) {
          try {
            // Linked to this bill, so deleting the bill later removes the payment with it
            await insertBillPayment({
              shop_id: user.shop_id,
              branch_id: user.branch_id || null,
              supplier_id: parseInt(supplierId),
              amount: effectivePaid,
              payment_method: effectivePaymentType,
              payment_type: 'payment',
              description: `Payment for Phone Purchase PR-${purchaseId} (${effectivePaymentType})`
            }, purchaseId)
          } catch (_) {}
        }

        // (supplier balance: added once below, for both paths)

        rpcData = {
          success: true,
          purchase_id: purchaseId,
          phones_count: phoneCart.length
        }
      }

      // Ensure purchase record in DB has payment_type, payment_method and payment_details set correctly
      if (rpcData?.purchase_id) {
        const pUpdates = {
          payment_type: effectivePaymentType,
          payment_method: effectivePaymentType,
          payment_details: paymentDetailsObj,
          remarks: effectiveNotes || null,
          notes: effectiveNotes || null
        }
        try {
          await supabase.from('purchases').update(pUpdates).eq('id', rpcData.purchase_id)
        } catch (_) {}
        try {
          await db.purchases?.update(rpcData.purchase_id, pUpdates)
        } catch (_) {}
      }

      // Cache phones and full purchases locally in Dexie with authentic database IDs
      try {
        if (db.phones) {
          // Cache the rows the server saved. The purchase cart's ids are temporary
          // browser UUIDs; caching those let POS send them to process_phone_sale
          // ("invalid input syntax for type integer").
          let toCache = savedPhonesList
          if (toCache.length === 0 && rpcData?.purchase_id) {
            const { data: serverPhones } = await supabase.from('phones')
              .select('*').eq('shop_id', user.shop_id).eq('purchase_id', rpcData.purchase_id)
            toCache = serverPhones || []
          }
          if (toCache.length > 0) {
            // Drop any earlier local copies of these IMEIs that carry a temporary id
            const imeis = new Set(toCache.map(p => String(p.imei_1 || '')).filter(Boolean))
            const stale = (await db.phones.toArray().catch(() => []))
              .filter(p => imeis.has(String(p.imei_1 || '')) && !/^\d+$/.test(String(p.id)))
              .map(p => p.id)
            if (stale.length > 0) await db.phones.bulkDelete(stale).catch(() => {})
            await db.phones.bulkPut(JSON.parse(JSON.stringify(toCache)))
          }
        }
        if (db.purchases && rpcData?.purchase_id) {
          const fullItems = (typeof savedItemsList !== 'undefined' && savedItemsList.length > 0)
            ? savedItemsList
            : (savedPhonesList || []).map(ph => ({
                id: `pi-${ph.id}`,
                purchase_id: rpcData.purchase_id,
                phone_id: ph.id,
                product_name: `${ph.brand} ${ph.model}${ph.storage ? ` ${ph.storage}` : ''}`.trim(),
                quantity: 1,
                unit_price: ph.cost_price || 0,
                cost_price: ph.cost_price || 0,
                total_price: ph.cost_price || 0,
                subtotal: ph.cost_price || 0,
                phones: ph,
                imei_list: [ph.imei_1]
              }))
          const fullPurchase = {
            id: rpcData.purchase_id,
            shop_id: user.shop_id,
            supplier_id: parseInt(supplierId),
            total_amount: totalCost,
            paid_amount: effectivePaid,
            payment_type: effectivePaymentType,
            payment_method: effectivePaymentType,
            created_at: new Date().toISOString(),
            purchase_items: fullItems
          }
          await db.purchases.put(fullPurchase).catch(() => {})
          if (db.purchase_items && fullItems.length > 0) {
            await db.purchase_items.bulkPut(fullItems).catch(() => {})
          }
        }
      } catch (cacheErr) {
        console.warn('Local Dexie cache notice:', cacheErr)
      }

      // Synchronize supplier outstanding_balance and balance both online and in local Dexie
      // Added once, as a change applied by the database (no cut-off at zero, so a
      // supplier advance is kept)
      let supplierBalanceWarning = ''
      if (supplierId) {
        const balanceDelta = totalCost - effectivePaid
        const balRes = await adjustSupplierBalance(parseInt(supplierId), balanceDelta)
        if (!balRes.ok) {
          console.error('Phone purchase: supplier balance not updated:', balRes.error)
          supplierBalanceWarning = ` Supplier balance could not be updated (${balRes.error}); please add Rs. ${balanceDelta.toLocaleString()} manually.`
        }
      }

      // Automatically deduct from chosen bank account or cash drawer
      let bankDeductionResult = null
      if (effectivePaymentType === 'split' && effectivePaid > 0) {
        try {
          await recordPurchaseToAccounts({
            shopId: user.shop_id,
            purchaseId: rpcData.purchase_id,
            paymentType: 'split',
            paymentMethod: 'split',
            paymentDetails: appliedSplitPayments,
            totalPaid: effectivePaid,
            description: `Phone Purchase PR-${rpcData.purchase_id} (${phoneCart.length} phones)`
          })
          const updated = await getBankAccounts(user.shop_id)
          setBankAccounts(updated)
        } catch (splitErr) {
          console.warn('Split account deduction warning:', splitErr)
        }
      } else if (effectivePaymentType === 'bank' && selectedBankAccountId && effectivePaid > 0) {
        try {
          bankDeductionResult = await deductBankBalance({
            shopId: user.shop_id,
            accountId: Number(selectedBankAccountId),
            amount: effectivePaid,
            purchaseId: rpcData.purchase_id,
            description: `Phone Purchase PR-${rpcData.purchase_id} (${phoneCart.length} phones)`
          })
          const updated = await getBankAccounts(user.shop_id)
          setBankAccounts(updated)
        } catch (bankErr) {
          console.warn('Bank balance deduction warning:', bankErr)
        }
      } else if (effectivePaymentType === 'cash' && effectivePaid > 0) {
        try {
          const cashAcc = await findOrCreateAccountForPayment({ shopId: user.shop_id, method: 'cash', accounts: bankAccounts })
          if (cashAcc) {
            await deductBankBalance({
              shopId: user.shop_id,
              accountId: Number(cashAcc.id),
              amount: effectivePaid,
              purchaseId: rpcData.purchase_id,
              description: `Cash Purchase PR-${rpcData.purchase_id} (${phoneCart.length} phones)`
            })
            const updated = await getBankAccounts(user.shop_id)
            setBankAccounts(updated)
          }
        } catch (cErr) {
          console.warn('Cash balance deduction warning:', cErr)
        }
      }

      const phonesCountAdded = rpcData.phones_count || rpcData.phone_count || phoneCart.length
      const bankNotice = bankDeductionResult
        ? ` Paid Rs. ${effectivePaid.toLocaleString()} from ${selectedBank?.account_name || 'Bank Account'}.`
        : effectivePaymentType === 'cash' && effectivePaid > 0
          ? ` Paid Rs. ${effectivePaid.toLocaleString()} in Cash.`
          : ''

      setSuccessMsg(`✅ Purchase PR-${rpcData.purchase_id} recorded successfully! ${phonesCountAdded} phones added to inventory.${bankNotice}${supplierBalanceWarning}`)
      setPhoneCart([])
      setPaidAmount('')
      setPurchaseNotes('')
      setSplitPayments([])

      // Instant broadcast to POS, Inventory, and other tabs
      try {
        localStorage.setItem('phones_updated_at', String(Date.now()))
        window.dispatchEvent(new CustomEvent('phones-updated', { detail: { timestamp: Date.now() } }))
        window.dispatchEvent(new CustomEvent('inventory-updated', { detail: { timestamp: Date.now() } }))
      } catch (evtErr) {
        console.warn('Phone purchase event dispatch error:', evtErr)
      }

      if (onPurchaseComplete) {
        onPurchaseComplete(rpcData)
      }
    } catch (err) {
      console.error('Phone purchase error:', err)
      setErrorMsg(err.message || 'Failed to record purchase.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="space-y-6">
      {/* Messages */}
      {errorMsg && (
        <div className="p-4 bg-red-50 border border-red-200 text-red-700 rounded-xl flex items-center gap-2 text-sm font-semibold">
          <AlertCircle className="w-5 h-5 shrink-0 text-red-500" />
          <span>{errorMsg}</span>
        </div>
      )}
      {successMsg && (
        <div className="p-4 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl flex items-center justify-between flex-wrap gap-2 text-sm font-semibold">
          <div className="flex items-center gap-2">
            <CheckCircle className="w-5 h-5 shrink-0 text-emerald-600" />
            <span>{successMsg}</span>
          </div>
          <Link
            to="/whatsapp-queue"
            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold transition flex items-center gap-1.5 ml-auto shrink-0 shadow-xs"
          >
            <Send size={13} />
            <span>Open WhatsApp Outbox 📲</span>
          </Link>
        </div>
      )}

      {/* Main Grid: Form Left, Batch Summary Right */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">

        {/* ── Left Column: Fast Phone Entry Form (7 cols) ── */}
        <div className="lg:col-span-7 bg-white rounded-2xl border border-gray-200 shadow-sm p-4 sm:p-5">
          <div className="flex items-center justify-between border-b border-gray-100 pb-3 mb-4">
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center font-bold">
                <Smartphone className="w-5 h-5" />
              </div>
              <h2 className="font-bold text-gray-800 text-base">Scan & Add Phone</h2>
            </div>
            <span className="text-xs font-semibold text-gray-500 bg-gray-50 px-2 py-1 rounded-md">
              Barcode / Serial Scanner Ready
            </span>
          </div>

          <form onSubmit={handleAddPhoneToCart} className="space-y-4">
            {/* IMEI Row */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider">
                    IMEI 1 <span className="text-red-500">*</span>
                  </label>
                  {imeiLookupLoading && (
                    <span className="text-xs text-blue-600 font-semibold animate-pulse flex items-center gap-1">
                      <span className="w-2 h-2 rounded-full bg-blue-600 animate-ping"></span>
                      Checking History...
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <div className="relative min-w-0 flex-1">
                    <input aria-label="Scan or enter IMEI 1"
                      ref={imeiInputRef}
                      type="text"
                      required
                      placeholder="Scan or enter IMEI 1..."
                      value={phoneForm.imei_1}
                      onChange={e => updatePrimaryImei(e.target.value)}
                      onBlur={() => performImeiLookup(phoneForm.imei_1)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          performImeiLookup(phoneForm.imei_1)
                        }
                      }}
                      className={`w-full pl-9 pr-8 py-2 border rounded-xl font-mono text-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition ${
                        historyMatch ? 'border-amber-400 bg-amber-50/20' : 'border-gray-300'
                      }`}
                    />
                    <Scan className="w-4 h-4 text-gray-500 absolute left-3 top-2.5" />
                    {imeiLookupLoading && (
                      <div className="absolute right-3 top-2.5">
                        <div className="w-4 h-4 border-2 border-blue-600 border-t-transparent rounded-full animate-spin"></div>
                      </div>
                    )}
                  </div>
                  <BarcodeCamera imeiField="IMEI 1" onScan={value => updatePrimaryImei(value, true)} />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1">
                  IMEI 2 <span className="text-gray-500 font-normal">(Optional)</span>
                </label>
                <div className="flex items-center gap-2">
                  <input aria-label=" IMEI 2 (Optional) "
                    type="text"
                    placeholder="Scan or enter IMEI 2..."
                    value={phoneForm.imei_2}
                    onChange={e => updateSecondaryImei(e.target.value)}
                    className="min-w-0 flex-1 px-3 py-2 border border-gray-300 rounded-xl font-mono text-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none transition"
                  />
                  <BarcodeCamera imeiField="IMEI 2" onScan={updateSecondaryImei} />
                </div>
              </div>
            </div>

            {/* 🌟 Buy-Back / Previous Store Sale History Card */}
            {historyMatch && (
              <div className={`border rounded-[18px] p-4 text-xs shadow-xs animate-in fade-in duration-300 ${
                historyMatch.status === 'in_stock'
                  ? 'bg-rose-50 dark:bg-rose-950/20 border-rose-300 dark:border-rose-800'
                  : 'bg-gradient-to-r from-amber-500/10 via-orange-500/10 to-yellow-500/10 border-amber-300/80 dark:border-amber-500/40'
              }`}>
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <span className="text-2xl shrink-0">{historyMatch.status === 'in_stock' ? '⚠️' : '🌟'}</span>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold text-white uppercase tracking-wider ${
                          historyMatch.status === 'in_stock' ? 'bg-rose-600' : 'bg-amber-500'
                        }`}>
                          {historyMatch.status === 'in_stock' ? 'Already In Stock' : 'Device Sold by Us Before (Buy-Back)'}
                        </span>
                        <span className="text-xs text-gray-500 font-semibold">
                          {historyMatch.status === 'in_stock' ? '• Cannot be purchased again' : '• Specs Auto-Filled & Ready for Buy-Back'}
                        </span>
                      </div>
                      <h4 className="font-bold text-gray-900 dark:text-white text-sm mt-1">
                        {historyMatch.brand} {historyMatch.model} {historyMatch.storage} {historyMatch.color ? `(${historyMatch.color})` : ''}
                      </h4>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-gray-600 dark:text-gray-300 text-xs mt-1 font-medium">
                        <span>👤 Sold to: <strong className="text-gray-900 dark:text-white font-bold">{historyMatch.originalBuyer}</strong></span>
                        {historyMatch.soldDate && (
                          <span>📅 Sold Date: <strong className="text-gray-900 dark:text-white font-bold">{new Date(historyMatch.soldDate).toLocaleDateString('en-PK', { day: 'numeric', month: 'short', year: 'numeric' })}</strong></span>
                        )}
                        {historyMatch.originalPrice > 0 && (
                          <span>💰 Sold At: <strong className="text-emerald-700 dark:text-emerald-400 font-bold">Rs. {historyMatch.originalPrice.toLocaleString()}</strong></span>
                        )}
                        {historyMatch.invoiceNo && (
                          <span>🧾 Invoice: <strong className="text-blue-700 dark:text-blue-400 font-bold">#{String(historyMatch.invoiceNo).slice(-8)}</strong></span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0 self-start sm:self-center">
                    {historyMatch.originalBuyer && historyMatch.originalBuyer !== 'Walk-in Customer' && historyMatch.originalBuyer !== 'Customer' && (
                      <button
                        type="button"
                        onClick={() => handleSetCustomerAsSeller(historyMatch.originalBuyer, historyMatch.originalPhone)}
                        className="px-3.5 py-1.5 bg-amber-600 hover:bg-amber-700 active:scale-95 text-white rounded-full text-xs font-bold transition shadow-xs flex items-center gap-1.5 cursor-pointer"
                      >
                        <span>👤</span>
                        <span>Set {historyMatch.originalBuyer} as Seller</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setHistoryMatch(null)}
                      className="px-2 py-1 text-gray-500 hover:text-gray-700 text-xs font-bold cursor-pointer"
                      title="Dismiss alert"
                    >
                      ✕
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Brand, Model, Storage */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1">Brand</label>
                <select aria-label="Brand"
                  value={phoneForm.brand}
                  onChange={e => {
                    const b = e.target.value
                    setPhoneForm(prev => ({ ...prev, brand: b }))
                    if (b === 'Apple') setShowModelDropdown(true)
                  }}
                  className="w-full px-3 py-2 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none bg-white font-medium"
                >
                  {COMMON_BRANDS.map(b => (
                    <option key={b} value={b}>{b}</option>
                  ))}
                </select>
              </div>

              {/* Model field with Shorthand & Dropdown Autocomplete */}
              <div className="relative" ref={modelDropdownRef}>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider">
                    Model <span className="text-red-500">*</span>
                  </label>
                  {phoneForm.brand === 'Apple' && (
                    <span className="text-xs font-semibold text-blue-600 bg-blue-50 px-1.5 py-0.2 rounded">
                      Type 11, 14, 16, X...
                    </span>
                  )}
                </div>
                <div className="relative">
                  <input
                    type="text"
                    required
                    placeholder={phoneForm.brand === 'Apple' ? 'e.g. 11, 14, 16 Pro, X...' : 'e.g. S24 Ultra'}
                    value={phoneForm.model}
                    onChange={e => {
                      const val = e.target.value
                      setPhoneForm(prev => ({ ...prev, model: val }))
                      setShowModelDropdown(true)
                    }}
                    onFocus={() => {
                      if (phoneForm.brand === 'Apple' || !phoneForm.model) {
                        setShowModelDropdown(true)
                      }
                    }}
                    className="w-full pl-3 pr-8 py-2 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none font-medium bg-white"
                  />
                  <button
                    type="button"
                    onClick={() => setShowModelDropdown(prev => !prev)}
                    className="absolute right-2 top-2.5 text-gray-500 hover:text-gray-600 cursor-pointer"
                    title="Toggle iPhone Models Dropdown"
                  >
                    <ChevronDown className="w-4 h-4" />
                  </button>
                </div>

                {/* iPhone Models Dropdown Popover */}
                {showModelDropdown && (
                  <div className="absolute left-0 right-0 top-full mt-1.5 bg-white border border-gray-200 rounded-xl shadow-2xl z-40 max-h-60 overflow-y-auto divide-y divide-gray-100">
                    <div className="p-2 bg-gray-50 border-b border-gray-100 flex items-center justify-between text-xs font-bold text-gray-500">
                      <span>Apple iPhone Presets ({matchingIphoneModels.length})</span>
                      <span className="text-xs text-gray-500">Click or type shorthand</span>
                    </div>
                    {matchingIphoneModels.length === 0 ? (
                      <div className="p-3 text-xs text-gray-500 text-center">
                        No iPhone preset matching "{phoneForm.model}". Custom model will be kept.
                      </div>
                    ) : (
                      matchingIphoneModels.map(m => (
                        <button
                          key={m.name}
                          type="button"
                          onClick={() => {
                            setPhoneForm(prev => ({
                              ...prev,
                              brand: 'Apple',
                              model: m.name,
                              storage: m.defaultStorage || prev.storage || '128GB',
                              color: m.colors?.[0] || prev.color
                            }))
                            setShowModelDropdown(false)
                          }}
                          className={`w-full text-left px-3 py-2 text-xs flex items-center justify-between hover:bg-blue-50 transition cursor-pointer ${
                            phoneForm.model.toLowerCase() === m.name.toLowerCase() ? 'bg-blue-50/80 font-bold text-blue-700' : 'text-gray-800'
                          }`}
                        >
                          <div>
                            <span className="font-bold">{m.name}</span>
                            <span className="ml-2 text-xs px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 font-medium">
                              Series {m.series}
                            </span>
                          </div>
                          <span className="text-xs text-gray-500 truncate max-w-[120px]">
                            {m.colors.slice(0, 2).join(', ')}...
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1">Storage</label>
                <select aria-label="Storage"
                  value={phoneForm.storage}
                  onChange={e => setPhoneForm(prev => ({ ...prev, storage: e.target.value }))}
                  className="w-full px-3 py-2 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none bg-white font-medium"
                >
                  {STORAGE_OPTIONS.map(s => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </div>
            </div>

            {/* Color, Condition, PTA Status */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {/* Color field with Official iPhone Colors Dropdown & Quick Badges */}
              <div className={`relative ${showColorDropdown ? 'z-50' : 'z-10'}`} ref={colorDropdownRef}>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider">Color</label>
                  {phoneForm.brand === 'Apple' && officialModelColors.length > 0 && (
                    <span className="text-xs text-emerald-600 font-semibold bg-emerald-50 px-1.5 py-0.2 rounded">
                      Official Colors
                    </span>
                  )}
                </div>
                <div className="relative">
                  <input aria-label="Natural Titanium / Black"
                    type="text"
                    placeholder="e.g. Natural Titanium / Black"
                    value={phoneForm.color}
                    onChange={e => {
                      setPhoneForm(prev => ({ ...prev, color: e.target.value }))
                      toggleColorDropdown()
                    }}
                    onFocus={() => {
                      if (!showColorDropdown) toggleColorDropdown()
                    }}
                    className="w-full pl-3 pr-8 py-2 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none bg-white font-medium"
                  />
                  <button
                    type="button"
                    onClick={toggleColorDropdown}
                    className="absolute right-2 top-2.5 text-gray-500 hover:text-gray-600 cursor-pointer"
                    title="Choose Color"
                  >
                    <ChevronDown className={`w-4 h-4 transition-transform duration-200 ${showColorDropdown ? 'rotate-180' : ''}`} />
                  </button>
                </div>

                {/* Quick Color Badges for Selected Model */}
                {officialModelColors.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-1.5">
                    {officialModelColors.map(c => (
                      <button
                        key={c}
                        type="button"
                        onClick={() => setPhoneForm(prev => ({ ...prev, color: c }))}
                        className={`px-2 py-0.5 rounded-md text-xs font-semibold border transition cursor-pointer ${
                          phoneForm.color === c
                            ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                            : 'bg-gray-100 hover:bg-gray-200 text-gray-700 border-gray-200'
                        }`}
                      >
                        {c}
                      </button>
                    ))}
                  </div>
                )}

                {/* Quick Badges for Custom Colors */}
                {customColors.length > 0 && (
                  <div className="flex flex-wrap gap-1 mt-1">
                    {customColors.map(c => (
                      <button
                        key={'badge-cust-' + c}
                        type="button"
                        onClick={() => setPhoneForm(prev => ({ ...prev, color: c }))}
                        className={`px-2 py-0.5 rounded-md text-xs font-semibold border transition cursor-pointer ${
                          phoneForm.color === c
                            ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                            : 'bg-blue-50/70 hover:bg-blue-100 text-blue-700 border-blue-200'
                        }`}
                      >
                        ★ {c}
                      </button>
                    ))}
                  </div>
                )}

                {/* Color Dropdown Popover */}
                {showColorDropdown && (
                  <div
                    className={`absolute left-0 right-0 bg-white border border-gray-200 rounded-xl shadow-2xl z-50 max-h-60 overflow-y-auto divide-y divide-gray-100 ${
                      colorDropdownDirection === 'up'
                        ? 'bottom-full mb-1.5 origin-bottom animate-in fade-in slide-in-from-bottom-1 duration-150'
                        : 'top-full mt-1.5 origin-top animate-in fade-in slide-in-from-top-1 duration-150'
                    }`}
                  >
                    {/* Real-time Add Custom Color input */}
                    <div className="p-2 bg-slate-50 border-b border-gray-100">
                      <div className="flex items-center gap-1.5">
                        <input aria-label="Add custom color"
                          type="text"
                          value={newCustomColor}
                          onChange={e => setNewCustomColor(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              handleAddCustomColor()
                            }
                          }}
                          placeholder="Add custom color..."
                          className="flex-1 px-2.5 py-1 text-xs border border-gray-300 rounded-lg outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                        />
                        <button
                          type="button"
                          onClick={handleAddCustomColor}
                          disabled={!newCustomColor.trim()}
                          className="px-2.5 py-1 bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white rounded-lg text-xs font-bold transition flex items-center gap-1 cursor-pointer shrink-0"
                        >
                          <Plus className="w-3 h-3" /> Add
                        </button>
                      </div>
                    </div>

                    {/* Custom Colors Section */}
                    {customColors.length > 0 && (
                      <div className="p-1.5 bg-blue-50/50">
                        <p className="text-xs font-bold text-blue-700 uppercase tracking-wider px-2 py-0.5">
                          Custom Colors ({customColors.length})
                        </p>
                        <div className="flex flex-wrap gap-1 p-1">
                          {customColors.map(c => (
                            <div
                              key={'cust-drop-' + c}
                              className={`flex items-center gap-1 px-2 py-0.5 rounded-md text-xs border transition ${
                                phoneForm.color === c ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-800 border-blue-200'
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  setPhoneForm(prev => ({ ...prev, color: c }))
                                  setShowColorDropdown(false)
                                }}
                                className="font-medium cursor-pointer"
                              >
                                {c}
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  handleRemoveCustomColor(c)
                                }}
                                className="text-xs opacity-60 hover:opacity-100 hover:text-red-500 ml-1 cursor-pointer"
                                title="Remove custom color"
                              >
                                ✕
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {officialModelColors.length > 0 && (
                      <div className="p-1.5 bg-gray-50">
                        <p className="text-xs font-bold text-gray-500 uppercase tracking-wider px-2 py-1">
                          Official {phoneForm.model} Colors
                        </p>
                        {officialModelColors.map(c => (
                          <button
                            key={'official-' + c}
                            type="button"
                            onClick={() => {
                              setPhoneForm(prev => ({ ...prev, color: c }))
                              setShowColorDropdown(false)
                            }}
                            className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between hover:bg-blue-50 transition cursor-pointer ${
                              phoneForm.color === c ? 'bg-blue-50 text-blue-700 font-bold' : 'text-gray-800'
                            }`}
                          >
                            <span>{c}</span>
                            {phoneForm.color === c && <Check className="w-3.5 h-3.5 text-blue-600" />}
                          </button>
                        ))}
                      </div>
                    )}

                    <div className="p-1.5">
                      <p className="text-xs font-bold text-gray-500 uppercase tracking-wider px-2 py-1">
                        All Apple iPhone Colors
                      </p>
                      {ALL_IPHONE_COLORS.filter(c => !officialModelColors.includes(c)).map(c => (
                        <button
                          key={'all-' + c}
                          type="button"
                          onClick={() => {
                            setPhoneForm(prev => ({ ...prev, color: c }))
                            setShowColorDropdown(false)
                          }}
                          className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between hover:bg-blue-50 transition cursor-pointer ${
                            phoneForm.color === c ? 'bg-blue-50 text-blue-700 font-bold' : 'text-gray-800'
                          }`}
                        >
                          <span>{c}</span>
                          {phoneForm.color === c && <Check className="w-3.5 h-3.5 text-blue-600" />}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1">Condition</label>
                <select aria-label="Condition"
                  value={phoneForm.condition}
                  onChange={e => setPhoneForm(prev => ({ ...prev, condition: e.target.value }))}
                  className="w-full px-3 py-2 border border-gray-300 rounded-xl text-sm focus:ring-2 focus:ring-blue-500 outline-none bg-white font-medium"
                >
                  {CONDITIONS.map(c => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </div>

              {/* PTA Status Combobox with Smart Placement & Real-Time Custom Addition */}
              <div className={`relative ${showPtaDropdown ? 'z-50' : 'z-10'}`} ref={ptaDropdownRef}>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider">PTA Status</label>
                  <button
                    type="button"
                    onClick={togglePtaDropdown}
                    className="text-xs text-blue-600 font-semibold hover:underline flex items-center gap-0.5 cursor-pointer"
                  >
                    <Plus className="w-3 h-3" /> Custom
                  </button>
                </div>

                <div className="relative">
                  <button
                    type="button"
                    onClick={togglePtaDropdown}
                    className="w-full px-3 py-2 border border-gray-300 rounded-xl text-sm font-bold text-left flex items-center justify-between bg-white text-blue-700 focus:ring-2 focus:ring-blue-500 outline-none cursor-pointer shadow-xs"
                  >
                    <span className="truncate">{phoneForm.pta_status || 'PTA Approved'}</span>
                    <ChevronDown className={`w-4 h-4 text-gray-500 shrink-0 transition-transform duration-200 ${
                      showPtaDropdown ? 'rotate-180' : ''
                    }`} />
                  </button>
                </div>

                {/* PTA Status Dropdown Popover (Smart Upward/Downward Popover) */}
                {showPtaDropdown && (
                  <div
                    className={`absolute left-0 right-0 bg-white border border-gray-200 rounded-xl shadow-2xl z-50 max-h-60 sm:max-h-64 overflow-y-auto divide-y divide-gray-100 ${
                      ptaDropdownDirection === 'up'
                        ? 'bottom-full mb-1.5 origin-bottom animate-in fade-in slide-in-from-bottom-1 duration-150'
                        : 'top-full mt-1.5 origin-top animate-in fade-in slide-in-from-top-1 duration-150'
                    }`}
                  >
                    {/* Real-time Add Custom PTA Status input */}
                    <div className="p-2 bg-slate-50 border-b border-gray-100">
                      <div className="flex items-center gap-1.5">
                        <input aria-label="Type custom status (e.g. Tax Paid)"
                          type="text"
                          value={newCustomPta}
                          onChange={e => setNewCustomPta(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              handleAddCustomPta()
                            }
                          }}
                          placeholder="Type custom status (e.g. Tax Paid)..."
                          className="flex-1 px-2.5 py-1 text-xs border border-gray-300 rounded-lg outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                        />
                        <button
                          type="button"
                          onClick={handleAddCustomPta}
                          disabled={!newCustomPta.trim()}
                          className="px-2.5 py-1 bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white rounded-lg text-xs font-bold transition flex items-center gap-1 cursor-pointer shrink-0"
                        >
                          <Plus className="w-3 h-3" /> Add
                        </button>
                      </div>
                    </div>

                    {/* Custom PTA Statuses List */}
                    {customPtaStatuses.length > 0 && (
                      <div className="p-1.5 bg-blue-50/40">
                        <p className="text-xs font-bold text-blue-700 uppercase tracking-wider px-2 py-0.5">
                          Your Custom Statuses
                        </p>
                        <div className="space-y-0.5">
                          {customPtaStatuses.map(s => (
                            <div
                              key={'cust-pta-' + s}
                              className="flex items-center justify-between px-2.5 py-1 rounded-lg text-xs hover:bg-blue-50 transition"
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  setPhoneForm(prev => ({ ...prev, pta_status: s }))
                                  setShowPtaDropdown(false)
                                }}
                                className="flex-1 text-left font-semibold text-gray-800 cursor-pointer"
                              >
                                {s}
                              </button>
                              <div className="flex items-center gap-1">
                                {phoneForm.pta_status === s && <Check className="w-3.5 h-3.5 text-blue-600" />}
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    handleRemoveCustomPta(s)
                                  }}
                                  className="text-gray-500 hover:text-red-500 text-xs ml-1 cursor-pointer"
                                  title="Delete custom status"
                                >
                                  ✕
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Standard PTA Statuses */}
                    <div className="p-1.5">
                      <p className="text-xs font-bold text-gray-500 uppercase tracking-wider px-2 py-0.5">
                        Standard Statuses
                      </p>
                      <div className="space-y-0.5">
                        {DEFAULT_PTA_STATUSES.map(s => (
                          <button
                            key={'std-pta-' + s}
                            type="button"
                            onClick={() => {
                              setPhoneForm(prev => ({ ...prev, pta_status: s }))
                              setShowPtaDropdown(false)
                            }}
                            className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between hover:bg-gray-100 transition cursor-pointer ${
                              phoneForm.pta_status === s ? 'bg-blue-50 text-blue-700 font-bold' : 'text-gray-700'
                            }`}
                          >
                            <span>{s}</span>
                            {phoneForm.pta_status === s && <Check className="w-3.5 h-3.5 text-blue-600" />}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Pricing Row */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-gray-50/70 p-3 rounded-xl border border-gray-100">
              <div>
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1">
                  Purchase Cost (Rs.) <span className="text-red-500">*</span>
                </label>
                <input aria-label=" Purchase Cost (Rs.) "
                  type="number"
                  required
                  min="0"
                  placeholder="e.g. 150000"
                  value={phoneForm.cost_price}
                  onChange={e => setPhoneForm(prev => ({ ...prev, cost_price: e.target.value }))}
                  className="w-full px-3 py-2 border border-gray-300 rounded-xl text-sm font-bold text-gray-800 focus:ring-2 focus:ring-blue-500 outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1">Direct Cost (Rs.)</label>
                <input aria-label="Direct Cost (Rs.)"
                  type="number"
                  min="0"
                  placeholder="Repair/Tax"
                  value={phoneForm.additional_costs}
                  onChange={e => setPhoneForm(prev => ({ ...prev, additional_costs: e.target.value }))}
                  className="w-full px-3 py-2 border border-gray-300 rounded-xl text-sm text-gray-800 focus:ring-2 focus:ring-blue-500 outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-gray-700 uppercase tracking-wider mb-1">Target Sale (Rs.) <span className="text-gray-500 font-normal lowercase">(optional)</span></label>
                <input aria-label="Target Sale (Rs.) (optional)"
                  type="number"
                  min="0"
                  placeholder="e.g. 175000"
                  value={phoneForm.sale_price}
                  onChange={e => setPhoneForm(prev => ({ ...prev, sale_price: e.target.value }))}
                  className="w-full px-3 py-2 border border-gray-300 rounded-xl text-sm font-bold text-emerald-700 focus:ring-2 focus:ring-blue-500 outline-none"
                />
              </div>
            </div>

            <div className="flex justify-end pt-2">
              <button
                type="submit"
                className="px-5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-sm font-bold flex items-center gap-2 shadow-sm transition cursor-pointer"
              >
                <Plus className="w-4 h-4" /> Add Phone to Batch
              </button>
            </div>
          </form>
        </div>

        {/* ── Right Column: Batch List & Payment Settlement (5 cols) ── */}
        <div className="lg:col-span-5 flex flex-col gap-4">

          {/* Supplier Picker Card */}
          <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-4">
            <div className="flex items-center justify-between mb-2">
              <label className="text-xs font-bold text-gray-700 uppercase tracking-wider">
                Supplier <span className="text-red-500">*</span>
              </label>
              <button
                type="button"
                onClick={() => setShowSupplierModal(true)}
                className="text-xs text-blue-600 font-bold hover:underline flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> New Supplier
              </button>
            </div>
            <select aria-label="Supplier"
              value={supplierId}
              onChange={e => setSupplierId(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-xl text-sm font-medium focus:ring-2 focus:ring-blue-500 outline-none bg-white"
            >
              <option value="">-- Choose Supplier --</option>
              {suppliers.map(s => (
                <option key={s.id} value={s.id}>{s.name} {s.phone ? `(${s.phone})` : ''}</option>
              ))}
            </select>
          </div>

          {/* Batch Inward List */}
          <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-4 flex-1 flex flex-col">
            <div className="flex items-center justify-between pb-3 border-b border-gray-100">
              <h3 className="font-bold text-gray-800 text-sm">Phones in Batch ({phoneCart.length})</h3>
              <span className="text-xs font-mono font-bold text-blue-600">
                Rs. {totalCost.toLocaleString()}
              </span>
            </div>

            <div className="my-3 max-h-56 overflow-y-auto space-y-2 pr-1 custom-scrollbar flex-1">
              {phoneCart.length === 0 ? (
                <div className="text-center py-8 text-gray-500 text-xs">
                  <Smartphone className="w-8 h-8 mx-auto mb-2 text-gray-300" />
                  No phones in batch yet. Scan IMEI to add.
                </div>
              ) : (
                phoneCart.map((p, idx) => (
                  <div key={p.id || idx} className="p-2.5 rounded-xl border border-gray-100 bg-gray-50/50 hover:bg-gray-50 flex items-center justify-between text-xs">
                    <div className="min-w-0 pr-2">
                      <p className="font-bold text-gray-800 truncate">
                        {p.brand} {p.model} <span className="text-gray-500 font-normal">({p.storage})</span>
                      </p>
                      <p className="font-mono text-xs text-gray-500">IMEI: {p.imei_1}</p>
                      <div className="flex items-center gap-1.5 mt-0.5">
                        <span className="text-xs font-bold px-1.5 py-0.2 bg-blue-100 text-blue-800 rounded">
                          {p.pta_status}
                        </span>
                        <span className="text-xs font-semibold px-1.5 py-0.2 bg-gray-200 text-gray-700 rounded">
                          {p.condition}
                        </span>
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="font-bold text-gray-900">Rs. {(p.cost_price + p.additional_costs).toLocaleString()}</p>
                      <button
                        type="button"
                        onClick={() => handleRemoveFromCart(p.id)}
                        className="text-red-500 hover:text-red-700 mt-1 cursor-pointer"
                        title="Remove phone"
                      >
                        <Trash2 className="w-3.5 h-3.5 ml-auto" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Payment & Settlement Summary */}
            <div className="border-t border-gray-100 pt-3 space-y-2.5">
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div>
                  <label className="block text-xs font-bold text-gray-600 mb-1">Payment Method</label>
                  <select aria-label="Payment Method"
                    value={paymentType}
                    onChange={e => {
                      const val = e.target.value
                      setPaymentType(val)
                      if (val === 'credit') {
                        setPaidAmount('')
                        setSelectedBankAccountId('')
                      } else if (val === 'bank') {
                        if (!selectedBankAccountId && bankAccounts.length > 0) {
                          const def = bankAccounts.find(b => b.is_default) || bankAccounts[0]
                          if (def) setSelectedBankAccountId(String(def.id))
                        }
                      } else if (val === 'cash') {
                        setSelectedBankAccountId('')
                      } else if (val === 'split') {
                        setSelectedBankAccountId('')
                        if (splitPayments.length === 0) {
                          setSplitPayments([
                            { method: 'cash', amount: totalCost > 0 ? String(totalCost) : '', ref: '', account_id: '' }
                          ])
                        }
                        setShowSplitModal(true)
                      }
                    }}
                    className="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-xs font-semibold outline-none bg-white cursor-pointer"
                  >
                    <option value="cash">💵 Cash Paid</option>
                    <option value="bank">🏦 Bank Transfer</option>
                    <option value="credit">📒 Credit (Udhaar)</option>
                    <option value="split">🔀 Split Payment</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-600 mb-1">
                    {paymentType === 'credit' ? 'Advance Token (Optional Rs.)' : 'Paid Amount (Rs.)'}
                  </label>
                  <input
                    type="number"
                    min="0"
                    placeholder={paymentType === 'credit' ? '0' : totalCost.toString()}
                    value={paidAmount}
                    onChange={e => setPaidAmount(e.target.value)}
                    className="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-xs font-bold outline-none"
                  />
                </div>
              </div>

              {/* Status summary banner */}
              {paymentType === 'split' ? (
                <div className="rounded-xl p-3 border transition bg-purple-50/90 border-purple-300 ring-2 ring-purple-100 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <div className="font-bold text-purple-900 flex items-center gap-1.5">
                      <span>🔀</span>
                      <span>Split Plan ({splitPayments.length} tender{splitPayments.length !== 1 ? 's' : ''})</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowSplitModal(true)}
                      className="px-2.5 py-1 bg-purple-600 hover:bg-purple-700 text-white rounded-lg text-xs font-bold transition cursor-pointer shadow-xs"
                    >
                      Configure Split
                    </button>
                  </div>

                  <div className="space-y-1 max-h-24 overflow-y-auto custom-scrollbar text-xs">
                    {splitPayments.length === 0 ? (
                      <p className="text-gray-500 italic py-1">No payment tenders configured yet.</p>
                    ) : (
                      splitPayments.map((p, idx) => {
                        const tenderAcc = bankAccounts.find(a => String(a.id) === String(p.account_id))
                        const pLabel = p.method === 'cash'
                          ? `💵 Cash (${tenderAcc?.account_name || 'Cash in Hand'})`
                          : (tenderAcc ? `🏦 ${tenderAcc.bank_name ? `${tenderAcc.bank_name} - ` : ''}${tenderAcc.account_name}` : `📱 ${p.method.toUpperCase()}`)
                        return (
                          <div key={idx} className="flex justify-between items-center bg-white/90 px-2 py-0.5 rounded border border-purple-200 text-slate-700">
                            <span className="truncate max-w-[170px]">{pLabel}{p.ref ? ` (${p.ref})` : ''}</span>
                            <span className="font-bold text-purple-700 tabular-nums">Rs. {Number(p.amount || 0).toLocaleString()}</span>
                          </div>
                        )
                      })
                    )}
                  </div>

                  <div className="pt-1.5 border-t border-purple-200/80 flex items-center justify-between text-xs">
                    <div>
                      <span className="text-gray-500">Paid: </span>
                      <span className="font-bold text-emerald-700">Rs. {Math.round(effectivePaid).toLocaleString()}</span>
                    </div>
                    {remainingBalance > 0 ? (
                      <div>
                        <span className="text-gray-500">Credit: </span>
                        <span className="font-bold text-orange-600">Rs. {Math.round(remainingBalance).toLocaleString()}</span>
                      </div>
                    ) : (
                      <span className="text-emerald-700 font-bold flex items-center gap-0.5">✓ Fully Settled</span>
                    )}
                  </div>
                </div>
              ) : paymentType === 'credit' ? (
                <div className="flex justify-between items-center text-xs bg-amber-50 text-amber-900 px-2.5 py-1.5 rounded-lg border border-amber-200">
                  <span className="font-semibold">📒 Credit (Udhaar) to Supplier:</span>
                  <span className="font-bold">Rs. {remainingBalance.toLocaleString()}</span>
                </div>
              ) : (
                <div className="flex justify-between items-center text-xs bg-emerald-50 text-emerald-900 px-2.5 py-1.5 rounded-lg border border-emerald-200">
                  <span className="font-semibold">{paymentType === 'bank' ? '🏦 Bank Transfer Payment:' : '💵 Cash Payment:'}</span>
                  <span className="font-bold">Rs. {effectivePaid.toLocaleString()}</span>
                </div>
              )}

              {/* Bank Account Selection for Bank Purchases */}
              {paymentType === 'bank' && (
                <div className="rounded-xl p-3 space-y-2 text-xs border transition bg-blue-50/90 border-blue-300 ring-2 ring-blue-100">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-bold text-blue-900 flex items-center gap-1.5 uppercase tracking-wide">
                      <Landmark className="w-3.5 h-3.5 text-blue-600" />
                      Pay Through Bank Account *
                    </label>
                    <button
                      type="button"
                      onClick={() => setShowBankModal(true)}
                      className="text-xs font-bold text-blue-600 hover:text-blue-800 hover:underline flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3 h-3" /> + Add Bank
                    </button>
                  </div>

                  {bankAccounts.length === 0 ? (
                    <div className="bg-white p-2.5 rounded-lg border border-blue-200 space-y-1.5">
                      <p className="text-gray-600 text-xs font-medium">
                        No business bank accounts found yet. Add your Meezan, HBL, Bank Alfalah, etc. to deduct from balance.
                      </p>
                      <button
                        type="button"
                        onClick={() => setShowBankModal(true)}
                        className="w-full py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold transition flex items-center justify-center gap-1 shadow-sm"
                      >
                        <Plus className="w-3 h-3" /> Link Bank Account Now
                      </button>
                    </div>
                  ) : (
                    <select aria-label="Bank Account"
                      value={selectedBankAccountId}
                      onChange={e => {
                        const val = e.target.value
                        setSelectedBankAccountId(val)
                      }}
                      className="w-full px-2.5 py-1.5 border border-blue-300 rounded-lg text-xs font-semibold outline-none bg-white focus:ring-2 focus:ring-blue-500"
                    >
                      <option value="">-- Select Bank Account --</option>
                      {bankAccounts.map(b => (
                        <option key={b.id} value={b.id}>
                          {b.bank_name ? `${b.bank_name} - ` : ''}{b.account_name} (Rs. {b.current_balance.toLocaleString()}) {b.is_default ? '★' : ''}
                        </option>
                      ))}
                    </select>
                  )}

                  {selectedBankAccount && (
                    <div className="pt-1 border-t border-blue-100 flex flex-col gap-1 text-xs">
                      <div className="flex justify-between items-center text-blue-800 font-medium">
                        <span>Current Account Balance:</span>
                        <span className="font-mono font-bold">Rs. {selectedBankAccount.current_balance.toLocaleString()}</span>
                      </div>
                      {effectivePaid > 0 && (
                        <div className="flex justify-between items-center text-blue-950 font-bold">
                          <span>Balance After Deduction:</span>
                          <span className={`font-mono ${selectedBankAccount.current_balance < effectivePaid ? 'text-red-600' : 'text-emerald-700'}`}>
                            Rs. {(selectedBankAccount.current_balance - effectivePaid).toLocaleString()}
                          </span>
                        </div>
                      )}
                      {effectivePaid > 0 && selectedBankAccount.current_balance < effectivePaid && (
                        <p className="text-xs text-red-600 font-semibold pt-0.5">
                          ⚠️ Warning: Deduction will make this bank account balance negative.
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}

              {remainingBalance > 0 && (
                <div className="flex justify-between items-center text-xs text-orange-700 bg-orange-50 px-2.5 py-1.5 rounded-lg border border-orange-100 font-semibold">
                  <span>Balance Payable to Supplier:</span>
                  <span className="font-bold font-mono">Rs. {remainingBalance.toLocaleString()}</span>
                </div>
              )}

              <button
                type="button"
                disabled={submitting || phoneCart.length === 0}
                onClick={handlePostPurchase}
                className={`w-full py-2.5 rounded-xl text-sm font-bold flex items-center justify-center gap-2 transition shadow-sm ${
                  submitting || phoneCart.length === 0
                    ? 'bg-gray-200 text-gray-500 cursor-not-allowed'
                    : 'bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer'
                }`}
              >
                {submitting ? 'Posting Purchase...' : `Confirm Purchase (Rs. ${totalCost.toLocaleString()})`}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Quick Add Supplier Modal */}
      {showSupplierModal && (
        <div role="dialog" aria-modal="true" className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-sm w-full p-5 shadow-2xl space-y-4">
            <h3 className="font-bold text-gray-900 text-base">Quick Add Supplier</h3>
            <form onSubmit={handleCreateSupplier} className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-gray-700 mb-1">Supplier Name *</label>
                <input aria-label="Supplier Name"
                  type="text"
                  required
                  placeholder="e.g. Ali Wholesaler"
                  value={newSupplierName}
                  onChange={e => setNewSupplierName(e.target.value)}
                  className="w-full px-3 py-2 border rounded-xl text-sm outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-gray-700 mb-1">Phone Number</label>
                <input aria-label="Phone Number"
                  type="text"
                  placeholder="0300-1234567"
                  value={newSupplierPhone}
                  onChange={e => setNewSupplierPhone(e.target.value)}
                  className="w-full px-3 py-2 border rounded-xl text-sm outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowSupplierModal(false)}
                  className="px-4 py-2 border text-gray-600 rounded-xl text-xs font-bold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingSupplier}
                  className="px-4 py-2 bg-blue-600 text-white rounded-xl text-xs font-bold"
                >
                  {savingSupplier ? 'Saving...' : 'Save Supplier'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Quick Add Bank Account Modal */}
      {showBankModal && (
        <BankAccountModal
          isOpen={showBankModal}
          onClose={() => setShowBankModal(false)}
          shopId={user?.shop_id}
          onSuccess={(newAcc) => {
            setBankAccounts(prev => [newAcc, ...prev])
            setSelectedBankAccountId(String(newAcc.id))
            setPaymentType('bank')
          }}
        />
      )}

      {/* Split Payment Modal */}
      <PurchaseSplitPaymentModal
        isOpen={showSplitModal}
        onClose={() => setShowSplitModal(false)}
        total={totalCost}
        payments={splitPayments}
        onSave={(newPayments) => {
          setSplitPayments(newPayments)
        }}
        bankAccounts={bankAccounts}
        onAddNewBank={() => setShowBankModal(true)}
      />
    </div>
  )
}
